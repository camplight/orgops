import type { Hono } from "hono";
import {federationFetch} from '../federation-transport';
import { openDb, schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { SkillMeta, SkillRoot } from "@orgops/skills";
import {
  collectPluginEventShapes,
  loadOrgOpsPlugins,
  type EventShapeDefinition,
} from "@orgops/schemas";
import { decryptSecret, encryptSecret, parseMasterKey } from "@orgops/crypto";
import { z } from "zod";
import { mkdtempSync, readFileSync, rmSync, openSync, closeSync, fstatSync, readSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  like,
  lt,
  lte,
  not,
  or,
  sql,
} from "drizzle-orm";
import type { AccessControl, RequestUser } from "./access";

// Hard ceiling on a single event-listing response, `all=1` included. The events
// table grows unbounded (~273k rows on staging) and the API is a single thread
// over synchronous better-sqlite3: one uncapped read serializes the whole table
// and blocks every other request — during a live build that starved the runner
// AND the coder's own event posts. Dashboards wanting totals should call
// GET /api/events/stats; complete dumps go through /api/events/export.sqlite.
const MAX_EVENT_ROWS = 10_000;
const MAX_EVENT_PAYLOAD_BYTES = 64 * 1024;
const MAX_EVENT_PAGE_PAYLOAD_BYTES = 1024 * 1024;
const MAX_EVENT_PAYLOAD_JSON_CHARS = 262_144;

/**
 * Lowest string strictly greater than every string starting with `prefix` in
 * SQLite's UTF-8 BINARY collation, or `null` when no upper bound exists
 * (every code point in `prefix` is `U+10FFFF`).
 */
function nextPrefixUpperBound(prefix: string): string | null {
  const chars = Array.from(prefix);
  for (let i = chars.length - 1; i >= 0; i -= 1) {
    const cp = chars[i].codePointAt(0)!;
    if (cp >= 0x10ffff) continue;
    const next = cp >= 0xd7ff && cp <= 0xdfff ? 0xe000 : cp + 1;
    return chars.slice(0, i).join("") + String.fromCodePoint(next);
  }
  return null;
}

/**
 * `events.type` starts with `prefix`, written as a range so the type column of
 * an index can be seeked. LIKE cannot use these indexes (it is
 * case-insensitive) and treats `_` and `%` as wildcards; event types are
 * matched exactly, as event-shape discovery does with startsWith.
 */
function typeStartsWith(prefix: string) {
  if (!prefix) return sql`1 = 1`;
  const upper = nextPrefixUpperBound(prefix);
  if (upper === null) return gte(schema.events.type, prefix);
  return and(gte(schema.events.type, prefix), lt(schema.events.type, upper))!;
}

type EventsDeps = {
  orm: OrgOpsDrizzleDb;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  eventRowToApi: (row: any) => any;
  insertEvent: (input: any) => any;
  publishEventRow: (row: any) => void;
  EventSchema: {
    safeParse: (data: unknown) => { success: boolean; data?: any };
  };
  SKILL_ROOTS: SkillRoot[];
  listSkills: (root: SkillRoot) => SkillMeta[];
  loadSkillEventShapes: (
    skills: SkillMeta[],
  ) => Promise<{ shapes: EventShapeDefinition[]; errors: Array<{ skill: string; error: string }> }>;
  getCoreEventShapes: () => EventShapeDefinition[];
  validateEventAgainstShapes: (
    event: {
      type: string;
      payload: unknown;
      source: string;
      channelId?: string;
      parentEventId?: string;
      deliverAt?: number;
      idempotencyKey?: string;
    },
    shapes: EventShapeDefinition[],
  ) =>
    | { ok: true; matchedDefinitions: number }
    | { ok: false; type: string; matchedDefinitions: number; issues: Array<{ source: string; message: string }> };
  serializeEventShapes: (
    shapes: EventShapeDefinition[],
  ) => Array<{ type: string; description: string; source: string; payloadExample?: unknown }>;
  access: AccessControl;
  verifyPassword: (password: string, hashed: string) => Promise<boolean>;
  dataDir: string;
};

export function registerEventsRoutes(app: Hono<any>, deps: EventsDeps) {
  const {
    orm,
    jsonResponse,
    eventRowToApi,
    insertEvent,
    publishEventRow,
    SKILL_ROOTS,
    listSkills,
    loadSkillEventShapes,
    getCoreEventShapes,
    validateEventAgainstShapes,
    serializeEventShapes,
    access,
    verifyPassword,
    dataDir,
  } = deps;
  const EventSchema = deps.EventSchema;
  const EVENT_SHAPES_CACHE_TTL_MS = Number(process.env.ORGOPS_EVENT_SHAPES_CACHE_TTL_MS ?? 3000);
  let eventShapesCache:
    | {
        expiresAt: number;
        shapes: EventShapeDefinition[];
        loadErrors: Array<{ skill: string; error: string }>;
      }
    | undefined;
  const scheduledEventUpdateSchema = z
    .object({
      type: z.string().min(1).optional(),
      payload: z.unknown().optional(),
      channelId: z.string().min(1).nullable().optional(),
      parentEventId: z.string().min(1).nullable().optional(),
      deliverAt: z.number().int().optional(),
    })
    .superRefine((value, ctx) => {
      if (
        value.type === undefined &&
        value.payload === undefined &&
        value.channelId === undefined &&
        value.parentEventId === undefined &&
        value.deliverAt === undefined
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            "Provide at least one field to update: type, payload, channelId, parentEventId, or deliverAt.",
        });
      }
    });

  type SensitiveMessageInput = {
    ciphertextB64?: unknown;
    plaintext?: unknown;
    text?: unknown;
    value?: unknown;
    previewText?: unknown;
    hint?: unknown;
    requiresPassword?: unknown;
  };

  function stringValue(value: unknown) {
    return typeof value === "string" ? value.trim() : "";
  }

  function getMasterKeyOrThrow() {
    const raw = process.env.ORGOPS_MASTER_KEY ?? "";
    if (!raw.trim()) {
      throw new Error("Sensitive messages require ORGOPS_MASTER_KEY to be configured.");
    }
    return parseMasterKey(raw);
  }

  function normalizeSensitiveMessagePayload(type: string, payload: unknown) {
    if (type !== "message.created") return payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
    const payloadRecord = { ...(payload as Record<string, unknown>) };
    const sensitiveRaw = payloadRecord.sensitive;
    if (!sensitiveRaw || typeof sensitiveRaw !== "object" || Array.isArray(sensitiveRaw)) {
      return payloadRecord;
    }

    const sensitive = sensitiveRaw as SensitiveMessageInput;
    const plaintext =
      stringValue(sensitive.plaintext) ||
      stringValue(sensitive.text) ||
      stringValue(sensitive.value);
    let ciphertextB64 = stringValue(sensitive.ciphertextB64);
    if (!ciphertextB64 && plaintext) {
      ciphertextB64 = encryptSecret(getMasterKeyOrThrow(), plaintext);
    }
    if (!ciphertextB64) return payloadRecord;

    const hint = stringValue(sensitive.hint);
    const previewText = stringValue(sensitive.previewText);
    const existingText = stringValue(payloadRecord.text);

    payloadRecord.sensitive = {
      ciphertextB64,
      algorithm: "aes-256-gcm",
      requiresPassword: sensitive.requiresPassword !== false,
      ...(hint ? { hint } : {}),
    };
    if (!existingText) {
      payloadRecord.text = previewText || "Sensitive message locked. Reveal with your password.";
    }
    return payloadRecord;
  }

  function extractSensitiveCiphertext(payload: unknown) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return "";
    const sensitiveRaw = (payload as { sensitive?: unknown }).sensitive;
    if (!sensitiveRaw || typeof sensitiveRaw !== "object" || Array.isArray(sensitiveRaw)) return "";
    return stringValue((sensitiveRaw as { ciphertextB64?: unknown }).ciphertextB64);
  }

  async function getEventShapes() {
    const now = Date.now();
    if (eventShapesCache && eventShapesCache.expiresAt > now) {
      return eventShapesCache;
    }
    const availableSkills = SKILL_ROOTS.flatMap((root) => listSkills(root));
    const dedupedSkills = availableSkills.filter((skill, index, array) => {
      return array.findIndex((candidate) => candidate.name === skill.name) === index;
    });
    const loaded = await loadSkillEventShapes(dedupedSkills);
    const loadedPlugins = await loadOrgOpsPlugins();
    const pluginShapes = collectPluginEventShapes(loadedPlugins.plugins);
    eventShapesCache = {
      expiresAt: now + EVENT_SHAPES_CACHE_TTL_MS,
      shapes: [...getCoreEventShapes(), ...loaded.shapes, ...pluginShapes],
      loadErrors: [
        ...loaded.errors,
        ...loadedPlugins.errors.map((err) => ({
          skill: `plugin:${err.spec}`,
          error: err.error,
        })),
      ],
    };
    return eventShapesCache;
  }

  const TARGET_MEMBERSHIP_EXEMPT_PREFIXES = [
    "process.",
    "agent.control.",
    "agent.turn.",
    "agent.context.",
    "agent.lifecycle.",
    "wrapper.",
    "audit.",
    "telemetry.",
    "tool.",
    "voice.",
    "memory.",
    "scheduler.",
  ];

  function extractTargetedAgentNames(payload: unknown): string[] {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
    const record = payload as { targetAgentName?: unknown; targetAgentNames?: unknown };
    const names = new Set<string>();
    if (typeof record.targetAgentName === "string" && record.targetAgentName.trim()) {
      names.add(record.targetAgentName.trim());
    }
    if (Array.isArray(record.targetAgentNames)) {
      for (const entry of record.targetAgentNames) {
        if (typeof entry === "string" && entry.trim()) {
          names.add(entry.trim());
        }
      }
    }
    return [...names];
  }

  function targetAgentMembershipError(
    type: string,
    channelId: string | undefined,
    payload: unknown,
  ): string | null {
    const scheduledError = scheduledTriggerMembershipError(type, channelId, payload);
    if (scheduledError) return scheduledError;
    if (type === "agent.scheduled.trigger") return null;
    if (!channelId) return null;
    if (type === "noop" || type === "event.deadlettered") return null;
    if (TARGET_MEMBERSHIP_EXEMPT_PREFIXES.some((prefix) => type.startsWith(prefix))) {
      return null;
    }
    const targetNames = extractTargetedAgentNames(payload);
    if (targetNames.length === 0) return null;
    const channel = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .get() as { id: string } | undefined;
    if (!channel) return null;
    const subscribed = new Set(
      orm
        .select({ subscriberId: schema.channelSubscriptions.subscriber_id })
        .from(schema.channelSubscriptions)
        .where(
          and(
            eq(schema.channelSubscriptions.channel_id, channelId),
            eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
            inArray(schema.channelSubscriptions.subscriber_id, targetNames),
          ),
        )
        .all()
        .map((row) => row.subscriberId),
    );
    const missing = targetNames.filter((name) => !subscribed.has(name));
    if (missing.length > 0) {
      return missing.length === 1
        ? `Target agent "${missing[0]}" is not an AGENT participant in channel "${channelId}".`
        : `Target agents ${missing.map((name) => `"${name}"`).join(", ")} are not AGENT participants in channel "${channelId}".`;
    }
    return null;
  }

  function scheduledTriggerMembershipError(
    type: string,
    channelId: string | undefined,
    payload: unknown,
  ): string | null {
    if (type !== "agent.scheduled.trigger") return null;
    if (!channelId) {
      return "agent.scheduled.trigger requires channelId.";
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return "agent.scheduled.trigger requires payload.targetAgentName.";
    }
    const targetAgentNameRaw = (payload as { targetAgentName?: unknown })
      .targetAgentName;
    const targetAgentName =
      typeof targetAgentNameRaw === "string"
        ? targetAgentNameRaw.trim()
        : "";
    if (!targetAgentName) {
      return "agent.scheduled.trigger requires payload.targetAgentName.";
    }
    const channel = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .where(eq(schema.channels.id, channelId))
      .get() as { id: string } | undefined;
    if (!channel) {
      return `Unknown channelId: ${channelId}`;
    }
    const subscription = orm
      .select({ subscriberId: schema.channelSubscriptions.subscriber_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
          eq(schema.channelSubscriptions.subscriber_id, targetAgentName),
        ),
      )
      .get() as { subscriberId: string } | undefined;
    if (!subscription) {
      return `agent.scheduled.trigger targetAgentName "${targetAgentName}" is not an AGENT participant in channel "${channelId}".`;
    }
    return null;
  }

  function readEventQuery(url: string) {
    const params = new URL(url).searchParams;
    const scheduled = params.get("scheduled");
    const includeConsumed = params.get("includeConsumed");
    const requestedLimit = Number(params.get("limit") ?? 100);
    return {
      params,
      channelId: params.get("channelId"),
      agentName: params.get("agentName"),
      type: params.get("type"),
      typePrefix: params.get("typePrefix"),
      excludeTypePrefixes: params.getAll("excludeTypePrefix"),
      sourceFilter: params.get("source"),
      sourcePrefix: params.get("sourcePrefix"),
      status: params.get("status"),
      after: params.get("after"),
      before: params.get("before"),
      hasExplicitLimit: params.has("limit"),
      limit: Number.isFinite(requestedLimit) && requestedLimit >= 1 ? Math.min(Math.floor(requestedLimit), MAX_EVENT_ROWS) : 100,
      order: params.get("order"),
      descending: params.get("order") === "desc",
      all: params.get("all") === "1",
      scheduledOnly: scheduled === "1" || scheduled === "true",
      includeConsumedScheduled:
        includeConsumed === "1" || includeConsumed === "true",
    };
  }

  function serializeEventQueryFilters(query: ReturnType<typeof readEventQuery>) {
    return {
      channelId: query.channelId ?? undefined,
      agentName: query.agentName ?? undefined,
      type: query.type ?? undefined,
      typePrefix: query.typePrefix ?? undefined,
      excludeTypePrefixes:
        query.excludeTypePrefixes.length > 0
          ? query.excludeTypePrefixes
          : undefined,
      source: query.sourceFilter ?? undefined,
      sourcePrefix: query.sourcePrefix ?? undefined,
      status: query.status ?? undefined,
      after: query.after ?? undefined,
      before: query.before ?? undefined,
      scheduled: query.scheduledOnly ? true : undefined,
      includeConsumed: query.includeConsumedScheduled ? true : undefined,
      order: query.order ?? undefined,
    };
  }

  function eventRowSelectFields(options: { truncatePayload: boolean; metadataOnly?: boolean }) {
    const blobCharLength = sql<number | null>`(SELECT ${schema.eventPayloadBlobs.char_length} FROM ${schema.eventPayloadBlobs} WHERE ${schema.eventPayloadBlobs.event_id} = ${schema.events.id})`;
    const blobByteLength = sql<number | null>`(SELECT ${schema.eventPayloadBlobs.byte_length} FROM ${schema.eventPayloadBlobs} WHERE ${schema.eventPayloadBlobs.event_id} = ${schema.events.id})`;
    const blobSha256 = sql<string | null>`(SELECT ${schema.eventPayloadBlobs.sha256} FROM ${schema.eventPayloadBlobs} WHERE ${schema.eventPayloadBlobs.event_id} = ${schema.events.id})`;
    const blobStoragePath = sql<string | null>`(SELECT ${schema.eventPayloadBlobs.storage_path} FROM ${schema.eventPayloadBlobs} WHERE ${schema.eventPayloadBlobs.event_id} = ${schema.events.id})`;
    return {
      id: schema.events.id,
      type: schema.events.type,
      payload_json: options.metadataOnly ? sql<string>`''` : options.truncatePayload
        ? sql<string | null>`CASE WHEN length(${schema.events.payload_json}) > ${MAX_EVENT_PAYLOAD_JSON_CHARS} THEN NULL ELSE ${schema.events.payload_json} END`
        : schema.events.payload_json,
      payload_bytes: sql<number>`COALESCE(${blobByteLength}, octet_length(${schema.events.payload_json}))`,
      payload_json_chars: sql<number>`COALESCE(${blobCharLength}, length(${schema.events.payload_json}))`,
      payload_blob_storage_path: blobStoragePath,
      payload_blob_byte_length: blobByteLength,
      payload_blob_sha256: blobSha256,
      source: schema.events.source,
      channel_id: schema.events.channel_id,
      parent_event_id: schema.events.parent_event_id,
      deliver_at: schema.events.deliver_at,
      status: schema.events.status,
      fail_count: schema.events.fail_count,
      last_error: sql<string | null>`substr(${schema.events.last_error}, 1, 2048)`,
      idempotency_key: schema.events.idempotency_key,
      created_at: schema.events.created_at,
    };
  }

  function hydrateEventRows(rows: any[], payloadLimit = MAX_EVENT_PAYLOAD_BYTES): any[] {
    let remaining = MAX_EVENT_PAGE_PAYLOAD_BYTES;
    return rows.map(row => {
      const bytes = Number(row.payload_bytes);
      if (!Number.isFinite(bytes) || bytes > payloadLimit || bytes > remaining) return {...row, payload_truncated: true, payload_max_chars: payloadLimit};
      let payload: string;
      if (row.payload_blob_storage_path) {
        // Read only the declared bounded file, never an unbounded historical blob.
        const fd = openSync(resolveBlobPath(row.payload_blob_storage_path), 'r');
        try {
          if (fstatSync(fd).size !== bytes) throw new Error('Event payload blob size changed');
          const buffer = Buffer.alloc(bytes);
          let offset = 0;
          while (offset < bytes) {
            const count = readSync(fd, buffer, offset, bytes - offset, offset);
            if (!count) throw new Error('Event payload blob is incomplete');
            offset += count;
          }
          payload = buffer.toString('utf8');
        } finally {closeSync(fd);}
      } else {
        payload = orm.select({json:schema.events.payload_json}).from(schema.events).where(eq(schema.events.id,row.id)).get()!.json;
      }
      remaining -= bytes;
      return {...row, payload_json:payload, payload_max_chars:payloadLimit};
    });
  }

  function parseChunkQuery(url: string) {
    const params = new URL(url).searchParams;
    const offsetRaw = Number(params.get("offset") ?? 0);
    const limitRaw = Number(params.get("limit") ?? 65_536);
    const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(1, Math.floor(limitRaw)), MAX_EVENT_PAYLOAD_JSON_CHARS)
      : 65_536;
    return { offset, limit };
  }

  function resolveBlobPath(storagePath: string) {
    const absolute = resolve(dataDir, storagePath);
    const rel = relative(resolve(dataDir), absolute);
    if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) {
      throw new Error("Invalid event payload blob path");
    }
    return absolute;
  }

  function selectEventRows(
    query: ReturnType<typeof readEventQuery>,
    user: RequestUser | undefined,
    options: { includeAll: boolean },
  ): any[] {
    const {
      channelId,
      agentName,
      type,
      typePrefix,
      excludeTypePrefixes,
      sourceFilter,
      sourcePrefix,
      status,
      after,
      before,
      hasExplicitLimit,
      limit,
      descending,
      all,
      scheduledOnly,
      includeConsumedScheduled,
    } = query;
    const isRunnerRequest = user?.username === "runner";
    const isScopedRunner =
      isRunnerRequest && user?.runnerScope?.mode === "SCOPED";
    if (isScopedRunner && !agentName) {
      return [];
    }
    if (channelId && !access.canViewChannel(user, channelId)) return [];
    if (agentName && !access.canViewAgent(user, agentName)) {
      return [];
    }
    const now = Date.now();
    // includeAll (the sqlite export) stays uncapped — it is a deliberate,
    // rare dump; the client-facing all=1 is capped at MAX_EVENT_ROWS unless
    // the caller also passed limit, in which case limit wins.
    const rowCap = options.includeAll
      ? null
      : all && !hasExplicitLimit
        ? MAX_EVENT_ROWS
        : limit;
    const selectFields = eventRowSelectFields({ truncatePayload: !options.includeAll, metadataOnly: !options.includeAll });

    const whereClauses: any[] = [];

    if (channelId) {
      whereClauses.push(eq(schema.events.channel_id, channelId));
    }
    if (after) {
      whereClauses.push(gt(schema.events.created_at, Number(after)));
    }
    if (before) {
      whereClauses.push(lt(schema.events.created_at, Number(before)));
    }
    if (type) {
      whereClauses.push(eq(schema.events.type, type));
    }
    if (typePrefix) {
      whereClauses.push(typeStartsWith(typePrefix));
    }
    for (const excludeTypePrefix of excludeTypePrefixes) {
      whereClauses.push(not(typeStartsWith(excludeTypePrefix)));
    }
    if (sourceFilter) {
      whereClauses.push(eq(schema.events.source, sourceFilter));
    }
    if (sourcePrefix) {
      whereClauses.push(like(schema.events.source, `${sourcePrefix}%`));
    }
    if (status && !(agentName && isRunnerRequest)) {
      whereClauses.push(eq(schema.events.status, status));
    }

    if (scheduledOnly && !status && !includeConsumedScheduled) {
      whereClauses.push(eq(schema.events.status, "PENDING"));
    }

    if (!isRunnerRequest && !scheduledOnly) {
      whereClauses.push(
        or(
          isNull(schema.events.deliver_at),
          lte(schema.events.deliver_at, now),
        ) as any,
      );
    }

    if (agentName) {
      if (isRunnerRequest) {
        const pendingReceipts =
          status === "PENDING" ||
          (!status && scheduledOnly && !includeConsumedScheduled);
        const receiptClauses: any[] = [
          eq(schema.eventReceipts.agent_name, agentName),
        ];
        if (scheduledOnly && !includeConsumedScheduled) {
          receiptClauses.push(gt(schema.events.deliver_at, now));
        } else {
          receiptClauses.push(
            or(
              isNull(schema.events.deliver_at),
              lte(schema.events.deliver_at, now),
            ),
          );
        }
        if (status) {
          // Literal `'PENDING'` lets SQLite match the partial covering index
          // `idx_event_receipts_agent_pending (WHERE status = 'PENDING')`.
          receiptClauses.push(
            status === "PENDING"
              ? sql`${schema.eventReceipts.status} = 'PENDING'`
              : eq(schema.eventReceipts.status, status),
          );
          if (status === "PENDING") {
            receiptClauses.push(
              or(
                isNull(schema.eventReceipts.retry_at),
                lte(schema.eventReceipts.retry_at, now),
              ),
            );
          }
        } else if (scheduledOnly && !includeConsumedScheduled) {
          receiptClauses.push(sql`${schema.eventReceipts.status} = 'PENDING'`);
        }
        if (channelId) {
          // A runner's PENDING receipts are a small working set; unary + keeps
          // idx_events_channel from driving the join even before statistics
          // exist, so a busy channel is never walked event by event.
          receiptClauses.push(
            pendingReceipts
              ? sql`+${schema.events.channel_id} = ${channelId}`
              : eq(schema.events.channel_id, channelId),
          );
        }
        if (after) {
          receiptClauses.push(gt(schema.events.created_at, Number(after)));
        }
        if (before) {
          receiptClauses.push(lt(schema.events.created_at, Number(before)));
        }
        if (type) {
          receiptClauses.push(eq(schema.events.type, type));
        }
        if (typePrefix) {
          receiptClauses.push(typeStartsWith(typePrefix));
        }
        for (const excludeTypePrefix of excludeTypePrefixes) {
          receiptClauses.push(not(typeStartsWith(excludeTypePrefix)));
        }
        if (sourceFilter) {
          receiptClauses.push(eq(schema.events.source, sourceFilter));
        }
        if (sourcePrefix) {
          receiptClauses.push(like(schema.events.source, `${sourcePrefix}%`));
        }
        const joinedQuery = orm
          .select({
            event: selectFields,
            receiptStatus: schema.eventReceipts.status,
          })
          .from(schema.events)
          .innerJoin(
            schema.eventReceipts,
            eq(schema.events.id, schema.eventReceipts.event_id),
          )
          .where(and(...(receiptClauses as [any, ...any[]])))
          .orderBy(
            descending
              ? desc(schema.events.created_at)
              : asc(schema.events.created_at),
          );
        let joinedRows = (
          rowCap === null ? joinedQuery : joinedQuery.limit(rowCap)
        ).all() as Array<{
          event: any;
          receiptStatus: string;
        }>;

        if (!options.includeAll) {
          let remaining = MAX_EVENT_PAGE_PAYLOAD_BYTES;
          let count = 0;
          for (const row of joinedRows) {
            const bytes = row.event.payload_bytes;
            if (bytes <= MAX_EVENT_PAGE_PAYLOAD_BYTES) {
              if (bytes > remaining) break;
              remaining -= bytes;
            }
            count += 1;
          }
          joinedRows = joinedRows.slice(0,count);
        }

        return joinedRows.map((row) => row.event);
      }

      const agentChannels = orm
        .select({ channelId: schema.channelSubscriptions.channel_id })
        .from(schema.channelSubscriptions)
        .where(
          and(
            eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
            eq(schema.channelSubscriptions.subscriber_id, agentName),
          ),
        )
        .all();
      const channelIds = agentChannels.map((row) => row.channelId);
      const visibilityClauses: any[] = [];
      if (channelIds.length > 0) {
        visibilityClauses.push(inArray(schema.events.channel_id, channelIds));
      }
      if (visibilityClauses.length === 0) {
        return [];
      }
      const agentVisibility = or(...(visibilityClauses as [any, ...any[]]));
      if (agentVisibility) whereClauses.push(agentVisibility);
      whereClauses.push(
        (scheduledOnly
          ? includeConsumedScheduled
            ? not(isNull(schema.events.deliver_at))
            : gt(schema.events.deliver_at, now)
          : or(
              isNull(schema.events.deliver_at),
              lte(schema.events.deliver_at, now),
            )) as any,
      );
    } else if (scheduledOnly) {
      whereClauses.push(
        includeConsumedScheduled
          ? not(isNull(schema.events.deliver_at))
          : gt(schema.events.deliver_at, now),
      );
    }

    const whereExpr =
      whereClauses.length > 0
        ? and(...(whereClauses as [any, ...any[]]))
        : undefined;
    const dbQuery = orm
      .select(selectFields)
      .from(schema.events)
      .where(whereExpr)
      .orderBy(
        descending
          ? desc(schema.events.created_at)
          : asc(schema.events.created_at),
      );
    const rows = (rowCap === null ? dbQuery : dbQuery.limit(rowCap)).all() as any[];
    if (!isRunnerRequest) {
      return rows.filter(
        (row) => !row.channel_id || access.canViewChannel(user, row.channel_id),
      );
    }
    if (!isScopedRunner) return rows;
    return rows.filter(
      (row) => row.channel_id && access.canViewChannel(user, row.channel_id),
    );
  }

  function createEventExportSqlite(query: ReturnType<typeof readEventQuery>, rows: any[]) {
    const timestamp = new Date().toISOString();
    const filenameTimestamp = timestamp.replace(/[:.]/g, "-");
    const tmpDir = mkdtempSync(join(tmpdir(), "orgops-events-export-"));
    const dbPath = join(tmpDir, "orgops-events.sqlite");
    const exportDb = openDb(dbPath);
    try {
      exportDb.exec(`
        PRAGMA journal_mode=DELETE;
        PRAGMA synchronous=OFF;
        CREATE TABLE export_metadata (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE events (
          id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          source TEXT NOT NULL,
          channel_id TEXT,
          parent_event_id TEXT,
          created_at INTEGER NOT NULL,
          deliver_at INTEGER,
          status TEXT NOT NULL,
          fail_count INTEGER NOT NULL,
          last_error TEXT,
          idempotency_key TEXT,
          payload_json TEXT NOT NULL
        );
        CREATE TABLE channels (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          kind TEXT NOT NULL
        );
        CREATE TABLE event_type_counts (
          type TEXT PRIMARY KEY,
          count INTEGER NOT NULL
        );
        CREATE INDEX idx_export_events_type ON events(type);
        CREATE INDEX idx_export_events_channel_id ON events(channel_id);
        CREATE INDEX idx_export_events_created_at ON events(created_at);
      `);

      const insertEvent = exportDb.prepare(`
        INSERT INTO events (
          id,
          type,
          source,
          channel_id,
          parent_event_id,
          created_at,
          deliver_at,
          status,
          fail_count,
          last_error,
          idempotency_key,
          payload_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertEvents = exportDb.transaction((eventRows: any[]) => {
        for (const row of eventRows) {
          insertEvent.run(
            row.id,
            row.type,
            row.source,
            row.channel_id ?? null,
            row.parent_event_id ?? null,
            row.created_at,
            row.deliver_at ?? null,
            row.status,
            row.fail_count ?? 0,
            row.last_error ?? null,
            row.idempotency_key ?? null,
            row.payload_json,
          );
        }
      });
      insertEvents(rows);

      const channelIds = [
        ...new Set(
          rows
            .map((row) => row.channel_id)
            .filter((channelId): channelId is string => typeof channelId === "string" && channelId.length > 0),
        ),
      ];
      const channels =
        channelIds.length === 0
          ? []
          : (orm
              .select({
                id: schema.channels.id,
                name: schema.channels.name,
                kind: schema.channels.kind,
              })
              .from(schema.channels)
              .where(inArray(schema.channels.id, channelIds))
              .all() as Array<{ id: string; name: string; kind: string }>);
      const insertChannel = exportDb.prepare(
        "INSERT INTO channels (id, name, kind) VALUES (?, ?, ?)",
      );
      const insertChannels = exportDb.transaction(
        (channelRows: Array<{ id: string; name: string; kind: string }>) => {
          for (const channel of channelRows) {
            insertChannel.run(channel.id, channel.name, channel.kind);
          }
        },
      );
      insertChannels(channels);

      const typeCounts = new Map<string, number>();
      for (const row of rows) {
        typeCounts.set(row.type, (typeCounts.get(row.type) ?? 0) + 1);
      }
      const insertTypeCount = exportDb.prepare(
        "INSERT INTO event_type_counts (type, count) VALUES (?, ?)",
      );
      const insertTypeCounts = exportDb.transaction((counts: Map<string, number>) => {
        for (const [eventType, count] of counts) {
          insertTypeCount.run(eventType, count);
        }
      });
      insertTypeCounts(typeCounts);

      let earliestCreatedAt: number | null = null;
      let latestCreatedAt: number | null = null;
      for (const row of rows) {
        const createdAt = row.created_at;
        if (typeof createdAt !== "number") continue;
        if (earliestCreatedAt === null || createdAt < earliestCreatedAt) {
          earliestCreatedAt = createdAt;
        }
        if (latestCreatedAt === null || createdAt > latestCreatedAt) {
          latestCreatedAt = createdAt;
        }
      }
      const metadata: Record<string, string> = {
        schema_version: "orgops.event-export.sqlite.v1",
        exported_at: timestamp,
        source: "orgops-api",
        filters_json: JSON.stringify(serializeEventQueryFilters(query)),
        event_count: String(rows.length),
        channel_count: String(channels.length),
        event_type_count: String(typeCounts.size),
        earliest_created_at: earliestCreatedAt === null ? "" : String(earliestCreatedAt),
        latest_created_at: latestCreatedAt === null ? "" : String(latestCreatedAt),
      };
      const insertMetadata = exportDb.prepare(
        "INSERT INTO export_metadata (key, value) VALUES (?, ?)",
      );
      const insertMetadataRows = exportDb.transaction((values: Record<string, string>) => {
        for (const [key, value] of Object.entries(values)) {
          insertMetadata.run(key, value);
        }
      });
      insertMetadataRows(metadata);

      exportDb.close();
      const bytes = readFileSync(dbPath);
      return {
        bytes,
        filename: `orgops-events-${filenameTimestamp}.sqlite`,
      };
    } finally {
      if (exportDb.open) {
        exportDb.close();
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  function federatedEventIdempotencyKey(instanceId: string, remoteEventId: string) {
    return `federation:${instanceId}:${remoteEventId}`;
  }

  async function forwardRemoteProjectionEvent(input: {
    type: string;
    source: string;
    payload: unknown;
    channelId?: string;
    parentEventId?: string;
    deliverAt?: number;
    idempotencyKey?: string;
  }): Promise<any | null> {
    if (!input.channelId) return null;
    let link: any;
    try {
      link = orm
        .select()
        .from(schema.federationChannels)
        .where(
          and(
            eq(schema.federationChannels.local_channel_id, input.channelId),
            eq(schema.federationChannels.role, "REMOTE_PROJECTION"),
          ),
        )
        .get() as any;
    } catch (error) {
      if (String(error).includes("no such table: federation_channels")) return null;
      throw error;
    }
    if (!link) return null;
    const instance = orm
      .select()
      .from(schema.federationInstances)
      .where(eq(schema.federationInstances.id, link.home_instance_id ?? ""))
      .get() as any;
    if (!instance) throw new Error("Federation home instance not found.");
    const token = typeof instance.outbound_token === "string" ? instance.outbound_token.trim() : "";
    if (!token) throw new Error(`Federation peer "${instance.name}" has no outbound token.`);
    const baseUrl = String(instance.base_url ?? "").replace(/\/+$/, "");
    const response = await federationFetch(
      `${baseUrl}/api/federation/channels/${encodeURIComponent(link.remote_channel_id)}/events`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          type: input.type,
          source: input.source,
          payload: input.payload,
          parentEventId: input.parentEventId,
          deliverAt: input.deliverAt,
          idempotencyKey: input.idempotencyKey,
        }),
      },
    );
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`Federation forward failed: ${response.status} ${text}`);
    }
    const remoteEvent = (await response.json()) as {
      id?: string;
      type?: string;
      source?: string;
      payload?: unknown;
      parentEventId?: string;
      deliverAt?: number;
    };
    const remoteEventId = typeof remoteEvent.id === "string" ? remoteEvent.id : "";
    const localIdempotencyKey = remoteEventId
      ? federatedEventIdempotencyKey(instance.id, remoteEventId)
      : undefined;
    if (localIdempotencyKey) {
      const existing = orm
        .select()
        .from(schema.events)
        .where(eq(schema.events.idempotency_key, localIdempotencyKey))
        .get() as any;
      if (existing) return existing;
    }
    return insertEvent({
      type: remoteEvent.type ?? input.type,
      source: remoteEvent.source ?? input.source,
      payload: remoteEvent.payload ?? input.payload,
      channelId: input.channelId,
      parentEventId: remoteEvent.parentEventId ?? input.parentEventId,
      deliverAt: remoteEvent.deliverAt ?? input.deliverAt,
      idempotencyKey: localIdempotencyKey,
    });
  }

  // These events attest to an authorized channel operation, not just a payload.
  const lineageTypes = new Set(["channel.forked", "channel.split", "channel.merged"]);
  app.post("/api/events", async (c) => {
    const raw = await c.req.text();
    let body: any = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return jsonResponse(c, { error: "Invalid JSON" }, 400);
    }
    const parsed = EventSchema.safeParse(body);
    if (!parsed.success)
      return jsonResponse(c, { error: "Invalid payload" }, 400);
    if (Object.prototype.hasOwnProperty.call(body, "teamId")) {
      return jsonResponse(
        c,
        { error: "teamId is no longer supported. Use channelId." },
        400,
      );
    }

    const type = parsed.data.type ?? body?.type;
    if (lineageTypes.has(type)) {
      return jsonResponse(c, { error: "Use the channel fork or merge endpoint" }, 400);
    }
    const requestedSource = parsed.data.source ?? body?.source;
    const user = c.get("user") as { username?: string } | undefined;
    const source =
      user?.username && user.username !== "runner"
        ? `human:${user.username}`
        : requestedSource;
    if (!type || !source) {
      return jsonResponse(c, { error: "Missing type or source" }, 400);
    }
    if (type === "agent.context.compacted" || type === "agent.context.cleared") {
      return jsonResponse(
        c,
        {
          error:
            "Context lifecycle events must use the dedicated agent context compact/clear endpoint",
        },
        400,
      );
    }
    if (type === "message.created" && !parsed.data.channelId) {
      return jsonResponse(
        c,
        { error: "message.created requires channelId" },
        400,
      );
    }
    if (parsed.data.channelId && !access.canPostToChannel(user, parsed.data.channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    const normalizedPayload = normalizeSensitiveMessagePayload(
      type,
      parsed.data.payload ?? {},
    );
    const eventShapes = await getEventShapes();
    const validationResult = validateEventAgainstShapes(
      {
        type,
        source,
        payload: normalizedPayload,
        channelId: parsed.data.channelId,
        parentEventId: parsed.data.parentEventId,
        deliverAt: parsed.data.deliverAt,
        idempotencyKey: parsed.data.idempotencyKey,
      },
      eventShapes.shapes,
    );
    if (!validationResult.ok) {
      return jsonResponse(
        c,
        {
          error: "Event payload validation failed",
          validation: validationResult,
        },
        400,
      );
    }
    const postMembershipError = targetAgentMembershipError(
      type,
      parsed.data.channelId,
      normalizedPayload,
    );
    if (postMembershipError) {
      return jsonResponse(c, { error: postMembershipError }, 400);
    }

    try {
      const federatedRow = await forwardRemoteProjectionEvent({
        type,
        source,
        payload: normalizedPayload,
        channelId: parsed.data.channelId,
        parentEventId: parsed.data.parentEventId,
        deliverAt: parsed.data.deliverAt,
        idempotencyKey: parsed.data.idempotencyKey,
      });
      if (federatedRow) return jsonResponse(c, eventRowToApi(federatedRow), 201);
    } catch (error) {
      return jsonResponse(c, { error: String(error) }, 502);
    }

    if (parsed.data.idempotencyKey) {
      const existing = orm
        .select(eventRowSelectFields({ truncatePayload: true }))
        .from(schema.events)
        .where(eq(schema.events.idempotency_key, parsed.data.idempotencyKey))
        .get() as any;
      if (existing) return jsonResponse(c, eventRowToApi(existing), 200);
    }

    const row = insertEvent({ ...parsed.data, type, source, payload: normalizedPayload });
    return jsonResponse(c, eventRowToApi(row), 201);
  });

  app.get("/api/events/export.sqlite", (c) => {
    const query = readEventQuery(c.req.url);
    const user = c.get("user") as RequestUser | undefined;
    const rows = selectEventRows(query, user, {
      includeAll: true,
    });
    const { bytes, filename } = createEventExportSqlite(query, rows);
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "application/vnd.sqlite3",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    });
  });

  // Aggregate counters for dashboards. Replaces the `all=1` full-table dump the
  // UI used for five numbers: a GROUP BY over ~273k rows is milliseconds in
  // SQLite, the dump was an ~80 MB serialization that blocked the event loop.
  // Visibility matches the listing endpoint: events of existing channels the
  // user cannot view are excluded; channel-less and legacy-channel events count.
  app.get("/api/events/stats", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    const allChannelIds = orm
      .select({ id: schema.channels.id })
      .from(schema.channels)
      .all()
      .map((row) => row.id);
    const visibleIds = new Set(access.listVisibleChannelIds(user));
    const hiddenIds = allChannelIds.filter((id) => !visibleIds.has(id));
    const grouped = orm
      .select({ status: schema.events.status, count: sql<number>`count(*)` })
      .from(schema.events)
      .where(
        hiddenIds.length > 0
          ? or(
              isNull(schema.events.channel_id),
              not(inArray(schema.events.channel_id, hiddenIds)),
            )
          : undefined,
      )
      .groupBy(schema.events.status)
      .all() as Array<{ status: string; count: number }>;
    let total = 0;
    const byStatus: Record<string, number> = {};
    for (const row of grouped) {
      byStatus[row.status] = row.count;
      total += row.count;
    }
    return jsonResponse(c, { total, byStatus });
  });

  app.get("/api/events/:id/payload", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const { offset, limit } = parseChunkQuery(c.req.url);
    const row = orm
      .select(eventRowSelectFields({ truncatePayload: true }))
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as any | undefined;
    if (!row) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    if (row.channel_id && !access.canViewChannel(user, row.channel_id)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }

    const blobPath =
      typeof row.payload_blob_storage_path === "string"
        ? row.payload_blob_storage_path
        : "";
    if (blobPath) {
      const byteLength = Number(row.payload_blob_byte_length ?? 0);
      const totalChars = Number(row.payload_json_chars ?? 0);
      const handle = await open(resolveBlobPath(blobPath), "r");
      try {
        const readLength = Math.max(0, Math.min(limit, Math.max(0, byteLength - offset)));
        const buffer = Buffer.alloc(readLength);
        const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
        const nextOffset = offset + bytesRead;
        return jsonResponse(c, {
          eventId: id,
          storage: "file",
          totalChars,
          byteLength,
          offset,
          limit,
          chunk: buffer.subarray(0, bytesRead).toString("utf8"),
          chunkBase64: buffer.subarray(0, bytesRead).toString("base64"),
          nextOffset,
          done: nextOffset >= byteLength,
          sha256: row.payload_blob_sha256 ?? undefined,
        });
      } finally {
        await handle.close();
      }
    }

    const chunkRow = orm
      .select({
        totalChars: sql<number>`length(${schema.events.payload_json})`,
        chunk: sql<string>`substr(${schema.events.payload_json}, ${offset + 1}, ${limit})`,
        // SQLite length/substr count Unicode code points. JavaScript string
        // length counts UTF-16 units, so an emoji would make the next read skip.
        chunkChars: sql<number>`length(substr(${schema.events.payload_json}, ${offset + 1}, ${limit}))`,
      })
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as { totalChars: number; chunk: string; chunkChars: number } | undefined;
    if (!chunkRow) return jsonResponse(c, { error: "Not found" }, 404);
    const totalChars = Number(chunkRow.totalChars ?? 0);
    const chunk = chunkRow.chunk ?? "";
    const nextOffset = offset + Number(chunkRow.chunkChars ?? 0);
    return jsonResponse(c, {
      eventId: id,
      storage: "db",
      totalChars,
      offset,
      limit,
      chunk,
      nextOffset,
      done: nextOffset >= totalChars,
    });
  });

  app.get("/api/events/:id", (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const row = orm
      .select(eventRowSelectFields({ truncatePayload: true }))
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as any | undefined;
    if (!row) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    if (row.channel_id && !access.canViewChannel(user, row.channel_id)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    return jsonResponse(c, eventRowToApi(row));
  });

  app.patch("/api/events/:id", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const existing = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as any | undefined;
    if (!existing) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    if (existing.channel_id && !access.canPostToChannel(user, existing.channel_id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const now = Date.now();
    const isFutureScheduled =
      existing.status === "PENDING" &&
      typeof existing.deliver_at === "number" &&
      existing.deliver_at > now;
    if (!isFutureScheduled) {
      return jsonResponse(
        c,
        {
          error:
            "Only future scheduled events (status=PENDING with deliverAt in the future) can be updated.",
        },
        409,
      );
    }

    const raw = await c.req.text();
    let body: unknown = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return jsonResponse(c, { error: "Invalid JSON" }, 400);
    }
    const parsed = scheduledEventUpdateSchema.safeParse(body);
    if (!parsed.success) {
      return jsonResponse(c, { error: "Invalid payload" }, 400);
    }
    if (parsed.data.deliverAt !== undefined && parsed.data.deliverAt <= now) {
      return jsonResponse(c, { error: "deliverAt must be a future timestamp." }, 400);
    }

    const nextType = parsed.data.type ?? existing.type;
    if (lineageTypes.has(nextType) || lineageTypes.has(existing.type)) {
      return jsonResponse(c, { error: "Channel lineage events cannot be edited" }, 400);
    }
    const rawNextPayload =
      parsed.data.payload !== undefined
        ? parsed.data.payload
        : (() => {
            try {
              return JSON.parse(existing.payload_json ?? "{}");
            } catch {
              return {};
            }
          })();
    const nextPayload = normalizeSensitiveMessagePayload(nextType, rawNextPayload);
    const nextChannelId =
      parsed.data.channelId !== undefined
        ? parsed.data.channelId
        : (existing.channel_id ?? undefined);
    const nextParentEventId =
      parsed.data.parentEventId !== undefined
        ? parsed.data.parentEventId
        : (existing.parent_event_id ?? undefined);
    const nextDeliverAt = parsed.data.deliverAt ?? existing.deliver_at;

    const eventShapes = await getEventShapes();
    const validationResult = validateEventAgainstShapes(
      {
        type: nextType,
        source: existing.source,
        payload: nextPayload ?? {},
        channelId: nextChannelId ?? undefined,
        parentEventId: nextParentEventId ?? undefined,
        deliverAt: nextDeliverAt ?? undefined,
        idempotencyKey: existing.idempotency_key ?? undefined,
      },
      eventShapes.shapes,
    );
    if (!validationResult.ok) {
      return jsonResponse(
        c,
        {
          error: "Event payload validation failed",
          validation: validationResult,
        },
        400,
      );
    }
    const patchMembershipError = scheduledTriggerMembershipError(
      nextType,
      nextChannelId ?? undefined,
      nextPayload ?? {},
    );
    if (patchMembershipError) {
      return jsonResponse(c, { error: patchMembershipError }, 400);
    }

    orm
      .update(schema.events)
      .set({
        type: nextType,
        payload_json: JSON.stringify(nextPayload ?? {}),
        channel_id: nextChannelId ?? null,
        parent_event_id: nextParentEventId ?? null,
        deliver_at: nextDeliverAt ?? null,
      })
      .where(eq(schema.events.id, id))
      .run();

    const updated = orm
      .select(eventRowSelectFields({ truncatePayload: true }))
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as any | undefined;
    if (!updated) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    publishEventRow(updated);
    return jsonResponse(c, eventRowToApi(updated));
  });

  app.post("/api/events/:id/reveal-sensitive", async (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    if (!user?.username || user.username === "runner") {
      return jsonResponse(c, { error: "Authenticated human user required" }, 401);
    }

    const body = (await c.req.json().catch(() => ({}))) as { password?: unknown };
    const password = typeof body.password === "string" ? body.password : "";
    if (!password) {
      return jsonResponse(c, { error: "password is required" }, 400);
    }

    const human = orm
      .select({
        id: schema.humans.id,
        username: schema.humans.username,
        passwordHash: schema.humans.password_hash,
      })
      .from(schema.humans)
      .where(eq(schema.humans.username, user.username))
      .get() as { id: string; username: string; passwordHash: string } | undefined;
    if (!human || !await verifyPassword(password, human.passwordHash)) {
      return jsonResponse(c, { error: "Invalid credentials" }, 401);
    }

    const row = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as any | undefined;
    if (!row) return jsonResponse(c, { error: "Not found" }, 404);
    if (row.channel_id && !access.canViewChannel(user, row.channel_id)) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }

    let payload: unknown = {};
    try {
      payload = JSON.parse(row.payload_json ?? "{}");
    } catch {
      payload = {};
    }
    const ciphertextB64 = extractSensitiveCiphertext(payload);
    if (!ciphertextB64) {
      return jsonResponse(c, { error: "Event does not contain sensitive content" }, 400);
    }

    try {
      const plaintext = decryptSecret(getMasterKeyOrThrow(), ciphertextB64);
      insertEvent({
        type: "audit.sensitive_message.revealed",
        source: `human:${user.username}`,
        channelId: row.channel_id ?? undefined,
        payload: {
          eventId: row.id,
          eventType: row.type,
          revealedBy: user.username,
        },
        status: "DELIVERED",
      });
      return jsonResponse(c, { ok: true, text: plaintext });
    } catch {
      return jsonResponse(c, { error: "Unable to decrypt sensitive content" }, 422);
    }
  });

  app.get("/api/events", (c) => {
    const query = readEventQuery(c.req.url);
    const user = c.get("user") as RequestUser | undefined;
    const rows = selectEventRows(query, user, {
      includeAll: false,
    });
    const pollingRunner = user?.username === "runner" && Boolean(query.agentName);
    return jsonResponse(c, hydrateEventRows(rows, pollingRunner ? MAX_EVENT_PAGE_PAYLOAD_BYTES : MAX_EVENT_PAYLOAD_BYTES).map(eventRowToApi));
  });

  app.delete("/api/events", (c) => {
    if (!access.canManageInstance(c.get('user'))) return jsonResponse(c, {error:'Instance owner required'}, 403);
    const url = new URL(c.req.url);
    const params = url.searchParams;
    const channelId = params.get("channelId");
    const type = params.get("type");
    const sourceFilter = params.get("source");
    const status = params.get("status");
    const user = c.get("user") as RequestUser | undefined;
    if (user?.username !== "runner") {
      if (channelId && !access.canPostToChannel(user, channelId)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
    }

    const whereClauses: any[] = [];
    if (channelId) {
      whereClauses.push(eq(schema.events.channel_id, channelId));
    }
    if (type) {
      whereClauses.push(eq(schema.events.type, type));
    }
    if (sourceFilter) {
      whereClauses.push(eq(schema.events.source, sourceFilter));
    }
    if (status) {
      whereClauses.push(eq(schema.events.status, status));
    }

    const whereExpr =
      whereClauses.length > 0
        ? and(...(whereClauses as [any, ...any[]]))
        : undefined;
    const deletedCount =
      whereExpr === undefined
        ? ((orm
            .select({ count: sql<number>`count(*)` })
            .from(schema.events)
            .get() as { count: number } | undefined)?.count ?? 0)
        : ((orm
            .select({ count: sql<number>`count(*)` })
            .from(schema.events)
            .where(whereExpr)
            .get() as { count: number } | undefined)?.count ?? 0);

    if (whereExpr === undefined) {
      orm.delete(schema.events).run();
    } else {
      orm.delete(schema.events).where(whereExpr).run();
    }

    const auditSource =
      user?.username && user.username !== "runner"
        ? `human:${user.username}`
        : "system";
    insertEvent({
      type: "audit.events.cleared",
      source: auditSource,
      channelId: channelId ?? undefined,
      payload: {
        scope: whereExpr ? "filtered" : "all",
        deletedCount,
        filters: {
          channelId: channelId ?? undefined,
          type: type ?? undefined,
          source: sourceFilter ?? undefined,
          status: status ?? undefined,
        },
      },
    });
    return jsonResponse(c, { ok: true, deletedCount });
  });

  app.delete("/api/events/:id", (c) => {
    const id = c.req.param("id");
    const user = c.get("user") as RequestUser | undefined;
    const existing = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.id, id))
      .get() as any | undefined;
    if (!existing) {
      return jsonResponse(c, { error: "Not found" }, 404);
    }
    if (existing.channel_id && !access.canPostToChannel(user, existing.channel_id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const now = Date.now();
    const isFutureScheduled =
      existing.status === "PENDING" &&
      typeof existing.deliver_at === "number" &&
      existing.deliver_at > now;
    if (!isFutureScheduled) {
      return jsonResponse(
        c,
        {
          error:
            "Only future scheduled events (status=PENDING with deliverAt in the future) can be deleted.",
        },
        409,
      );
    }

    orm.delete(schema.eventReceipts).where(eq(schema.eventReceipts.event_id, id)).run();
    orm.delete(schema.events).where(eq(schema.events.id, id)).run();
    return jsonResponse(c, { ok: true, deleted: true, id });
  });

  app.delete("/api/channels/:channelId/messages", (c) => {
    const channelId = c.req.param("channelId");
    const user = c.get("user") as RequestUser | undefined;
    if (!access.canManageChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const whereExpr = and(
      eq(schema.events.channel_id, channelId),
      eq(schema.events.type, "message.created"),
    );
    const deletedCount =
      (orm
        .select({ count: sql<number>`count(*)` })
        .from(schema.events)
        .where(whereExpr)
        .get() as { count: number } | undefined)?.count ?? 0;

    orm.delete(schema.events).where(whereExpr).run();

    const source =
      user?.username && user.username !== "runner"
        ? `human:${user.username}`
        : "system";
    insertEvent({
      type: "audit.events.cleared",
      source,
      channelId,
      payload: {
        scope: "channel_messages",
        deletedCount,
        filters: {
          channelId,
          type: "message.created",
        },
      },
    });

    return jsonResponse(c, { ok: true, channelId, deletedCount });
  });

  function receiptAgentForRequest(c: any): string | null {
    const user = c.get("user") as RequestUser | undefined;
    if (user?.username !== "runner") return null;
    const requested = String(
      c.req.header("x-orgops-agent-name") ?? "",
    ).trim();
    if (!requested || !access.canViewAgent(user, requested)) return null;
    return requested;
  }

  function refreshAggregateEventStatus(eventId: string) {
    const receipts = orm
      .select({
        status: schema.eventReceipts.status,
        attemptCount: schema.eventReceipts.attempt_count,
        lastError: schema.eventReceipts.last_error,
      })
      .from(schema.eventReceipts)
      .where(eq(schema.eventReceipts.event_id, eventId))
      .all();
    if (receipts.length === 0) return;
    const pending = receipts.some((receipt) => receipt.status === "PENDING");
    const dead = receipts.some((receipt) => receipt.status === "DEAD");
    const status = pending ? "PENDING" : dead ? "DEAD" : "DELIVERED";
    const failCount = receipts.reduce(
      (maximum, receipt) => Math.max(maximum, receipt.attemptCount ?? 0),
      0,
    );
    const lastError =
      [...receipts].reverse().find((receipt) => receipt.lastError)?.lastError ??
      null;
    orm
      .update(schema.events)
      .set({ status, fail_count: failCount, last_error: lastError })
      .where(eq(schema.events.id, eventId))
      .run();
    const updated = orm
      .select()
      .from(schema.events)
      .where(eq(schema.events.id, eventId))
      .get();
    if (updated) publishEventRow(updated);
  }

  app.post("/api/events/:id/ack", (c) => {
    const id = c.req.param("id");
    const agentName = receiptAgentForRequest(c);
    if (!agentName) return jsonResponse(c, { error: "Runner agent identity required" }, 403);
    const receipt = orm
      .select()
      .from(schema.eventReceipts)
      .where(
        and(
          eq(schema.eventReceipts.event_id, id),
          eq(schema.eventReceipts.agent_name, agentName),
        ),
      )
      .get();
    if (!receipt) return jsonResponse(c, { error: "Receipt not found" }, 404);
    if (receipt.status !== "PENDING") {
      return jsonResponse(c, {
        ok: true,
        status: receipt.status,
        failCount: receipt.attempt_count,
      });
    }
    const now = Date.now();
    orm
      .update(schema.eventReceipts)
      .set({
        status: "DELIVERED",
        delivered_at: now,
        acked_at: now,
        retry_at: null,
        last_error: null,
      })
      .where(
        and(
          eq(schema.eventReceipts.event_id, id),
          eq(schema.eventReceipts.agent_name, agentName),
          eq(schema.eventReceipts.status, "PENDING"),
        ),
      )
      .run();
    refreshAggregateEventStatus(id);
    return jsonResponse(c, { ok: true, status: "DELIVERED" });
  });

  app.post("/api/events/:id/fail", async (c) => {
    const id = c.req.param("id");
    const agentName = receiptAgentForRequest(c);
    if (!agentName) return jsonResponse(c, { error: "Runner agent identity required" }, 403);
    const body = await c.req.json().catch(() => ({}));
    const configuredMax = Number(process.env.ORGOPS_EVENT_MAX_FAILURES ?? 25);
    const maxFailures = Number.isFinite(configuredMax) && configuredMax > 0
      ? Math.floor(configuredMax)
      : 25;
    const receipt = orm
      .select()
      .from(schema.eventReceipts)
      .where(
        and(
          eq(schema.eventReceipts.event_id, id),
          eq(schema.eventReceipts.agent_name, agentName),
        ),
      )
      .get();
    if (!receipt) return jsonResponse(c, { error: "Receipt not found" }, 404);
    if (receipt.status !== "PENDING") {
      return jsonResponse(c, {
        ok: true,
        status: receipt.status,
        failCount: receipt.attempt_count,
      });
    }
    const now = Date.now();
    if (receipt.retry_at !== null && receipt.retry_at > now) {
      return jsonResponse(c, {
        ok: true,
        status: "PENDING",
        failCount: receipt.attempt_count,
        retryAt: receipt.retry_at,
        ignored: true,
      });
    }
    const errorText = String(body.error ?? "Turn failed").slice(0, 8192);
    const providerBlocked =
      /no credits remaining|insufficient[_ ](?:credits|quota)|credit balance(?: is too low)?|billing quota|payment required|\b402\b|payment_required/i.test(
        errorText,
      );
    const nextCount = receipt.attempt_count + 1;
    const nextStatus =
      !providerBlocked && nextCount >= maxFailures ? "DEAD" : "PENDING";
    const baseMs = 1000;
    const maxRetryMs = 15 * 60 * 1000;
    const retryAt =
      nextStatus === "PENDING"
        ? now +
          (providerBlocked
            ? maxRetryMs
            : Math.min(
                maxRetryMs,
                baseMs * 2 ** Math.min(nextCount - 1, 20),
              ))
        : null;
    orm
      .update(schema.eventReceipts)
      .set({
        status: nextStatus,
        attempt_count: nextCount,
        last_error: errorText,
        retry_at: retryAt,
      })
      .where(
        and(
          eq(schema.eventReceipts.event_id, id),
          eq(schema.eventReceipts.agent_name, agentName),
          eq(schema.eventReceipts.status, "PENDING"),
          or(
            isNull(schema.eventReceipts.retry_at),
            lte(schema.eventReceipts.retry_at, now),
          ),
        ),
      )
      .run();
    refreshAggregateEventStatus(id);
    if (nextStatus === "DEAD") {
      insertEvent({
        type: "event.deadlettered",
        payload: { eventId: id, failCount: nextCount, agentName },
        source: "system",
        idempotencyKey: `deadletter:${id}:${agentName}`,
        status: "DELIVERED",
      });
    }
    return jsonResponse(c, {
      ok: true,
      status: nextStatus,
      failCount: nextCount,
      retryAt: retryAt ?? undefined,
    });
  });

  app.get("/api/event-types", async (c) => {
    const eventShapes = await getEventShapes();
    return jsonResponse(c, {
      eventTypes: serializeEventShapes(eventShapes.shapes),
      loadErrors: eventShapes.loadErrors,
    });
  });
}
