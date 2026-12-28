import type { Hono } from "hono";
import { sql } from "drizzle-orm";
import { and, desc, eq, inArray } from "drizzle-orm";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";

type MemoryDeps = {
  orm: OrgOpsDrizzleDb;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  access: AccessControl;
};

type ChannelMode = "recent" | "full";
type CrossMode = "recent" | "full";
const DEFAULT_MEMORY_SUMMARY_MAX_CHARS = 24_000;

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  return text.length > 0 ? text : null;
}

function asInt(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
}

function readPositiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const MEMORY_SUMMARY_MAX_CHARS = readPositiveIntEnv(
  process.env.ORGOPS_MEMORY_SUMMARY_MAX_CHARS,
  DEFAULT_MEMORY_SUMMARY_MAX_CHARS,
);

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function serializeJsonObject(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "{}";
  return JSON.stringify(value);
}

function clampSummaryText(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length <= MEMORY_SUMMARY_MAX_CHARS) return text;
  const omitted = text.length - MEMORY_SUMMARY_MAX_CHARS;
  return `${text.slice(0, MEMORY_SUMMARY_MAX_CHARS)}\n...[truncated ${omitted} chars]`;
}

export function registerMemoryRoutes(app: Hono<any>, deps: MemoryDeps) {
  const { orm, jsonResponse, access } = deps;

  const channelTable = (mode: ChannelMode) =>
    mode === "recent" ? schema.channelMemoryRecent : schema.channelMemoryFull;
  const crossTable = (mode: CrossMode) =>
    mode === "recent" ? schema.crossChannelMemoryRecent : schema.crossChannelMemoryFull;

  async function parseBody(c: any): Promise<any | null> {
    const raw = await c.req.text();
    try {
      return raw ? JSON.parse(raw) : {};
    } catch {
      return null;
    }
  }

  function mapChannelRecord(row: any, mode: ChannelMode) {
    if (!row) return null;
    return {
      agentName: row.agent_name,
      channelId: row.channel_id,
      summaryText: row.summary_text ?? "",
      ...(mode === "recent" ? { windowStartAt: asInt(row.window_start_at, 0) } : {}),
      lastProcessedAt: asInt(row.last_processed_at, 0),
      ...(asNonEmptyString(row.last_processed_event_id)
        ? { lastProcessedEventId: row.last_processed_event_id }
        : {}),
      version: asInt(row.version, 0),
      createdAt: asInt(row.created_at, 0),
      updatedAt: asInt(row.updated_at, 0),
    };
  }

  function mapCrossRecord(row: any, mode: CrossMode) {
    if (!row) return null;
    return {
      agentName: row.agent_name,
      summaryText: row.summary_text ?? "",
      ...(mode === "recent" ? { windowStartAt: asInt(row.window_start_at, 0) } : {}),
      lastProcessedAt: asInt(row.last_processed_at, 0),
      ...(asNonEmptyString(row.last_processed_event_id)
        ? { lastProcessedEventId: row.last_processed_event_id }
        : {}),
      inputSignature: row.input_signature ?? "",
      ...(mode === "full"
        ? {
            channelWatermarks: parseJsonObject(row.channel_watermarks_json),
            pendingDeltaText: row.pending_delta_text ?? "",
            pendingWatermarks: parseJsonObject(row.pending_watermarks_json),
          }
        : {}),
      version: asInt(row.version, 0),
      createdAt: asInt(row.created_at, 0),
      updatedAt: asInt(row.updated_at, 0),
    };
  }

  function registerChannel(mode: ChannelMode) {
    const table = channelTable(mode);
    const path = `/api/memory/channel/${mode}`;

    app.get(path, (c) => {
      const agentName = asNonEmptyString(c.req.query("agentName"));
      if (!agentName) return jsonResponse(c, { error: "agentName is required" }, 400);
      const user = c.get("user") as RequestUser | undefined;
      if (!access.canViewAgent(user, agentName)) {
        return jsonResponse(c, { error: "Not found" }, 404);
      }
      const channelId = asNonEmptyString(c.req.query("channelId"));
      if (channelId && !access.canViewChannel(user, channelId)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
      if (channelId) {
        const record = orm
          .select()
          .from(table)
          .where(and(eq(table.agent_name, agentName), eq(table.channel_id, channelId)))
          .get();
        return jsonResponse(c, { record: mapChannelRecord(record, mode) });
      }
      const channelIdsRaw = asNonEmptyString(c.req.query("channelIds"));
      const channelIds = channelIdsRaw
        ? channelIdsRaw.split(",").map((entry) => entry.trim()).filter(Boolean)
        : [];
      for (const requestedChannelId of channelIds) {
        if (!access.canViewChannel(user, requestedChannelId)) {
          return jsonResponse(c, { error: "Forbidden" }, 403);
        }
      }
      const records =
        channelIds.length > 0
          ? orm
              .select()
              .from(table)
              .where(and(eq(table.agent_name, agentName), inArray(table.channel_id, channelIds)))
              .orderBy(desc(table.updated_at))
              .all()
          : orm
              .select()
              .from(table)
              .where(eq(table.agent_name, agentName))
              .orderBy(desc(table.updated_at))
              .all();
      return jsonResponse(c, {
        records: records
          .filter((record) => access.canViewChannel(user, record.channel_id))
          .map((record) => mapChannelRecord(record, mode)),
      });
    });

    app.put(path, async (c) => {
      const body = await parseBody(c);
      if (!body) return jsonResponse(c, { error: "Invalid JSON" }, 400);
      const agentName = asNonEmptyString(body.agentName);
      const channelId = asNonEmptyString(body.channelId);
      if (!agentName || !channelId) {
        return jsonResponse(c, { error: "agentName and channelId are required" }, 400);
      }
      const user = c.get("user") as RequestUser | undefined;
      if (!access.canManageAgent(user, agentName) || !access.canPostToChannel(user, channelId)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }

      const existing = orm
        .select()
        .from(table)
        .where(and(eq(table.agent_name, agentName), eq(table.channel_id, channelId)))
        .get() as any;
      const hasExpectedVersion = Object.prototype.hasOwnProperty.call(
        body,
        "expectedVersion",
      );
      const expectedVersion =
        body.expectedVersion === null
          ? null
          : typeof body.expectedVersion === "number" &&
              Number.isFinite(body.expectedVersion)
            ? Math.floor(body.expectedVersion)
            : undefined;
      if (
        hasExpectedVersion &&
        (expectedVersion === undefined ||
          (expectedVersion === null
            ? Boolean(existing)
            : !existing || asInt(existing.version, 0) !== expectedVersion))
      ) {
        return jsonResponse(
          c,
          {
            error: "Version conflict",
            expectedVersion,
            actualVersion: existing ? asInt(existing.version, 0) : null,
          },
          409,
        );
      }
      const nextProcessedAt = asInt(body.lastProcessedAt, 0);
      const nextProcessedEventId = asNonEmptyString(body.lastProcessedEventId);
      if ((nextProcessedAt > 0) !== Boolean(nextProcessedEventId)) {
        return jsonResponse(c, { error: "A channel watermark requires both lastProcessedAt and lastProcessedEventId" }, 400);
      }
      if (
        existing &&
        nextProcessedAt < asInt(existing.last_processed_at, 0) &&
        !(mode === "recent" && nextProcessedAt === 0 && !asNonEmptyString(body.summaryText))
      ) {
        return jsonResponse(c, { error: "Memory watermark cannot regress" }, 409);
      }
      if (nextProcessedEventId) {
        const watermarkEvent = orm
          .select({
            channelId: schema.events.channel_id,
            createdAt: schema.events.created_at,
            deliverAt: schema.events.deliver_at,
          })
          .from(schema.events)
          .where(eq(schema.events.id, nextProcessedEventId))
          .get();
        if (
          !watermarkEvent ||
          watermarkEvent.channelId !== channelId ||
          watermarkEvent.createdAt !== nextProcessedAt ||
          nextProcessedAt > Date.now() ||
          (watermarkEvent.deliverAt !== null && watermarkEvent.deliverAt > Date.now())
        ) {
          return jsonResponse(c, { error: "Memory watermark does not match an eligible channel event" }, 400);
        }
      }
      const now = Date.now();
      const patch = {
        summary_text: clampSummaryText(body.summaryText),
        ...(mode === "recent" ? { window_start_at: asInt(body.windowStartAt, 0) } : {}),
        last_processed_at: nextProcessedAt,
        last_processed_event_id: nextProcessedEventId,
        version: asInt(existing?.version, 0) + 1,
        updated_at: now,
      };
      if (existing) {
        orm
          .update(table)
          .set(patch)
          .where(and(eq(table.agent_name, agentName), eq(table.channel_id, channelId)))
          .run();
      } else {
        orm
          .insert(table)
          .values({
            agent_name: agentName,
            channel_id: channelId,
            ...patch,
            created_at: now,
          } as any)
          .run();
      }
      const record = orm
        .select()
        .from(table)
        .where(and(eq(table.agent_name, agentName), eq(table.channel_id, channelId)))
        .get();
      return jsonResponse(c, { record: mapChannelRecord(record, mode) });
    });
  }

  function registerCross(mode: CrossMode) {
    const table = crossTable(mode);
    const path = `/api/memory/cross/${mode}`;

    app.get(path, (c) => {
      const agentName = asNonEmptyString(c.req.query("agentName"));
      if (!agentName) return jsonResponse(c, { error: "agentName is required" }, 400);
      const user = c.get("user") as RequestUser | undefined;
      if (!access.canManageAgent(user, agentName)) {
        return jsonResponse(c, { error: "Not found" }, 404);
      }
      const record = orm
        .select()
        .from(table)
        .where(eq(table.agent_name, agentName))
        .get();
      return jsonResponse(c, { record: mapCrossRecord(record, mode) });
    });

    app.put(path, async (c) => {
      const body = await parseBody(c);
      if (!body) return jsonResponse(c, { error: "Invalid JSON" }, 400);
      const agentName = asNonEmptyString(body.agentName);
      if (!agentName) return jsonResponse(c, { error: "agentName is required" }, 400);
      const user = c.get("user") as RequestUser | undefined;
      if (!access.canManageAgent(user, agentName)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
      const inputSignature = asNonEmptyString(body.inputSignature);
      if (!inputSignature) {
        return jsonResponse(c, { error: "inputSignature is required for cross-channel memory" }, 400);
      }
      const existing = orm
        .select()
        .from(table)
        .where(eq(table.agent_name, agentName))
        .get() as any;
      const hasExpectedVersion = Object.prototype.hasOwnProperty.call(
        body,
        "expectedVersion",
      );
      const expectedVersion =
        body.expectedVersion === null
          ? null
          : typeof body.expectedVersion === "number" &&
              Number.isFinite(body.expectedVersion)
            ? Math.floor(body.expectedVersion)
            : undefined;
      if (
        hasExpectedVersion &&
        (expectedVersion === undefined ||
          (expectedVersion === null
            ? Boolean(existing)
            : !existing || asInt(existing.version, 0) !== expectedVersion))
      ) {
        return jsonResponse(
          c,
          {
            error: "Version conflict",
            expectedVersion,
            actualVersion: existing ? asInt(existing.version, 0) : null,
          },
          409,
        );
      }
      const hasChannelWatermarks = Object.prototype.hasOwnProperty.call(
        body,
        "channelWatermarks",
      );
      const hasPendingDeltaText = Object.prototype.hasOwnProperty.call(
        body,
        "pendingDeltaText",
      );
      const hasPendingWatermarks = Object.prototype.hasOwnProperty.call(
        body,
        "pendingWatermarks",
      );
      const now = Date.now();
      const patch = {
        summary_text: clampSummaryText(body.summaryText),
        ...(mode === "recent" ? { window_start_at: asInt(body.windowStartAt, 0) } : {}),
        last_processed_at: asInt(body.lastProcessedAt, 0),
        last_processed_event_id: asNonEmptyString(body.lastProcessedEventId),
        input_signature: inputSignature,
        ...(mode === "full"
          ? {
              channel_watermarks_json: hasChannelWatermarks
                ? serializeJsonObject(body.channelWatermarks)
                : (existing?.channel_watermarks_json ?? "{}"),
              pending_delta_text: hasPendingDeltaText
                ? clampSummaryText(body.pendingDeltaText)
                : (existing?.pending_delta_text ?? ""),
              pending_watermarks_json: hasPendingWatermarks
                ? serializeJsonObject(body.pendingWatermarks)
                : (existing?.pending_watermarks_json ?? "{}"),
            }
          : {}),
        version: asInt(existing?.version, 0) + 1,
        updated_at: now,
      };
      if (existing) {
        orm
          .update(table)
          .set(patch)
          .where(eq(table.agent_name, agentName))
          .run();
      } else {
        orm
          .insert(table)
          .values({
            agent_name: agentName,
            ...patch,
            created_at: now,
          } as any)
          .run();
      }
      const record = orm
        .select()
        .from(table)
        .where(eq(table.agent_name, agentName))
        .get();
      return jsonResponse(c, { record: mapCrossRecord(record, mode) });
    });
  }

  registerChannel("recent");
  registerChannel("full");
  registerCross("recent");
  registerCross("full");

  app.delete("/api/memory", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (user?.username !== "runner" || user.runnerScope?.mode === "SCOPED") {
      return jsonResponse(c, { error: "Runner token required" }, 401);
    }
    const countRows = {
      channelRecent:
        (orm
          .select({ count: sql<number>`count(*)` })
          .from(schema.channelMemoryRecent)
          .get() as { count: number } | undefined)?.count ?? 0,
      channelFull:
        (orm
          .select({ count: sql<number>`count(*)` })
          .from(schema.channelMemoryFull)
          .get() as { count: number } | undefined)?.count ?? 0,
      crossRecent:
        (orm
          .select({ count: sql<number>`count(*)` })
          .from(schema.crossChannelMemoryRecent)
          .get() as { count: number } | undefined)?.count ?? 0,
      crossFull:
        (orm
          .select({ count: sql<number>`count(*)` })
          .from(schema.crossChannelMemoryFull)
          .get() as { count: number } | undefined)?.count ?? 0,
    };

    orm.delete(schema.channelMemoryRecent).run();
    orm.delete(schema.channelMemoryFull).run();
    orm.delete(schema.crossChannelMemoryRecent).run();
    orm.delete(schema.crossChannelMemoryFull).run();

    return jsonResponse(c, {
      ok: true,
      clearedCount:
        countRows.channelRecent +
        countRows.channelFull +
        countRows.crossRecent +
        countRows.crossFull,
      tables: countRows,
    });
  });
}
