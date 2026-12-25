import { registerGoogleAuthRoutes } from "./routes/google-auth";
import { createSessionStore, sessionLifetimeFromEnv } from "./session-store";
import { Hono } from "hono";
import {registerHttpBoundaries} from "./http-boundaries";
import { createNodeWebSocket } from "@hono/node-ws";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createHash,
  randomBytes,
  randomUUID,
  scryptSync,
} from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";

import { decryptSecret, encryptSecret, parseMasterKey } from "@orgops/crypto";
import {
  createDrizzleDb,
  openDb,
  migrate,
  optimizeDb,
  schema,
  startDbOptimizer,
  type OrgOpsDb,
  type OrgOpsDrizzleDb,
} from "@orgops/db";
import { EventBus } from "@orgops/event-bus";
import {
  AuthLoginSchema,
  EventSchema,
  type EventShapeDefinition,
  getCoreEventShapes,
  resolveModelCapabilities,
  serializeEventShapes,
  validateEventAgainstShapes,
} from "@orgops/schemas";
import {
  listSkills,
  loadSkillEventShapes,
  resolveSkillRoots,
} from "@orgops/skills";
import { registerAuthRoutes } from "./routes/auth";
import { registerModelsRoutes } from "./routes/models";
import { createAgentTransfer, type AgentTransferBundle } from "./agent-transfer";
import { registerAgentsRoutes } from "./routes/agents";
import { registerCollabRoutes } from "./routes/collab";
import { registerEventsRoutes } from "./routes/events";
import { registerMemoryRoutes } from "./routes/memory";
import { registerContextRoutes } from "./routes/context";
import { registerTurnRoutes } from "./routes/turns";
import { registerRuntimeRoutes } from "./routes/runtime";
import { registerSkillsRoutes } from "./routes/skills";
import { registerMarketplaceRoutes } from "./routes/marketplace";
import { registerMeetingRoutes } from "./routes/meetings";
import { registerSecretsRoutes } from "./routes/secrets";
import { registerWsRoutes, type WsServerMessage } from "./routes/ws";
import { registerHumansRoutes } from "./routes/humans";
import { registerRunnersRoutes } from "./routes/runners";
import { registerIntegrationKeysRoutes } from "./routes/integration-keys";
import { registerEmbedRoutes } from "./routes/embed";
import { registerBillingRoutes } from "./routes/billing";
import { registerNotificationRoutes } from "./routes/notifications";
import { registerSidebarRoutes } from "./routes/sidebar";
import { registerErrorEscalationRoutes } from "./routes/error-escalation";
import { registerBrandingRoutes } from "./routes/branding";
import {
  listRetentionArchives,
  pruneExpiredTelemetry,
  readEventRetentionConfig,
  resolveRetentionArchiveDir,
  resolveRetentionArchiveFile,
  startEventRetention,
} from "./event-retention";
import { registerVoiceRoutes } from "./routes/voice";
import { createVoiceTranscriber } from "./voice-transcriber";
import { createRealtimeVoice } from "./voice-realtime";
import { createVoiceBroker } from "./voice-broker";
import type { transcribe as TranscribeFn } from "@orgops/llm";
import { registerFederationRoutes } from "./routes/federation";
import { registerWorkspacePublicationRoutes } from "./routes/workspace-publications";
import { registerSchedulesRoutes } from "./routes/schedules";
import { createRecurringScheduler } from "./recurring-scheduler";
import { createReplyDraftAuthorizer, createRunnerSocketHub } from "./runner-socket";
import {
  findActiveRunnerTokenByToken,
  parseStringArraySafe as parseRunnerScopeChannels,
  touchRunnerTokenLastUsed,
} from "./agent-invite-auth";
import { registerAgentInviteRoutes } from "./routes/agent-invites";
import { createAccessControl, type RequestUser } from "./routes/access";
import {hashPasswordAsync,verifyPasswordAsync} from './passwords';
import {federationFetch} from './federation-transport';

export type AppConfig = {
  db?: OrgOpsDb;
  dbPath?: string;
  dataDir?: string;
  adminUser?: string;
  adminPass?: string;
  /** `provider` or `provider:model`. Seeds the default `system` agent on an empty agents table. */
  systemAgentModel?: string;
  runnerToken?: string;
  runnerApiUrl?: string;
  projectRoot?: string;
  /** Overrides speech-to-text for the channel transcriber (tests). */
  voiceTranscribe?: typeof TranscribeFn;
  voiceTranscriberEnv?: () => Record<string, string | undefined>;
  /** Overrides the HTTP client used to create OpenAI realtime calls (tests). */
  realtimeFetch?: typeof fetch;
  /** Overrides the HTTP client used to sync live provider pricing (tests). */
  billingPriceFetch?: typeof fetch;
  /** Overrides how long a human session may stay idle (defaults to ORGOPS_SESSION_IDLE_TIMEOUT_HOURS). */
  sessionIdleTimeoutMs?: number;
  /** Overrides how long a human session may last after sign-in (defaults to ORGOPS_SESSION_MAX_AGE_HOURS). */
  sessionMaxAgeMs?: number;
};

type AppEnv = {
  Variables: {
    user: { id?: string; username: string; mustChangePassword: boolean };
  };
};

export function createApp(config: AppConfig = {}) {
  const app = new Hono<AppEnv>();
  registerHttpBoundaries(app);
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });
  const PROJECT_ROOT = resolve(
    config.projectRoot ??
      process.env.ORGOPS_PROJECT_ROOT ??
      resolve(dirname(fileURLToPath(import.meta.url)), "../../.."),
  );
  const DATA_DIR = (() => {
    if (!config.dataDir) return join(PROJECT_ROOT, ".orgops-data");
    return config.dataDir.startsWith("/")
      ? config.dataDir
      : resolve(PROJECT_ROOT, config.dataDir);
  })();
  const dbPath = (() => {
    if (!config.dbPath) return join(DATA_DIR, "orgops.sqlite");
    if (config.dbPath === ":memory:" || config.dbPath.startsWith("/"))
      return config.dbPath;
    return resolve(PROJECT_ROOT, config.dbPath);
  })();
  const db = config.db ?? openDb(dbPath);
  migrate(db);
  // Before serving: give the query planner statistics (see optimizeDb).
  optimizeDb(db, "open");
  const orm = createDrizzleDb(db);

  const bus = new EventBus<WsServerMessage>();
  const sessionLifetime = sessionLifetimeFromEnv();
  const sessions = createSessionStore({
    db,
    idleTimeoutMs: config.sessionIdleTimeoutMs ?? sessionLifetime.idleTimeoutMs,
    maxAgeMs: config.sessionMaxAgeMs ?? sessionLifetime.maxAgeMs,
  });

  const ADMIN_USER =
    config.adminUser ?? process.env.ORGOPS_ADMIN_USER ?? "admin";
  const ADMIN_PASS =
    config.adminPass ?? process.env.ORGOPS_ADMIN_PASS ?? "admin";
  const RUNNER_TOKEN =
    config.runnerToken ?? process.env.ORGOPS_RUNNER_TOKEN ?? "dev-runner-token";
  const RUNNER_API_URL =
    config.runnerApiUrl ??
    process.env.ORGOPS_RUNNER_API_URL ??
    process.env.ORGOPS_PUBLIC_API_URL ??
    `http://localhost:${process.env.PORT ?? "8787"}`;

  const FILES_DIR = join(PROJECT_ROOT, "files");
  const EVENT_PAYLOAD_BLOBS_DIR = join(DATA_DIR, "event-payloads");
  const SKILL_ROOTS = resolveSkillRoots(PROJECT_ROOT);
  let lastEventCreatedAt =
    (
      db.prepare("SELECT COALESCE(MAX(created_at), 0) AS max_created_at FROM events").get() as
        | { max_created_at?: number }
        | undefined
    )?.max_created_at ?? 0;

  mkdirSync(FILES_DIR, { recursive: true });
  mkdirSync(EVENT_PAYLOAD_BLOBS_DIR, { recursive: true });

  function hashPassword(password: string) {
    const salt = randomBytes(16).toString("hex");
    const derived = scryptSync(password, salt, 64).toString("hex");
    return `scrypt$${salt}$${derived}`;
  }


  const existingHuman = orm
    .select({ id: schema.humans.id })
    .from(schema.humans)
    .limit(1)
    .get();
  if (!existingHuman) {
    const now = Date.now();
    orm
      .insert(schema.humans)
      .values({
        id: randomUUID(),
        username: ADMIN_USER,
        human_role: "OWNER",
        password_hash: hashPassword(ADMIN_PASS),
        must_change_password: 0,
        created_at: now,
        updated_at: now,
        invited_by_human_id: null,
      })
      .run();
  }

  seedDefaultSystemAgent(orm, DATA_DIR, config.systemAgentModel);

  function jsonResponse(c: any, data: unknown, status = 200) {
    return c.json(data, status);
  }

  function mapSqliteConstraintError(error: unknown) {
    if (!error || typeof error !== "object") return null;
    const code = (error as { code?: unknown }).code;
    const message = (error as { message?: unknown }).message;
    if (typeof code !== "string" && typeof message !== "string") return null;
    const text = `${code ?? ""} ${message ?? ""}`;
    if (!text.includes("SQLITE_CONSTRAINT")) return null;

    if (text.includes("UNIQUE")) {
      if (text.includes("channels.name")) {
        return { status: 409, body: { error: "Channel name already exists" } };
      }
      return { status: 409, body: { error: "Resource already exists" } };
    }
    if (text.includes("FOREIGNKEY")) {
      return { status: 400, body: { error: "Invalid reference in request" } };
    }
    if (text.includes("NOTNULL") || text.includes("CHECK")) {
      return { status: 400, body: { error: "Invalid request payload" } };
    }

    return { status: 400, body: { error: "Invalid request" } };
  }

  app.onError((error, c) => {
    const mapped = mapSqliteConstraintError(error);
    if (mapped) return jsonResponse(c, mapped.body, mapped.status);
    console.error(error);
    return jsonResponse(c, { error: "Internal Server Error" }, 500);
  });

  app.get("/health", (c) =>
    jsonResponse(c, {
      status: "ok",
      service: "orgops-api",
      now: Date.now(),
    }),
  );

  function attachSourceAgent(
    runnerUser: RequestUser,
    sourceAgentName: string | undefined,
  ): RequestUser {
    const trimmed = (sourceAgentName ?? "").trim();
    if (!trimmed) return runnerUser;
    const scoped = runnerUser.runnerScope?.mode === "SCOPED" ? runnerUser.runnerScope : null;
    if (scoped?.allowedAgentName && scoped.allowedAgentName !== trimmed) {
      return runnerUser;
    }
    const agent = orm
      .select({ name: schema.agents.name, role: schema.agents.agent_role })
      .from(schema.agents)
      .where(eq(schema.agents.name, trimmed))
      .get() as { name: string; role: string | null } | undefined;
    if (!agent) return runnerUser;
    return {
      ...runnerUser,
      sourceAgentName: agent.name,
      sourceAgentRole: agent.role === "SYSTEM" ? "SYSTEM" : "STANDARD",
    };
  }

  function resolveRunnerUserFromToken(
    token: string | undefined,
    sourceAgentName?: string,
  ) {
    if (!token) return null;
    if (RUNNER_TOKEN && token === RUNNER_TOKEN) {
      return attachSourceAgent({
        username: "runner",
        mustChangePassword: false,
        runnerScope: { mode: "GLOBAL" as const },
      }, sourceAgentName);
    }
    const scoped = findActiveRunnerTokenByToken(orm, token);
    if (!scoped) return null;
    touchRunnerTokenLastUsed(orm, scoped.id);
    const mode: "GLOBAL" | "SCOPED" =
      scoped.runner_scope_mode === "GLOBAL" ? "GLOBAL" : "SCOPED";
    return attachSourceAgent({
      username: "runner",
      mustChangePassword: false,
      runnerScope: {
        mode,
        tokenId: scoped.id,
        allowedAgentName:
          mode === "SCOPED"
            ? (scoped.allowed_agent_name ?? undefined)
            : undefined,
        allowedRunnerId:
          mode === "SCOPED"
            ? (scoped.allowed_runner_id ?? undefined)
            : undefined,
        allowedChannelIds:
          mode === "SCOPED"
            ? parseRunnerScopeChannels(scoped.allowed_channel_ids_json)
            : undefined,
        allowChannelExpansion:
          mode === "SCOPED"
            ? Boolean(scoped.allow_channel_expansion)
            : undefined,
        inviteId: scoped.invite_id ?? undefined,
      },
    }, sourceAgentName);
  }

  function requireAuth(c: any, next: any) {
    const runnerHeader = c.req.header("x-orgops-runner-token");
    const runnerUser = resolveRunnerUserFromToken(
      runnerHeader,
      c.req.header("x-orgops-agent-name"),
    );
    if (runnerUser) {
      c.set("user", runnerUser);
      return next();
    }
    const cookie = c.req.header("cookie") ?? "";
    const match = cookie.match(/orgops_session=([^;]+)/);
    if (!match) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const session = sessions.get(match[1]);
    if (!session) return jsonResponse(c, { error: "Unauthorized" }, 401);
    c.set("user", session);
    return next();
  }

  function requireRunnerAuth(c: any, next: any) {
    const runnerHeader = c.req.header("x-orgops-runner-token");
    const runnerUser = resolveRunnerUserFromToken(
      runnerHeader,
      c.req.header("x-orgops-agent-name"),
    );
    if (!runnerUser) {
      return jsonResponse(c, { error: "Runner token required" }, 401);
    }
    c.set("user", runnerUser);
    return next();
  }

  function parseJson<T>(input: string, fallback: T): T {
    try {
      return JSON.parse(input) as T;
    } catch {
      return fallback;
    }
  }

  const MAX_EVENT_PAYLOAD_JSON_CHARS = 262_144;

  function eventPayloadBlobRef(row: any) {
    const storagePath = typeof row.payload_blob_storage_path === "string"
      ? row.payload_blob_storage_path
      : "";
    if (!storagePath) return undefined;
    return {
      storage: "file",
      eventId: row.id,
      totalChars: row.payload_json_chars,
      byteLength: row.payload_blob_byte_length,
      sha256: row.payload_blob_sha256,
    };
  }

  function parseEventPayload(payloadJson: unknown, payloadJsonChars?: unknown, maxChars = MAX_EVENT_PAYLOAD_JSON_CHARS): {
    payload: unknown;
    payloadTruncated: boolean;
  } {
    const originalLength =
      typeof payloadJsonChars === "number" && Number.isFinite(payloadJsonChars)
        ? payloadJsonChars
        : typeof payloadJson === "string"
          ? payloadJson.length
          : null;
    if (originalLength !== null && originalLength > maxChars) {
      return {
        payload: {
          truncated: true,
          omittedChars: originalLength - maxChars,
        },
        payloadTruncated: true,
      };
    }
    if (typeof payloadJson !== "string") {
      return { payload: {}, payloadTruncated: false };
    }
    return { payload: parseJson(payloadJson, {}), payloadTruncated: false };
  }

  function parseStringArraySafe(input: string | null | undefined): string[] {
    if (!input) return [];
    try {
      const parsed = JSON.parse(input) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed.filter((item): item is string => typeof item === "string");
    } catch {
      return [];
    }
  }

  function resolveWorkspacePath(workspacePath: string) {
    if (!workspacePath) return workspacePath;
    return workspacePath.startsWith("/")
      ? workspacePath
      : resolve(PROJECT_ROOT, workspacePath);
  }

  function eventRowToApi(row: any) {
    const { payload, payloadTruncated } = parseEventPayload(
      row.payload_json,
      row.payload_json_chars,
      row.payload_max_chars,
    );
    const omitted = payloadTruncated || Boolean(row.payload_truncated);
    const payloadRef = omitted ? eventPayloadBlobRef(row) : undefined;
    return {
      id: row.id,
      type: row.type,
      payload,
      source: row.source,
      channelId: row.channel_id ?? undefined,
      parentEventId: row.parent_event_id ?? undefined,
      deliverAt: row.deliver_at ?? undefined,
      status: row.status,
      failCount: row.fail_count ?? 0,
      lastError: row.last_error ?? undefined,
      idempotencyKey: row.idempotency_key ?? undefined,
      createdAt: row.created_at,
      ...(omitted ? { payloadTruncated: true } : {}),
      ...(payloadRef ? { payloadRef } : {}),
    };
  }

  function publishEvent(row: any) {
    const event = eventRowToApi(row);
    const topics = new Set<string>(["org:events"]);
    if (event.channelId) {
      topics.add(`channel:${event.channelId}`);
    }
    if (typeof event.source === "string" && event.source.startsWith("agent:")) {
      topics.add(event.source);
    }
    for (const topic of topics) {
      bus.publish(topic, {
        type: "event",
        topic,
        data: event,
      });
    }
  }

  async function pushFederatedEvent(row: any) {
    const channelId = typeof row.channel_id === "string" ? row.channel_id : "";
    if (!channelId) return;
    let subscribers: any[];
    try {
      subscribers = orm
        .select()
        .from(schema.federationChannelSubscribers)
        .where(eq(schema.federationChannelSubscribers.local_channel_id, channelId))
        .all() as any[];
    } catch (error) {
      if (String(error).includes("no such table: federation_channel_subscribers")) return;
      throw error;
    }
    if (subscribers.length === 0) return;
    const event = eventRowToApi(row);
    for (const subscriber of subscribers) {
      const instance = orm
        .select()
        .from(schema.federationInstances)
        .where(eq(schema.federationInstances.id, subscriber.instance_id))
        .get() as any;
      const now = Date.now();
      if (!instance?.outbound_token || !instance?.base_url) {
        orm
          .update(schema.federationChannelSubscribers)
          .set({
            last_push_at: now,
            last_error: "Missing outbound federation token or base URL",
            updated_at: now,
          })
          .where(eq(schema.federationChannelSubscribers.id, subscriber.id))
          .run();
        continue;
      }
      try {
        const baseUrl = String(instance.base_url).replace(/\/+$/, "");
        const response = await federationFetch(
          `${baseUrl}/api/federation/projections/${encodeURIComponent(
            subscriber.remote_channel_id,
          )}/events`,
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${String(instance.outbound_token).trim()}`,
              "content-type": "application/json",
            },
            body: JSON.stringify(event),
          },
        );
        if (!response.ok) {
          throw new Error(`Federation request failed: ${response.status}`);
        }
        orm
          .update(schema.federationChannelSubscribers)
          .set({
            last_push_at: now,
            last_ack_at: Date.now(),
            last_error: null,
            updated_at: Date.now(),
          })
          .where(eq(schema.federationChannelSubscribers.id, subscriber.id))
          .run();
      } catch (error) {
        orm
          .update(schema.federationChannelSubscribers)
          .set({
            last_push_at: now,
            last_error: error instanceof Error ? error.message : String(error),
            updated_at: Date.now(),
          })
          .where(eq(schema.federationChannelSubscribers.id, subscriber.id))
          .run();
      }
    }
  }

  function publishProcessOutput(processId: string, payload: any) {
    bus.publish(`process:${processId}`, {
      type: "process_output",
      topic: `process:${processId}`,
      data: payload,
    });
  }

  const runnerSocketHub = createRunnerSocketHub({
    orm,
    upgradeWebSocket,
    authorizeReplyDraft: createReplyDraftAuthorizer({
      orm,
      canPostToChannel: (user, channelId) =>
        access.canPostToChannel((user ?? undefined) as RequestUser | undefined, channelId),
    }),
    // Drafts bypass insertEvent: no row, receipts, wake-ups or federation.
    publishReplyDraft: (draft) => {
      const topic = `channel:${draft.channelId}`;
      bus.publish(topic, { type: "reply_draft", topic, data: draft });
    },
    resolveRequestUser: (c: any) => {
      const runnerHeader = c.req.header("x-orgops-runner-token");
      const runnerUser = resolveRunnerUserFromToken(runnerHeader);
      if (runnerUser) return runnerUser;
      const cookie = c.req.header("cookie") ?? "";
      const token = cookie
        .split(";")
        .map((part: string) => part.trim())
        .find((part: string) => part.startsWith("orgops_session="))
        ?.slice("orgops_session=".length);
      return token ? sessions.get(token) : null;
    },
  });

  const eventObservers = new Set<(input: any, row: any) => void>();
  function registerEventObserver(observer: (input: any, row: any) => void) {
    eventObservers.add(observer);
  }

  function insertEvent(input: any, writeRelatedRows?: () => void) {
    const resolveRecipientAgents = (): string[] => {
      const recipients = new Set<string>();

      const channelId =
        typeof input.channelId === "string" ? input.channelId : "";
      const targetAgentName =
        input.type === "agent.scheduled.trigger" &&
        input.payload &&
        typeof input.payload === "object" &&
        typeof input.payload.targetAgentName === "string"
          ? input.payload.targetAgentName.trim()
          : "";
      if (channelId) {
        const channelAgentSubscribers = orm
          .select({ subscriberId: schema.channelSubscriptions.subscriber_id })
          .from(schema.channelSubscriptions)
          .where(
            and(
              eq(schema.channelSubscriptions.channel_id, channelId),
              eq(schema.channelSubscriptions.subscriber_type, "AGENT"),
            ),
          )
          .all();
        for (const subscriber of channelAgentSubscribers) {
          if (!targetAgentName || subscriber.subscriberId === targetAgentName) {
            recipients.add(subscriber.subscriberId);
          }
        }
      }
      return [...recipients];
    };

    const now = Date.now();
    const createdAt = Math.max(now, lastEventCreatedAt + 1);
    lastEventCreatedAt = createdAt;
    const id = input.id ?? randomUUID();
    const rawPayloadJson = JSON.stringify(input.payload ?? {});
    const payloadBytes = Buffer.from(rawPayloadJson, "utf8");
    const shouldSpillPayload = rawPayloadJson.length > MAX_EVENT_PAYLOAD_JSON_CHARS;
    const payloadSha256 = createHash("sha256").update(payloadBytes).digest("hex");
    const blobFileName = `${createHash("sha256").update(id).digest("hex")}.json`;
    const blobStoragePath = join("event-payloads", blobFileName);
    const blobAbsolutePath = join(DATA_DIR, blobStoragePath);
    const blobTempPath = `${blobAbsolutePath}.${process.pid}.${Date.now()}.tmp`;
    if (shouldSpillPayload) {
      writeFileSync(blobTempPath, payloadBytes);
      renameSync(blobTempPath, blobAbsolutePath);
    }
    const payloadJson = shouldSpillPayload
      ? JSON.stringify({
          truncated: true,
          omittedChars: rawPayloadJson.length - MAX_EVENT_PAYLOAD_JSON_CHARS,
          payloadRef: {
            storage: "file",
            eventId: id,
            totalChars: rawPayloadJson.length,
            byteLength: payloadBytes.length,
            sha256: payloadSha256,
          },
        })
      : rawPayloadJson;
    const row = {
      id,
      type: input.type,
      payload_json: payloadJson,
      source: input.source,
      channel_id: input.channelId ?? null,
      parent_event_id: input.parentEventId ?? null,
      deliver_at: input.deliverAt ?? null,
      status: input.status ?? "PENDING",
      fail_count: 0,
      last_error: null,
      idempotency_key: input.idempotencyKey ?? null,
      created_at: createdAt,
      payload_json_chars: rawPayloadJson.length,
      payload_blob_storage_path: shouldSpillPayload ? blobStoragePath : null,
      payload_blob_byte_length: shouldSpillPayload ? payloadBytes.length : null,
      payload_blob_sha256: shouldSpillPayload ? payloadSha256 : null,
    };
    const recipientAgents = resolveRecipientAgents();
    if (recipientAgents.length > 0 && input.status === undefined) {
      row.status = "PENDING";
    }
    // Global wrapper lifecycle/setup records have no consumer to acknowledge them.
    if (input.status === undefined && [
          "wrapper.lifecycle.started", "wrapper.setup.started", "wrapper.setup.completed",
          "wrapper.setup.skipped", "wrapper.setup.failed",
        ].includes(input.type) &&
        input.source === "system:runner:wrapper" && row.channel_id === null &&
        row.deliver_at === null && recipientAgents.length === 0) {
      row.status = "DELIVERED";
    }
    try {
      const writeRows = db.transaction(() => {
        // Commit related changes with the event before notifying any listeners.
        writeRelatedRows?.();
        orm
          .insert(schema.events)
          .values({
            id: row.id,
            type: row.type,
            payload_json: row.payload_json,
            source: row.source,
            channel_id: row.channel_id,
            parent_event_id: row.parent_event_id,
            deliver_at: row.deliver_at,
            status: row.status,
            fail_count: row.fail_count,
            last_error: row.last_error,
            idempotency_key: row.idempotency_key,
            created_at: row.created_at,
          })
          .run();
        if (shouldSpillPayload) {
          orm
            .insert(schema.eventPayloadBlobs)
            .values({
              event_id: row.id,
              storage_path: blobStoragePath,
              char_length: rawPayloadJson.length,
              byte_length: payloadBytes.length,
              sha256: payloadSha256,
              created_at: row.created_at,
            })
            .run();
        }
        if (recipientAgents.length > 0) {
          orm
            .insert(schema.eventReceipts)
            .values(
              recipientAgents.map((agentName) => ({
                event_id: row.id,
                agent_name: agentName,
                status: row.status === "DELIVERED" ? "DELIVERED" : "PENDING",
                delivered_at: row.status === "DELIVERED" ? row.created_at : null,
                acked_at: row.status === "DELIVERED" ? row.created_at : null,
              })),
            )
            .onConflictDoNothing()
            .run();
        }
      });
      writeRows();
    } catch (error) {
      if (shouldSpillPayload) rmSync(blobAbsolutePath, { force: true });
      throw error;
    }
    publishEvent(row);
    runnerSocketHub.notifyEvent(row, recipientAgents);
    void pushFederatedEvent(row);
    for (const observer of eventObservers) {
      try {
        observer(input, row);
      } catch (error) {
        console.warn("event observer failed", error);
      }
    }
    return row;
  }

  const access = createAccessControl({ orm });

  registerGoogleAuthRoutes(app as any, {
    db,
    sessions,
    hashPassword,
    requireAuth,
  });

  registerAuthRoutes(app as any, {
    isGoogleHuman: (id) =>
      Boolean(
        db.prepare("SELECT 1 FROM human_identities WHERE human_id=?").get(id),
      ),
    orm,
    humanSchema: schema.humans,
    RUNNER_TOKEN,
    sessions,
    AuthLoginSchema,
    jsonResponse,
    requireAuth,
    hashPassword:hashPasswordAsync,
    verifyPassword:verifyPasswordAsync,
  });

  registerHumansRoutes(app as any, {
    revokeSessions: (humanId) => sessions.revokeHuman(humanId),
    orm,
    jsonResponse,
    humanSchema: schema.humans,
    hashPassword,
    access,
    requireAuth,
  });

  registerAgentInviteRoutes(app as any, {
    orm,
    jsonResponse,
    access,
    inviteBaseUrlFallback: RUNNER_API_URL,
  });

  registerModelsRoutes(app as any, { orm, jsonResponse, parseJson });

  const agentTransfer = createAgentTransfer({
    orm,
    skillRoots: SKILL_ROOTS,
    resolveWorkspacePath,
    parseStringArraySafe,
  });

  async function transferToPeer(instanceId: string, bundle: AgentTransferBundle) {
    const instance = orm
      .select()
      .from(schema.federationInstances)
      .where(eq(schema.federationInstances.id, instanceId))
      .get() as { base_url?: string | null; outbound_token?: string | null; name?: string } | undefined;
    if (!instance) throw new Error("Federation peer not found");
    const token = String(instance.outbound_token ?? "").trim();
    const baseUrl = String(instance.base_url ?? "").replace(/\/+$/, "");
    if (!token || !baseUrl) {
      throw new Error(`Federation peer "${instance.name ?? instanceId}" is missing a base URL or outbound token.`);
    }
    const response = await federationFetch(`${baseUrl}/api/federation/agents/transfer`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({...bundle,secrets:[]}),
    });
    const text = await response.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { error: text };
    }
    if (!response.ok) {
      throw new Error(`Federation request failed: ${response.status}`);
    }
    return parsed;
  }

  registerWorkspacePublicationRoutes(app as any, {
    orm,
    DATA_DIR,
    jsonResponse,
    requireAuth,
    requireRunnerAuth,
    resolveWorkspacePath,
    access,
    hashPassword,
    verifyPassword:verifyPasswordAsync,
    insertEvent,
  });

  registerAgentsRoutes(app as any, {
    orm,
    bus,
    PROJECT_ROOT,
    jsonResponse,
    parseStringArraySafe,
    resolveWorkspacePath,
    insertEvent,
    access,
    requireAuth,
    agentTransfer,
    transferToPeer,
  });

  registerCollabRoutes(app as any, { orm, jsonResponse, access, requireAuth, insertEvent, eventRowToApi });

  registerEventsRoutes(app as any, {
    orm,
    jsonResponse,
    eventRowToApi,
    insertEvent,
    publishEventRow: publishEvent,
    EventSchema,
    SKILL_ROOTS,
    listSkills,
    loadSkillEventShapes: async (skills) => {
      const loaded = await loadSkillEventShapes(skills);
      return {
        ...loaded,
        shapes: loaded.shapes as EventShapeDefinition[],
      };
    },
    getCoreEventShapes,
    validateEventAgainstShapes,
    serializeEventShapes,
    access,
    verifyPassword:verifyPasswordAsync,
    dataDir: DATA_DIR,
  });
  registerSchedulesRoutes(app as any, { orm, jsonResponse, access });
  const recurringScheduler = createRecurringScheduler({ orm, insertEvent });
  recurringScheduler.start();

  registerMemoryRoutes(app as any, { orm, jsonResponse, access });
  registerContextRoutes(app as any, {
    orm,
    jsonResponse,
    eventRowToApi,
    insertEvent,
    access,
  });
  registerTurnRoutes(app as any, {
    orm,
    jsonResponse,
    eventRowToApi,
    insertEvent,
    access,
  });

  registerRuntimeRoutes(app as any, {
    orm,
    FILES_DIR,
    jsonResponse,
    publishProcessOutput,
    insertEvent,
    access,
  });

  registerSkillsRoutes(app as any, { SKILL_ROOTS, jsonResponse, listSkills, requireAuth });
  registerMarketplaceRoutes(app as any, {
    orm,
    jsonResponse,
    access,
    baseUrlFallback: `http://127.0.0.1:${process.env.PORT ?? "8787"}`,
    workspaceRoot: resolve(
      process.env.ORGOPS_WORKSPACE_ROOT || join(PROJECT_ROOT, ".orgops-data/workspaces"),
    ),
    publishDashboardRefresh: (reason, details) => {
      bus.publish("org:events", {
        type: "dashboard_refresh",
        topic: "org:events",
        data: {
          reason,
          ...(details ?? {}),
          ts: Date.now(),
        },
      });
    },
    resolveStripeEnv: () => {
      const env: Record<string, string | undefined> = {};
      const masterKeyRaw = (process.env.ORGOPS_MASTER_KEY ?? "").trim();
      if (!masterKeyRaw) return env;
      try {
        const masterKey = parseMasterKey(masterKeyRaw);
        const rows = orm
          .select({ name: schema.secrets.name, ciphertext: schema.secrets.ciphertext_b64 })
          .from(schema.secrets)
          .where(
            and(
              inArray(schema.secrets.scope_type, ["public", "app", "PUBLIC"]),
              inArray(schema.secrets.name, [
                "STRIPE_SECRET_KEY",
                "STRIPE_WEBHOOK_SECRET",
                "STRIPE_API_BASE_URL",
              ]),
            ),
          )
          .all() as Array<{ name: string; ciphertext: string }>;
        for (const row of rows) {
          env[row.name] = decryptSecret(masterKey, row.ciphertext);
        }
      } catch {
        // Ignore decryption failure when master key is unavailable.
      }
      return env;
    },
    listSkills: () => {
      const merged = SKILL_ROOTS.flatMap((root) => listSkills(root));
      return merged
        .filter((skill, idx, arr) => arr.findIndex((c) => c.name === skill.name) === idx)
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          path: skill.path,
        }));
    },
  });
  registerMeetingRoutes(app as any, {
    jsonResponse,
    insertEvent,
    access,
    baseUrlFallback: `http://127.0.0.1:${process.env.PORT ?? "8787"}`,
    resolveProviderEnv: () => {
      const env: Record<string, string | undefined> = {};
      const masterKeyRaw = (process.env.ORGOPS_MASTER_KEY ?? "").trim();
      if (!masterKeyRaw) return env;
      try {
        const masterKey = parseMasterKey(masterKeyRaw);
        const wantedKeys = [
          "ORGOPS_MEETING_PROVIDER",
          "ATTENDEE_API_URL",
          "ATTENDEE_API_KEY",
          "RECALL_API_KEY",
          "RECALL_REGION",
          "RECALL_API_URL",
          "MEETING_BRIDGE_URL",
          "MEETING_BRIDGE_TOKEN",
        ];
        const rows = orm
          .select({ name: schema.secrets.name, ciphertext: schema.secrets.ciphertext_b64 })
          .from(schema.secrets)
          .where(
            and(
              inArray(schema.secrets.scope_type, ["public", "app", "PUBLIC"]),
              inArray(schema.secrets.name, wantedKeys),
            ),
          )
          .all() as Array<{ name: string; ciphertext: string }>;
        for (const row of rows) {
          env[row.name] = decryptSecret(masterKey, row.ciphertext);
        }
      } catch {
        // Ignore secret decryption issues if master key is invalid/missing.
      }
      return env;
    },
  });

  registerSecretsRoutes(app as any, {
    orm,
    jsonResponse,
    requireAuth,
    requireRunnerAuth,
    insertEvent,
    access,
  });

  const activeChannelByConnection = new Map<string, { username: string; channelId: string }>();
  const activeChannelPresence = {
    setActiveChannel(connectionId: string, username: string, activeChannelId: string | null) {
      if (!activeChannelId) {
        activeChannelByConnection.delete(connectionId);
        return;
      }
      activeChannelByConnection.set(connectionId, {
        username: username.trim().toLowerCase(),
        channelId: activeChannelId,
      });
    },
    clearConnection(connectionId: string) {
      activeChannelByConnection.delete(connectionId);
    },
    isHumanViewingChannel(username: string, channelId: string): boolean {
      const normalized = username.trim().toLowerCase();
      if (!normalized || !channelId) return false;
      for (const entry of activeChannelByConnection.values()) {
        if (entry.username === normalized && entry.channelId === channelId) return true;
      }
      return false;
    },
  };

  registerWsRoutes(app as any, {
    canViewProcess: (user,id) => {
      const row=orm.select().from(schema.processes).where(eq(schema.processes.id,id)).get();
      return Boolean(row&&access.canViewAgent(user,row.agent_name)&&(!row.channel_id||access.canViewChannel(user,row.channel_id)));
    },
    onPresenceChange: (connectionId, username, activeChannelId) =>
      activeChannelPresence.setActiveChannel(connectionId, username, activeChannelId),
    onPresenceClear: (connectionId) => activeChannelPresence.clearConnection(connectionId),
    bus,
    upgradeWebSocket,
    resolveRequestUser: (c: any) => {
      const runnerHeader = c.req.header("x-orgops-runner-token");
      const runnerUser = resolveRunnerUserFromToken(runnerHeader);
      if (runnerUser) return runnerUser;
      const cookie = c.req.header("cookie") ?? "";
      const match = cookie.match(/orgops_session=([^;]+)/);
      if (!match) return null;
      return sessions.get(match[1]);
    },
    access,
  });

  runnerSocketHub.registerRoutes(app as any);

  registerRunnersRoutes(app as any, {
    access,
    orm,
    bus,
    jsonResponse,
    requireAuth,
    requireRunnerAuth,
    runnerToken: RUNNER_TOKEN,
    runnerApiUrl: RUNNER_API_URL,
  });

  registerFederationRoutes(app as any, {
    access,
    workspaceRoot:resolve(process.env.ORGOPS_WORKSPACE_ROOT||join(PROJECT_ROOT,'.orgops-data/workspaces')),
    orm,
    jsonResponse,
    requireAuth,
    insertEvent,
    eventRowToApi,
    agentTransfer,
  });

  registerIntegrationKeysRoutes(app as any, { orm, jsonResponse, access });
  registerEmbedRoutes(app as any, { orm, jsonResponse, insertEvent });
  const voiceTranscriber = createVoiceTranscriber({
    orm,
    insertEvent,
    transcribe: config.voiceTranscribe,
    env: config.voiceTranscriberEnv,
  });
  bus.subscribe("org:events", (message: any) => {
    if (message?.data) voiceTranscriber.handleEvent(message.data);
  });
  const realtimeVoice = createRealtimeVoice({
    orm,
    insertEvent,
    access,
    fetch: config.realtimeFetch,
  });
  const voiceBroker = createVoiceBroker({ orm, access });
  registerVoiceRoutes(app as any, {
    jsonResponse,
    requireAuth,
    requireRunnerAuth,
    voiceTranscriber,
    realtimeVoice,
    voiceBroker,
  });
  registerBillingRoutes(app as any, {
    orm,
    jsonResponse,
    access,
    requireAuth,
    requireRunnerAuth,
    billingPriceFetch: config.billingPriceFetch,
  });
  registerNotificationRoutes(app as any, {
    orm,
    bus,
    access,
    jsonResponse,
    requireAuth,
    registerEventObserver,
    isHumanViewingChannel: (username, channelId) =>
      activeChannelPresence.isHumanViewingChannel(username, channelId),
  });
  registerSidebarRoutes(app as any, {
    orm,
    access,
    jsonResponse,
    requireAuth,
  });
  registerErrorEscalationRoutes(app as any, {
    orm,
    access,
    jsonResponse,
    requireAuth,
    insertEvent,
    registerEventObserver,
  });
  registerBrandingRoutes(app as any, {
    orm,
    access,
    jsonResponse,
    requireAuth,
  });

  const retentionConfig = readEventRetentionConfig();
  const runsBackgroundJobs = process.env.NODE_ENV !== "test" && !process.env.VITEST;
  const eventRetention = runsBackgroundJobs
    ? startEventRetention(db, retentionConfig, { dataDir: DATA_DIR })
    : null;
  const dbOptimizer = runsBackgroundJobs ? startDbOptimizer(db) : null;

  app.post("/api/admin/retention/run", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!user || (user.username === "runner" && user.runnerScope?.mode === "SCOPED")) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { retentionDays?: unknown };
    const overrideDays =
      typeof body.retentionDays === "number" && body.retentionDays > 0
        ? body.retentionDays
        : retentionConfig.retentionDays || 30;
    const result = await pruneExpiredTelemetry(db, {
      ...retentionConfig,
      retentionDays: overrideDays,
      dataDir: DATA_DIR,
    });
    return jsonResponse(c, result);
  });

  app.get("/api/admin/retention/archives", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!user || (user.username === "runner" && user.runnerScope?.mode === "SCOPED")) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const archiveDir = resolveRetentionArchiveDir({
      archiveDir: retentionConfig.archiveDir,
      dataDir: DATA_DIR,
    });
    return jsonResponse(c, {
      archiveDir,
      retentionDays: retentionConfig.retentionDays,
      archives: listRetentionArchives(archiveDir),
    });
  });

  app.get("/api/admin/retention/archives/:filename", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!user || (user.username === "runner" && user.runnerScope?.mode === "SCOPED")) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const filename = c.req.param("filename");
    const archiveDir = resolveRetentionArchiveDir({
      archiveDir: retentionConfig.archiveDir,
      dataDir: DATA_DIR,
    });
    const filePath = resolveRetentionArchiveFile(archiveDir, filename);
    if (!filePath) return jsonResponse(c, { error: "Archive not found" }, 404);
    const bytes = readFileSync(filePath);
    if (c.req.query("format") === "jsonl") {
      const text = gunzipSync(bytes).toString("utf8");
      return new Response(text, {
        status: 200,
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "cache-control": "private, no-store",
        },
      });
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "application/gzip",
        "content-disposition": `attachment; filename="${filename}"`,
        "cache-control": "private, no-store",
      },
    });
  });

  return { app, db, bus, injectWebSocket, voiceTranscriber, recurringScheduler, eventRetention, dbOptimizer, activeChannelPresence };
}

const SYSTEM_AGENT_NAME = "system";

const DEFAULT_MODEL_NAME_BY_PROVIDER = {
  openai: "gpt-5.2",
  anthropic: "claude-3-5-sonnet-latest",
  openrouter: "openai/gpt-4o-mini",
  mistral: "mistral-small-latest",
  liquid: "lfm3",
  google: "gemini-4-neon",
  bedrock: "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
} as const;

const PROVIDER_API_KEY_ENV = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  mistral: "MISTRAL_API_KEY",
  liquid: "LIQUID_API_KEY",
  google: "GOOGLE_API_KEY",
  bedrock: "AWS_BEARER_TOKEN_BEDROCK",
} as const;

type SystemAgentProvider = keyof typeof DEFAULT_MODEL_NAME_BY_PROVIDER;

function normalizeSystemAgentProvider(raw: string): SystemAgentProvider | null {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "openai") return "openai";
  if (normalized === "anthropic" || normalized === "claude") return "anthropic";
  if (normalized === "openrouter" || normalized === "or") return "openrouter";
  if (normalized === "mistral" || normalized === "mistralai") return "mistral";
  if (normalized === "liquid" || normalized === "liquidai") return "liquid";
  if (normalized === "google" || normalized === "gemini") return "google";
  if (
    normalized === "bedrock" ||
    normalized === "aws-bedrock" ||
    normalized === "amazon-bedrock"
  ) {
    return "bedrock";
  }
  return null;
}

function readSeedProviderApiKey(secretName: string) {
  const primary = (process.env[secretName] ?? "").trim();
  if (primary) return primary;
  if (secretName === "GOOGLE_API_KEY") return (process.env.GEMINI_API_KEY ?? "").trim();
  if (secretName === "AWS_BEARER_TOKEN_BEDROCK") {
    return (process.env.AWS_ACCESS_KEY_ID ?? "").trim();
  }
  return "";
}

function resolveSystemAgentModel(raw: string) {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const colon = trimmed.indexOf(":");
  const provider = normalizeSystemAgentProvider(
    colon === -1 ? trimmed : trimmed.slice(0, colon),
  );
  if (!provider) return null;
  const explicitModel = colon === -1 ? "" : trimmed.slice(colon + 1).trim();
  const modelName = explicitModel || DEFAULT_MODEL_NAME_BY_PROVIDER[provider];
  if (!modelName) return null;
  return {
    provider,
    modelName,
    modelId: `${provider}:${modelName}`,
    secretName: PROVIDER_API_KEY_ENV[provider],
  };
}

function seedDefaultSystemAgent(
  orm: OrgOpsDrizzleDb,
  dataDir: string,
  configuredModel: string | undefined,
) {
  const configured = (
    configuredModel ??
    process.env.ORGOPS_SYSTEM_AGENT_MODEL ??
    ""
  ).trim();
  if (!configured) return;

  const existingAgent = orm
    .select({ id: schema.agents.id })
    .from(schema.agents)
    .limit(1)
    .get();
  if (existingAgent) return;

  const resolved = resolveSystemAgentModel(configured);
  if (!resolved) {
    console.warn(
      `ORGOPS_SYSTEM_AGENT_MODEL "${configured}" is not a supported provider or provider:model value. Skipping default system agent.`,
    );
    return;
  }

  const apiKey = readSeedProviderApiKey(resolved.secretName);
  if (!apiKey) {
    console.warn(
      `ORGOPS_SYSTEM_AGENT_MODEL is set but ${resolved.secretName} is empty. Skipping default system agent.`,
    );
    return;
  }

  let masterKey: Buffer;
  try {
    masterKey = parseMasterKey(process.env.ORGOPS_MASTER_KEY ?? "");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Skipping default system agent: ${message}`);
    return;
  }

  const now = Date.now();
  orm.transaction((tx) => {
    const existingSecret = tx
      .select({ id: schema.secrets.id })
      .from(schema.secrets)
      .where(
        and(
          eq(schema.secrets.name, resolved.secretName),
          eq(schema.secrets.scope_type, "public"),
          isNull(schema.secrets.scope_id),
        ),
      )
      .get();
    if (!existingSecret) {
      tx.insert(schema.secrets)
        .values({
          id: randomUUID(),
          name: resolved.secretName,
          scope_type: "public",
          scope_id: null,
          ciphertext_b64: encryptSecret(masterKey, apiKey),
          created_at: now,
        })
        .run();
    }

    const existingModel = tx
      .select({ id: schema.models.id })
      .from(schema.models)
      .where(eq(schema.models.id, resolved.modelId))
      .get();
    if (!existingModel) {
      tx.insert(schema.models)
        .values({
          id: resolved.modelId,
          provider: resolved.provider,
          model_name: resolved.modelName,
          enabled: 1,
          defaults_json: JSON.stringify({
            capabilities: resolveModelCapabilities(resolved.provider, resolved.modelName, {}),
          }),
          created_at: now,
        })
        .run();
    }

    tx.insert(schema.agents)
      .values({
        id: randomUUID(),
        name: SYSTEM_AGENT_NAME,
        agent_role: "SYSTEM",
        description: "Default system agent",
        model_id: resolved.modelId,
        soul_contents:
          "You are system, the default OrgOps agent created when this instance first started.",
        workspace_path: join(dataDir, "workspaces", "system"),
        created_at: now,
        updated_at: now,
      })
      .run();
  });
}
