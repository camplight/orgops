import { z } from "zod";
import { dirname } from "node:path";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { getReservedEventTypeError } from "../event-type-guard";
import { compactListedEvent } from "../prompt-event-compact";
import { resolveAgentPath } from "./path-access";
import type { ExecuteContext, ToolDef } from "./types";

const EVENT_SEARCH_DEFAULT_LIMIT = 50;
const EVENT_SEARCH_BOOKKEEPING_PREFIXES = [
  "tool.",
  "telemetry.",
  "audit.",
  "process.",
  "wrapper.",
  "agent.turn.",
  "agent.control.",
  "voice.",
];

const scheduleOptionsSchema = z.object({
  deliverAt: z.number().int().optional(),
  deliverAtIso: z.string().min(1).optional(),
  delayMs: z.number().int().nonnegative().optional(),
  delaySeconds: z.number().int().nonnegative().optional(),
});

/** Some models send a nested object argument as its JSON text; accept that for a payload object. */
function parseStringifiedObject(value: unknown): unknown {
  if (typeof value !== "string" || !value.trim().startsWith("{")) return value;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

// Keys that decide where and when a message goes come before `payload`, so models that
// follow the schema's order write them first (live reply drafts rely on that order).
const emitSchema = z.object({
  type: z.string().min(1),
  channelId: z.string().min(1).optional(),
  parentEventId: z.string().min(1).optional(),
  idempotencyKey: z.string().min(1).optional(),
  stageUntilTurnSettled: z.boolean().optional(),
  awaitDeliveryMs: z.number().int().min(1).max(120_000).optional(),
}).merge(scheduleOptionsSchema).extend({
  payload: z.preprocess(parseStringifiedObject, z.unknown()).optional(),
});

const channelMessagesSchema = z.object({
  channelId: z.string().min(1),
  limit: z.number().int().min(1).max(500).optional(),
  after: z.number().int().min(0).optional(),
  before: z.number().int().min(0).optional(),
  order: z.enum(["asc", "desc"]).optional(),
});

const searchSchema = z.object({
  channelId: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  typePrefix: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  sourcePrefix: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  after: z.number().int().min(0).optional(),
  before: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  order: z.enum(["asc", "desc"]).optional(),
  scheduled: z.boolean().optional(),
  all: z.boolean().optional(),
});

const payloadReadSchema = z.object({
  eventId: z.string().min(1),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(262_144).optional(),
  saveToWorkspacePath: z.string().min(1).optional(),
  maxBytes: z.number().int().min(1).max(50 * 1024 * 1024).optional(),
});

const scheduledListSchema = z.object({
  channelId: z.string().min(1).optional(),
  type: z.string().min(1).optional(),
  source: z.string().min(1).optional(),
  status: z.string().min(1).optional(),
  includeConsumed: z.boolean().optional(),
  after: z.number().int().min(0).optional(),
  before: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  order: z.enum(["asc", "desc"]).optional(),
});

const scheduledUpdateSchema = z
  .object({
    eventId: z.string().min(1),
    payload: z.unknown().optional(),
    text: z.string().min(1).optional(),
  })
  .merge(scheduleOptionsSchema)
  .superRefine((value, ctx) => {
    if (
      value.deliverAt === undefined &&
      value.deliverAtIso === undefined &&
      value.delayMs === undefined &&
      value.delaySeconds === undefined &&
      value.payload === undefined &&
      value.text === undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide at least one update field: deliverAt, deliverAtIso, delayMs, delaySeconds, payload, or text.",
      });
    }
  });

const scheduledDeleteSchema = z.object({
  eventId: z.string().min(1),
});

const channelCreateSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
});

const channelUpdateSchema = z.object({
  channelId: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().nullable().optional(),
});

const channelDeleteSchema = z.object({
  channelId: z.string().min(1),
});

const channelParticipantsSchema = z.object({
  channelId: z.string().min(1),
});

const channelParticipantMutationSchema = z
  .object({
    channelId: z.string().min(1),
    // Backward-compatible alias for AGENT participants.
    agentName: z.string().min(1).optional(),
    subscriberType: z.string().min(1).optional(),
    subscriberId: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    const hasLegacyAgent = value.agentName !== undefined;
    const hasExplicitParticipant =
      value.subscriberType !== undefined || value.subscriberId !== undefined;

    if (!hasLegacyAgent && !hasExplicitParticipant) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide either agentName, or both subscriberType and subscriberId.",
      });
      return;
    }

    if (hasLegacyAgent && hasExplicitParticipant) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Use either agentName or subscriberType/subscriberId, not both.",
      });
      return;
    }

    if (hasLegacyAgent) return;

    if (!value.subscriberType || !value.subscriberId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "subscriberType and subscriberId are required when agentName is omitted.",
      });
      return;
    }

    const normalizedType = value.subscriberType.trim().toUpperCase();
    if (normalizedType !== "AGENT" && normalizedType !== "HUMAN") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "subscriberType must be AGENT or HUMAN.",
      });
    }
  });

const channelJoinSchema = z.object({
  channelId: z.string().min(1).optional(),
  agentName: z.string().min(1).optional(),
});

const channelLeaveSchema = z.object({
  channelId: z.string().min(1).optional(),
  agentName: z.string().min(1).optional(),
});

const channelsListSchema = z.object({
  kind: z.string().min(1).optional(),
  nameContains: z.string().min(1).optional(),
  participantType: z.string().min(1).optional(),
  participantId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(500).optional(),
});

const eventTypesSchema = z.object({
  source: z.string().min(1).optional(),
  typePrefix: z.string().min(1).optional(),
  includeSchema: z.boolean().optional(),
  includeExamples: z.boolean().optional(),
});

const scheduledCreateSchema = z
  .object({
    text: z.string().min(1),
    targetAgentName: z.string().min(1),
    channelId: z.string().min(1).optional(),
  })
  .merge(scheduleOptionsSchema)
  .superRefine((value, ctx) => {
    const keys = [
      value.deliverAt !== undefined ? "deliverAt" : null,
      value.deliverAtIso !== undefined ? "deliverAtIso" : null,
      value.delayMs !== undefined ? "delayMs" : null,
      value.delaySeconds !== undefined ? "delaySeconds" : null,
    ].filter(Boolean);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide one scheduling field: deliverAt, deliverAtIso, delayMs, or delaySeconds.",
      });
      return;
    }
    if (keys.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide only one scheduling field: deliverAt, deliverAtIso, delayMs, or delaySeconds.",
      });
    }
  });

const scheduleSelfSchema = z
  .object({
    text: z.string().min(1),
    channelId: z.string().min(1).optional(),
  })
  .merge(scheduleOptionsSchema)
  .superRefine((value, ctx) => {
    const keys = [
      value.deliverAt !== undefined ? "deliverAt" : null,
      value.deliverAtIso !== undefined ? "deliverAtIso" : null,
      value.delayMs !== undefined ? "delayMs" : null,
      value.delaySeconds !== undefined ? "delaySeconds" : null,
    ].filter(Boolean);
    if (keys.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide one scheduling field: deliverAt, deliverAtIso, delayMs, or delaySeconds.",
      });
      return;
    }
    if (keys.length > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          "Provide only one scheduling field: deliverAt, deliverAtIso, delayMs, or delaySeconds.",
      });
    }
  });

const recurringCreateSchema = z.object({
  name: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  targetAgentName: z.string().min(1).optional(),
  cronExpression: z.string().min(1),
  timezone: z.string().min(1).default("UTC"),
  text: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["ACTIVE", "PAUSED"]).optional(),
  misfirePolicy: z.enum(["FIRE_ONCE", "SKIP", "CATCH_UP"]).optional(),
});

const recurringListSchema = z.object({
  channelId: z.string().min(1).optional(),
});

const recurringUpdateSchema = z.object({
  scheduleId: z.string().min(1),
  name: z.string().min(1).nullable().optional(),
  channelId: z.string().min(1).optional(),
  targetAgentName: z.string().min(1).optional(),
  cronExpression: z.string().min(1).optional(),
  timezone: z.string().min(1).optional(),
  text: z.string().min(1).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  status: z.enum(["ACTIVE", "PAUSED"]).optional(),
  misfirePolicy: z.enum(["FIRE_ONCE", "SKIP", "CATCH_UP"]).optional(),
  version: z.number().int().positive().optional(),
});

const recurringDeleteSchema = z.object({
  scheduleId: z.string().min(1),
});

const notificationsListSchema = z.object({
  status: z.enum(["unread", "read", "all"]).default("unread"),
  channelId: z.string().min(1).optional(),
  limit: z.number().int().min(1).max(200).optional(),
});

const notificationsReadSchema = z.object({
  notificationId: z.string().min(1).optional(),
  channelId: z.string().min(1).optional(),
  all: z.boolean().optional(),
});

export const eventsToolDefs: ToolDef[] = [
  [
    "events_emit",
    "Emit a custom event by type to a channel (or current channel). Optional scheduling via deliverAt, deliverAtIso, delayMs, or delaySeconds. Optional awaitDeliveryMs to wait until status leaves PENDING. Set stageUntilTurnSettled=true to stage unscheduled message.created until the turn outcome is known, so retries can discard interim drafts.",
    emitSchema,
  ],
  [
    "events_channel_messages",
    "Get message.created events from a channel. Use before (createdAt ms) with order=desc to page back through history older than what is in your prompt.",
    channelMessagesSchema,
  ],
  [
    "events_search",
    "Search events across visible channels with optional filters (type/source/status/after/before/order). Defaults to 50 events, excludes bookkeeping types (tool/telemetry/audit/process/wrapper/turn), and returns compacted payloads. Pass type or typePrefix to include a bookkeeping family. `all` no longer uncaps the result set; page with after/before/limit instead.",
    searchSchema,
  ],
  [
    "events_payload_read",
    "Read a large event payload deliberately. Returns a bounded chunk by default. Provide saveToWorkspacePath to page the payload into an agent workspace file for inspection with fs/shell tools.",
    payloadReadSchema,
  ],
  [
    "events_scheduled_list",
    "List scheduled events. By default returns future pending items; set includeConsumed=true to include already-consumed history. Supports filters and pagination via status/after/before/order/limit.",
    scheduledListSchema,
  ],
  [
    "events_scheduled_update",
    "Update a scheduled event (reschedule and/or update payload text). Requires eventId and at least one update field.",
    scheduledUpdateSchema,
  ],
  [
    "events_notifications_list",
    "List notifications in this agent's inbox (mentions, replies, targeted events, direct messages). Useful to catch up on missed activity across channels.",
    notificationsListSchema,
  ],
  [
    "events_notifications_read",
    "Mark one notification (notificationId) or all notifications (all=true, optional channelId) as read in this agent's inbox.",
    notificationsReadSchema,
  ],
  [
    "events_scheduled_delete",
    "Delete a future scheduled event by id.",
    scheduledDeleteSchema,
  ],
  [
    "events_channel_create",
    "Create a non-integration channel (GROUP kind only).",
    channelCreateSchema,
  ],
  [
    "events_channel_update",
    "Update channel name/description. Integration channels are not manageable by agents.",
    channelUpdateSchema,
  ],
  [
    "events_channel_delete",
    "Delete a non-integration channel.",
    channelDeleteSchema,
  ],
  [
    "events_channel_participants",
    "List participants in a non-integration channel.",
    channelParticipantsSchema,
  ],
  [
    "events_channel_participant_add",
    "Add a participant (AGENT or HUMAN) to a non-integration channel. Legacy agentName remains supported for AGENT participants.",
    channelParticipantMutationSchema,
  ],
  [
    "events_channel_participant_remove",
    "Remove a participant (AGENT or HUMAN) from a non-integration channel. Legacy agentName remains supported for AGENT participants.",
    channelParticipantMutationSchema,
  ],
  [
    "events_channel_join",
    "Join an agent to a channel. Defaults to current channel and current agent when omitted. Membership updates are picked up on the next runner poll cycle.",
    channelJoinSchema,
  ],
  [
    "events_channel_leave",
    "Remove an agent from a channel. Defaults to current channel and current agent when omitted. Membership updates are picked up on the next runner poll cycle.",
    channelLeaveSchema,
  ],
  [
    "events_channels_list",
    "List channels and participants, with optional filters by kind/name/participant.",
    channelsListSchema,
  ],
  [
    "events_event_types",
    "List known event types from core and loaded skills. Compact by default (type/description/source). Set includeSchema/includeExamples when you need full payload shape details.",
    eventTypesSchema,
  ],
  [
    "events_scheduled_create",
    "Schedule an agent trigger event for a target agent using exactly one of deliverAt, deliverAtIso, delayMs, or delaySeconds. targetAgentName must be an AGENT participant in the destination channel.",
    scheduledCreateSchema,
  ],
  [
    "events_schedule_self",
    "Schedule an internal delayed trigger for this agent (not a user-visible message) using exactly one of deliverAt, deliverAtIso, delayMs, or delaySeconds. This agent must be an AGENT participant in the destination channel.",
    scheduleSelfSchema,
  ],
  [
    "events_recurring_create",
    "Create a durable cron schedule owned by the API. Defaults to the current channel and current agent; timezone must be an IANA timezone.",
    recurringCreateSchema,
  ],
  [
    "events_recurring_list",
    "List durable recurring schedules visible to this agent, optionally filtered by channel.",
    recurringListSchema,
  ],
  [
    "events_recurring_update",
    "Update, pause, or resume a durable recurring schedule.",
    recurringUpdateSchema,
  ],
  [
    "events_recurring_delete",
    "Delete a durable recurring schedule.",
    recurringDeleteSchema,
  ],
];

function formatZodIssues(error: z.ZodError) {
  return error.issues
    .slice(0, 6)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function parseToolArgs<T>(
  tool: string,
  schema: z.ZodType<T>,
  args: Record<string, unknown>,
): { ok: true; data: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments for ${tool}: ${formatZodIssues(parsed.error)}`,
    };
  }
  return { ok: true, data: parsed.data };
}

function resolveDeliverAt(input: {
  deliverAt?: number;
  deliverAtIso?: string;
  delayMs?: number;
  delaySeconds?: number;
}): number | undefined {
  const providedKeys = [
    input.deliverAt !== undefined ? "deliverAt" : null,
    input.deliverAtIso !== undefined ? "deliverAtIso" : null,
    input.delayMs !== undefined ? "delayMs" : null,
    input.delaySeconds !== undefined ? "delaySeconds" : null,
  ].filter(Boolean);

  if (providedKeys.length === 0) return undefined;
  if (providedKeys.length > 1) {
    throw new Error(
      "Provide only one scheduling field: deliverAt, deliverAtIso, delayMs, or delaySeconds.",
    );
  }

  if (input.deliverAt !== undefined) return input.deliverAt;
  if (input.deliverAtIso !== undefined) {
    const parsed = Date.parse(input.deliverAtIso);
    if (!Number.isFinite(parsed)) {
      throw new Error(
        `Invalid deliverAtIso value: ${input.deliverAtIso}. Use ISO-8601 format.`,
      );
    }
    return Math.floor(parsed);
  }
  if (input.delayMs !== undefined) return Date.now() + input.delayMs;
  if (input.delaySeconds !== undefined) return Date.now() + input.delaySeconds * 1000;
  return undefined;
}

function hasAbsoluteScheduleInput(input: {
  deliverAt?: number;
  deliverAtIso?: string;
  delayMs?: number;
  delaySeconds?: number;
}): boolean {
  return input.deliverAt !== undefined || input.deliverAtIso !== undefined;
}

function validateDeliverAtNotStale(input: {
  deliverAt?: number;
  deliverAtIso?: string;
  delayMs?: number;
  delaySeconds?: number;
}, deliverAt?: number): { ok: true } | { ok: false; error: string } {
  if (deliverAt === undefined) return { ok: true };
  // Allow a small clock-skew/granularity window for "now-ish" schedules.
  const MAX_STALE_MS = 1000;
  if (hasAbsoluteScheduleInput(input) && deliverAt < Date.now() - MAX_STALE_MS) {
    return {
      ok: false,
      error:
        "deliverAt must be in the future (or very near now). Use a future timestamp or delayMs/delaySeconds.",
    };
  }
  return { ok: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateEventOrThrow(
  ctx: ExecuteContext,
  eventDraft: {
    type: string;
    payload: unknown;
    source: string;
    channelId?: string;
    parentEventId?: string;
    deliverAt?: number;
    idempotencyKey?: string;
  },
) {
  const validation = ctx.validateEvent?.(eventDraft);
  if (!validation || validation.ok) return;
  const details = validation.issues
    .slice(0, 8)
    .map((issue) => `- [${issue.source}] ${issue.message}`)
    .join("\n");
  throw new Error(
    [
      `Event validation failed for type "${eventDraft.type}".`,
      "Adjust the payload/schema and retry.",
      details,
    ].join("\n"),
  );
}

async function listChannels(
  ctx: ExecuteContext,
): Promise<
  Array<{
    id: string;
    name?: string;
    kind?: string;
    description?: string | null;
    participants?: Array<{ subscriberType?: string; subscriberId?: string }>;
  }>
> {
  const response = await ctx.apiFetch("/api/channels");
  return (await response.json()) as Array<{
    id: string;
    name?: string;
    kind?: string;
    description?: string | null;
    participants?: Array<{ subscriberType?: string; subscriberId?: string }>;
  }>;
}

async function getChannelById(
  ctx: ExecuteContext,
  channelId: string,
): Promise<
  | {
      id: string;
      name?: string;
      kind?: string;
      description?: string | null;
      participants?: Array<{ subscriberType?: string; subscriberId?: string }>;
    }
  | null
> {
  const channels = await listChannels(ctx);
  return channels.find((channel) => channel.id === channelId) ?? null;
}

async function ensureManageableChannel(
  ctx: ExecuteContext,
  channelId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const channel = await getChannelById(ctx, channelId);
  if (!channel) {
    return { ok: false, error: `Unknown channelId: ${channelId}` };
  }
  if (channel.kind === "INTEGRATION_BRIDGE") {
    return {
      ok: false,
      error:
        "Integration bridge channels are managed by integrations and cannot be modified by agent tools.",
    };
  }
  return { ok: true };
}

function isAgentParticipant(
  channel:
    | {
        id: string;
        name?: string;
        kind?: string;
        participants?: Array<{ subscriberType?: string; subscriberId?: string }>;
      }
    | null,
  agentName: string,
): boolean {
  if (!channel) return false;
  return (channel.participants ?? []).some(
    (participant) =>
      String(participant.subscriberType ?? "").toUpperCase() === "AGENT" &&
      participant.subscriberId === agentName,
  );
}

async function ensureAgentParticipantInChannel(
  ctx: ExecuteContext,
  channelId: string,
  agentName: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const channel = await getChannelById(ctx, channelId);
  if (!channel) {
    return { ok: false, error: `Unknown channelId: ${channelId}` };
  }
  if (!isAgentParticipant(channel, agentName)) {
    return {
      ok: false,
      error: `Cannot schedule for agent "${agentName}" in channel "${channelId}" because that agent is not an AGENT participant in the channel.`,
    };
  }
  return { ok: true };
}

async function ensurePostingAgentParticipantInChannel(
  ctx: ExecuteContext,
  channelId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const membership = await ensureAgentParticipantInChannel(
    ctx,
    channelId,
    ctx.agent.name,
  );
  if (membership.ok) return membership;
  return {
    ok: false,
    error: `Event validation failed: agent "${ctx.agent.name}" is not an AGENT participant in channel "${channelId}".`,
  };
}

async function waitForEventDeliveryState(
  ctx: ExecuteContext,
  eventId: string,
  timeoutMs: number,
): Promise<{ status: "delivered" | "pending_timeout"; event: Record<string, unknown> }> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  while (true) {
    const response = await ctx.apiFetch(`/api/events/${encodeURIComponent(eventId)}`);
    const event = (await response.json()) as Record<string, unknown>;
    const currentStatus = String(event.status ?? "PENDING");
    if (currentStatus !== "PENDING") {
      return { status: "delivered", event };
    }
    if (Date.now() >= deadline) {
      return { status: "pending_timeout", event };
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

function requestsBookkeepingEvents(parsed: { type?: string; typePrefix?: string }) {
  const requested = [parsed.type, parsed.typePrefix]
    .map((value) => value?.trim())
    .filter((value): value is string => Boolean(value));
  if (requested.length === 0) return false;
  return requested.some((value) =>
    EVENT_SEARCH_BOOKKEEPING_PREFIXES.some((prefix) => {
      const family = prefix.slice(0, -1);
      return value === prefix || value === family || value.startsWith(prefix);
    }),
  );
}

type PayloadChunkResponse = {
  eventId: string;
  storage: string;
  totalChars: number;
  byteLength?: number;
  offset: number;
  limit: number;
  chunk: string;
  nextOffset: number;
  done: boolean;
  sha256?: string;
};

async function readPayloadChunk(
  ctx: ExecuteContext,
  input: { eventId: string; offset: number; limit: number },
): Promise<PayloadChunkResponse> {
  const query = new URLSearchParams();
  query.set("offset", String(input.offset));
  query.set("limit", String(input.limit));
  const response = await ctx.apiFetch(
    `/api/events/${encodeURIComponent(input.eventId)}/payload?${query.toString()}`,
  );
  if (!response.ok) {
    return {
      eventId: input.eventId,
      storage: "error",
      totalChars: 0,
      offset: input.offset,
      limit: input.limit,
      chunk: await response.text(),
      nextOffset: input.offset,
      done: true,
    };
  }
  return (await response.json()) as PayloadChunkResponse;
}

export async function execute(
  ctx: ExecuteContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const agentHeaders = {
    "content-type": "application/json",
    "x-orgops-agent-name": ctx.agent.name,
  };

  if (tool === "events_recurring_create") {
    const parsedResult = parseToolArgs(tool, recurringCreateSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const channelId = parsed.channelId ?? ctx.channelId;
    if (!channelId) return { error: "No current channelId. Provide channelId explicitly." };
    const response = await ctx.apiFetch("/api/schedules", {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify({
        ...parsed,
        channelId,
        targetAgentName: parsed.targetAgentName ?? ctx.agent.name,
      }),
    });
    return { schedule: await response.json() };
  }

  if (tool === "events_recurring_list") {
    const parsedResult = parseToolArgs(tool, recurringListSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const query = new URLSearchParams();
    if (parsedResult.data.channelId) query.set("channelId", parsedResult.data.channelId);
    const response = await ctx.apiFetch(
      `/api/schedules${query.size > 0 ? `?${query.toString()}` : ""}`,
      { headers: { "x-orgops-agent-name": ctx.agent.name } },
    );
    return { schedules: await response.json() };
  }

  if (tool === "events_recurring_update") {
    const parsedResult = parseToolArgs(tool, recurringUpdateSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const { scheduleId, ...patch } = parsedResult.data;
    const response = await ctx.apiFetch(
      `/api/schedules/${encodeURIComponent(scheduleId)}`,
      {
        method: "PATCH",
        headers: agentHeaders,
        body: JSON.stringify(patch),
      },
    );
    return { schedule: await response.json() };
  }

  if (tool === "events_recurring_delete") {
    const parsedResult = parseToolArgs(tool, recurringDeleteSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const response = await ctx.apiFetch(
      `/api/schedules/${encodeURIComponent(parsedResult.data.scheduleId)}`,
      {
        method: "DELETE",
        headers: { "x-orgops-agent-name": ctx.agent.name },
      },
    );
    return await response.json();
  }

  if (tool === "events_channel_messages") {
    const parsedResult = parseToolArgs(tool, channelMessagesSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const query = new URLSearchParams();
    query.set("channelId", parsed.channelId);
    query.set("type", "message.created");
    query.set("limit", String(parsed.limit ?? 100));
    if (parsed.after !== undefined) query.set("after", String(parsed.after));
    if (parsed.before !== undefined) query.set("before", String(parsed.before));
    if (parsed.order) query.set("order", parsed.order);
    const response = await ctx.apiFetch(`/api/events?${query.toString()}`);
    const events = (await response.json()) as unknown[];
    return { channelId: parsed.channelId, events };
  }

  if (tool === "events_search") {
    const parsedResult = parseToolArgs(tool, searchSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const knownEventTypes = ctx.listEventTypes?.() ?? [];
    if (parsed.type && !knownEventTypes.some((eventType) => eventType.type === parsed.type)) {
      return {
        error: `Unknown event type: ${parsed.type}. Use events_event_types to inspect available types.`,
      };
    }
    const typePrefix = parsed.typePrefix;
    if (
      typePrefix &&
      !knownEventTypes.some((eventType) => eventType.type.startsWith(typePrefix))
    ) {
      return {
        error: `Unknown event typePrefix: ${typePrefix}. Use events_event_types to inspect valid prefixes.`,
      };
    }
    const query = new URLSearchParams();
    if (parsed.channelId) query.set("channelId", parsed.channelId);
    if (parsed.type) query.set("type", parsed.type);
    if (parsed.typePrefix) query.set("typePrefix", parsed.typePrefix);
    if (parsed.source) query.set("source", parsed.source);
    if (parsed.sourcePrefix) query.set("sourcePrefix", parsed.sourcePrefix);
    if (parsed.status) query.set("status", parsed.status);
    if (parsed.after !== undefined) query.set("after", String(parsed.after));
    if (parsed.before !== undefined) query.set("before", String(parsed.before));
    query.set("limit", String(parsed.limit ?? EVENT_SEARCH_DEFAULT_LIMIT));
    if (parsed.order) query.set("order", parsed.order);
    if (parsed.scheduled !== undefined) query.set("scheduled", parsed.scheduled ? "1" : "0");
    if (!requestsBookkeepingEvents(parsed)) {
      for (const prefix of EVENT_SEARCH_BOOKKEEPING_PREFIXES) {
        query.append("excludeTypePrefix", prefix);
      }
    }
    const response = await ctx.apiFetch(`/api/events?${query.toString()}`);
    const events = (await response.json()) as unknown[];
    const compacted = Array.isArray(events) ? events.map(compactListedEvent) : [];
    return { filters: parsed, events: compacted };
  }

  if (tool === "events_payload_read") {
    const parsedResult = parseToolArgs(tool, payloadReadSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const chunkSize = parsed.limit ?? 65_536;
    const startOffset = parsed.offset ?? 0;
    if (!parsed.saveToWorkspacePath) {
      return readPayloadChunk(ctx, {
        eventId: parsed.eventId,
        offset: startOffset,
        limit: chunkSize,
      });
    }

    const outputPath = resolveAgentPath(
      ctx.agent,
      parsed.saveToWorkspacePath,
      ctx.extraAllowedRoots ?? [],
    );
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, "");

    const maxBytes = parsed.maxBytes ?? 20 * 1024 * 1024;
    let offset = startOffset;
    let writtenBytes = 0;
    let lastChunk: PayloadChunkResponse | null = null;
    while (writtenBytes < maxBytes) {
      const chunk = await readPayloadChunk(ctx, {
        eventId: parsed.eventId,
        offset,
        limit: Math.min(chunkSize, maxBytes - writtenBytes),
      });
      if (chunk.storage === "error") return { error: chunk.chunk };
      lastChunk = chunk;
      if (chunk.chunk.length > 0) {
        const buffer = Buffer.from(chunk.chunk, "utf8");
        await appendFile(outputPath, buffer);
        writtenBytes += buffer.length;
      }
      offset = chunk.nextOffset;
      if (chunk.done || chunk.nextOffset <= chunk.offset || chunk.chunk.length === 0) break;
    }

    return {
      ok: true,
      eventId: parsed.eventId,
      path: outputPath,
      storage: lastChunk?.storage,
      totalChars: lastChunk?.totalChars ?? 0,
      byteLength: lastChunk?.byteLength,
      startOffset,
      nextOffset: offset,
      writtenBytes,
      complete: Boolean(lastChunk?.done),
      sha256: lastChunk?.sha256,
    };
  }

  if (tool === "events_scheduled_list") {
    const parsedResult = parseToolArgs(tool, scheduledListSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const query = new URLSearchParams();
    query.set("scheduled", "1");
    if (parsed.channelId) query.set("channelId", parsed.channelId);
    if (parsed.type) query.set("type", parsed.type);
    if (parsed.source) query.set("source", parsed.source);
    if (parsed.status) query.set("status", parsed.status);
    if (parsed.after !== undefined) query.set("after", String(parsed.after));
    if (parsed.before !== undefined) query.set("before", String(parsed.before));
    if (parsed.includeConsumed !== undefined) {
      query.set("includeConsumed", parsed.includeConsumed ? "1" : "0");
    }
    if (parsed.limit !== undefined) query.set("limit", String(parsed.limit));
    if (parsed.order) query.set("order", parsed.order);
    const response = await ctx.apiFetch(`/api/events?${query.toString()}`);
    const events = (await response.json()) as unknown[];
    return { filters: parsed, events };
  }

  if (tool === "events_scheduled_update") {
    const parsedResult = parseToolArgs(tool, scheduledUpdateSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    let deliverAt: number | undefined;
    try {
      deliverAt = resolveDeliverAt(parsed);
    } catch (error) {
      return { error: String(error) };
    }
    const staleCheck = validateDeliverAtNotStale(parsed, deliverAt);
    if (!staleCheck.ok) return { error: staleCheck.error };
    let payload: unknown = parsed.payload;
    let existingEventForValidation: Record<string, unknown> | null = null;
    if (parsed.text !== undefined) {
      if (payload !== undefined) {
        if (!isRecord(payload)) {
          return { error: "payload must be an object when text is provided." };
        }
        payload = { ...payload, text: parsed.text };
      } else {
        const existingResponse = await ctx.apiFetch(
          `/api/events/${encodeURIComponent(parsed.eventId)}`,
        );
        existingEventForValidation = (await existingResponse.json()) as Record<
          string,
          unknown
        >;
        const existingPayload = isRecord(existingEventForValidation.payload)
          ? existingEventForValidation.payload
          : {};
        payload = { ...existingPayload, text: parsed.text };
      }
    }

    if (payload !== undefined) {
      if (!existingEventForValidation) {
        const existingResponse = await ctx.apiFetch(
          `/api/events/${encodeURIComponent(parsed.eventId)}`,
        );
        existingEventForValidation = (await existingResponse.json()) as Record<
          string,
          unknown
        >;
      }
      const existingType = existingEventForValidation.type;
      if (typeof existingType !== "string" || existingType.trim().length === 0) {
        return {
          error: `Unable to validate event ${parsed.eventId}: missing event type on existing record.`,
        };
      }
      const existingSource = existingEventForValidation.source;
      const existingChannelId = existingEventForValidation.channelId;
      const existingParentEventId = existingEventForValidation.parentEventId;
      const existingIdempotencyKey = existingEventForValidation.idempotencyKey;
      try {
        validateEventOrThrow(ctx, {
          type: existingType.trim(),
          payload,
          source:
            typeof existingSource === "string" && existingSource.trim().length > 0
              ? existingSource.trim()
              : `agent:${ctx.agent.name}`,
          ...(typeof existingChannelId === "string" && existingChannelId.trim().length > 0
            ? { channelId: existingChannelId.trim() }
            : {}),
          ...(typeof existingParentEventId === "string" &&
          existingParentEventId.trim().length > 0
            ? { parentEventId: existingParentEventId.trim() }
            : {}),
          ...(deliverAt !== undefined ? { deliverAt } : {}),
          ...(typeof existingIdempotencyKey === "string" &&
          existingIdempotencyKey.trim().length > 0
            ? { idempotencyKey: existingIdempotencyKey.trim() }
            : {}),
        });
      } catch (error) {
        return { error: String(error) };
      }
    }

    const body: Record<string, unknown> = {};
    if (deliverAt !== undefined) body.deliverAt = deliverAt;
    if (payload !== undefined) body.payload = payload;
    const response = await ctx.apiFetch(
      `/api/events/${encodeURIComponent(parsed.eventId)}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const event = await response.json();
    return { eventId: parsed.eventId, event };
  }

  if (tool === "events_scheduled_delete") {
    const parsedResult = parseToolArgs(tool, scheduledDeleteSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const response = await ctx.apiFetch(
      `/api/events/${encodeURIComponent(parsed.eventId)}`,
      {
        method: "DELETE",
      },
    );
    const result = await response.json();
    return { eventId: parsed.eventId, ...result };
  }

  if (tool === "events_channel_create") {
    const parsedResult = parseToolArgs(tool, channelCreateSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const response = await ctx.apiFetch("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: parsed.name.trim(),
        description: parsed.description ?? "",
        kind: "GROUP",
      }),
    });
    const created = (await response.json()) as { id?: string };
    return { channelId: created.id, created };
  }

  if (tool === "events_channel_update") {
    const parsedResult = parseToolArgs(tool, channelUpdateSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    if (parsed.name === undefined && parsed.description === undefined) {
      return {
        error:
          "No update fields provided. Include at least one of: name, description.",
      };
    }
    const manageable = await ensureManageableChannel(ctx, parsed.channelId);
    if (!manageable.ok) return { error: manageable.error };
    await ctx.apiFetch(`/api/channels/${encodeURIComponent(parsed.channelId)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...(parsed.name !== undefined ? { name: parsed.name.trim() } : {}),
        ...(parsed.description !== undefined
          ? { description: parsed.description }
          : {}),
      }),
    });
    return { ok: true, channelId: parsed.channelId };
  }

  if (tool === "events_channel_delete") {
    const parsedResult = parseToolArgs(tool, channelDeleteSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const manageable = await ensureManageableChannel(ctx, parsed.channelId);
    if (!manageable.ok) return { error: manageable.error };
    const response = await ctx.apiFetch(
      `/api/channels/${encodeURIComponent(parsed.channelId)}/delete`,
      {
        method: "POST",
      },
    );
    const result = (await response.json()) as { ok?: boolean; deleted?: boolean };
    return { channelId: parsed.channelId, ...result };
  }

  if (tool === "events_channel_participants") {
    const parsedResult = parseToolArgs(tool, channelParticipantsSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const manageable = await ensureManageableChannel(ctx, parsed.channelId);
    if (!manageable.ok) return { error: manageable.error };
    const response = await ctx.apiFetch(
      `/api/channels/${encodeURIComponent(parsed.channelId)}/participants`,
    );
    const participants = (await response.json()) as unknown[];
    return { channelId: parsed.channelId, participants };
  }

  if (tool === "events_channel_participant_add") {
    const parsedResult = parseToolArgs(tool, channelParticipantMutationSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const manageable = await ensureManageableChannel(ctx, parsed.channelId);
    if (!manageable.ok) return { error: manageable.error };
    const participant =
      parsed.agentName !== undefined
        ? { subscriberType: "AGENT" as const, subscriberId: parsed.agentName.trim() }
        : {
            subscriberType: parsed.subscriberType!.trim().toUpperCase() as
              | "AGENT"
              | "HUMAN",
            subscriberId: parsed.subscriberId!.trim(),
          };
    await ctx.apiFetch(`/api/channels/${encodeURIComponent(parsed.channelId)}/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscriberType: participant.subscriberType,
        subscriberId: participant.subscriberId,
      }),
    });
    return {
      ok: true,
      channelId: parsed.channelId,
      subscriberType: participant.subscriberType,
      subscriberId: participant.subscriberId,
      ...(participant.subscriberType === "AGENT"
        ? { agentName: participant.subscriberId }
        : {}),
    };
  }

  if (tool === "events_channel_participant_remove") {
    const parsedResult = parseToolArgs(tool, channelParticipantMutationSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const manageable = await ensureManageableChannel(ctx, parsed.channelId);
    if (!manageable.ok) return { error: manageable.error };
    const participant =
      parsed.agentName !== undefined
        ? { subscriberType: "AGENT" as const, subscriberId: parsed.agentName.trim() }
        : {
            subscriberType: parsed.subscriberType!.trim().toUpperCase() as
              | "AGENT"
              | "HUMAN",
            subscriberId: parsed.subscriberId!.trim(),
          };
    await ctx.apiFetch(`/api/channels/${encodeURIComponent(parsed.channelId)}/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscriberType: participant.subscriberType,
        subscriberId: participant.subscriberId,
      }),
    });
    return {
      ok: true,
      channelId: parsed.channelId,
      subscriberType: participant.subscriberType,
      subscriberId: participant.subscriberId,
      ...(participant.subscriberType === "AGENT"
        ? { agentName: participant.subscriberId }
        : {}),
    };
  }

  if (tool === "events_channel_join") {
    const parsedResult = parseToolArgs(tool, channelJoinSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const targetChannelId = parsed.channelId?.trim() || ctx.channelId;
    if (!targetChannelId) {
      return {
        error:
          "No target channel. Provide channelId or call this tool from a channel-scoped turn.",
      };
    }
    const targetAgentName = parsed.agentName?.trim() || ctx.agent.name;
    const manageable = await ensureManageableChannel(ctx, targetChannelId);
    if (!manageable.ok) return { error: manageable.error };
    await ctx.apiFetch(`/api/channels/${encodeURIComponent(targetChannelId)}/subscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscriberType: "AGENT",
        subscriberId: targetAgentName,
      }),
    });
    return { ok: true, channelId: targetChannelId, agentName: targetAgentName };
  }

  if (tool === "events_channel_leave") {
    const parsedResult = parseToolArgs(tool, channelLeaveSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const targetChannelId = parsed.channelId?.trim() || ctx.channelId;
    if (!targetChannelId) {
      return {
        error:
          "No target channel. Provide channelId or call this tool from a channel-scoped turn.",
      };
    }
    const targetAgentName = parsed.agentName?.trim() || ctx.agent.name;
    const manageable = await ensureManageableChannel(ctx, targetChannelId);
    if (!manageable.ok) return { error: manageable.error };
    await ctx.apiFetch(`/api/channels/${encodeURIComponent(targetChannelId)}/unsubscribe`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscriberType: "AGENT",
        subscriberId: targetAgentName,
      }),
    });
    return { ok: true, channelId: targetChannelId, agentName: targetAgentName };
  }

  if (tool === "events_channels_list") {
    const parsedResult = parseToolArgs(tool, channelsListSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const channels = await listChannels(ctx);
    const participantType = parsed.participantType?.toUpperCase();
    const filtered = channels.filter((channel) => {
      if (parsed.kind && channel.kind !== parsed.kind) return false;
      if (parsed.nameContains && !String(channel.name ?? "").includes(parsed.nameContains)) {
        return false;
      }
      if (!participantType && !parsed.participantId) return true;
      const participants = channel.participants ?? [];
      return participants.some((participant) => {
        const typeMatches =
          !participantType ||
          String(participant.subscriberType ?? "").toUpperCase() === participantType;
        const idMatches =
          !parsed.participantId || participant.subscriberId === parsed.participantId;
        return typeMatches && idMatches;
      });
    });
    const limited = parsed.limit ? filtered.slice(0, parsed.limit) : filtered;
    return { channels: limited, totalMatched: filtered.length };
  }

  if (tool === "events_event_types") {
    const parsedResult = parseToolArgs(tool, eventTypesSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const source = parsed.source?.trim();
    const typePrefix = parsed.typePrefix?.trim();
    const knownEventTypes = ctx.listEventTypes?.({
      ...(source ? { source } : {}),
      ...(typePrefix ? { typePrefix } : {}),
    });
    if (!knownEventTypes) {
      return {
        eventTypes: [],
        totalMatched: 0,
        note: "Event type registry unavailable in this runtime context.",
      };
    }
    const eventTypes = knownEventTypes.map((eventType) => ({
      type: eventType.type,
      description: eventType.description,
      source: eventType.source,
      ...(parsed.includeSchema
        ? {
            schemaKind: eventType.schemaKind,
            schema: eventType.schema,
          }
        : {}),
      ...(parsed.includeExamples ? { payloadExample: eventType.payloadExample } : {}),
    }));
    return {
      eventTypes,
      totalMatched: eventTypes.length,
      filters: parsed,
    };
  }

  if (tool === "events_emit") {
    const parsedResult = parseToolArgs(tool, emitSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    let deliverAt: number | undefined;
    try {
      deliverAt = resolveDeliverAt(parsed);
    } catch (error) {
      return { error: String(error) };
    }
    const staleCheck = validateDeliverAtNotStale(parsed, deliverAt);
    if (!staleCheck.ok) return { error: staleCheck.error };
    const defaultChannelId = ctx.channelId;
    const targetChannelId = parsed.channelId?.trim() || defaultChannelId;
    if (!targetChannelId) {
      return {
        error:
          "No target destination. Provide channelId or call from an event with channel context.",
      };
    }
    const postingMembership = await ensurePostingAgentParticipantInChannel(
      ctx,
      targetChannelId,
    );
    if (!postingMembership.ok) {
      return { error: postingMembership.error };
    }
    const eventDraft = {
      type: parsed.type.trim(),
      payload: parsed.payload ?? {},
      source: `agent:${ctx.agent.name}`,
      ...(targetChannelId ? { channelId: targetChannelId } : {}),
      ...(parsed.parentEventId ? { parentEventId: parsed.parentEventId } : {}),
      ...(parsed.idempotencyKey ? { idempotencyKey: parsed.idempotencyKey } : {}),
      ...(deliverAt !== undefined ? { deliverAt } : {}),
    };
    const reservedTypeError = getReservedEventTypeError(eventDraft.type);
    if (reservedTypeError) {
      return { error: reservedTypeError };
    }
    try {
      validateEventOrThrow(ctx, eventDraft);
    } catch (error) {
      return { error: String(error) };
    }
    if (
      eventDraft.type === "message.created" &&
      deliverAt === undefined &&
      parsed.stageUntilTurnSettled === true &&
      ctx.deferMessage
    ) {
      ctx.deferMessage(eventDraft);
      return {
        event: eventDraft,
        channelId: targetChannelId,
        delivery: { status: "staged_until_turn_settled" },
        note: "Message staged for this attempt; retries discard it. No event is persisted yet, so awaitDeliveryMs cannot resolve until the turn settles.",
      };
    }
    const draftId =
      eventDraft.type === "message.created" && deliverAt === undefined
        ? ctx.claimReplyDraft?.(eventDraft)
        : undefined;
    const response = await ctx.apiFetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(draftId ? { ...eventDraft, id: draftId } : eventDraft),
    });
    const event = (await response.json()) as Record<string, unknown>;
    let delivery:
      | { status: "not_waited" }
      | { status: "delivered"; eventStatus: string }
      | { status: "pending_timeout"; eventStatus: string; timeoutMs: number } = {
      status: "not_waited",
    };
    if (parsed.awaitDeliveryMs) {
      const eventId = String(event.id ?? "");
      if (eventId) {
        const waited = await waitForEventDeliveryState(ctx, eventId, parsed.awaitDeliveryMs);
        const waitedStatus = String(waited.event.status ?? "PENDING");
        if (waited.status === "delivered") {
          delivery = { status: "delivered", eventStatus: waitedStatus };
        } else {
          delivery = {
            status: "pending_timeout",
            eventStatus: waitedStatus,
            timeoutMs: parsed.awaitDeliveryMs,
          };
        }
      }
    }
    return {
      event,
      channelId: targetChannelId,
      delivery,
    };
  }

  if (tool === "events_scheduled_create") {
    const parsedResult = parseToolArgs(tool, scheduledCreateSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    let deliverAt: number | undefined;
    try {
      deliverAt = resolveDeliverAt(parsed);
    } catch (error) {
      return { error: String(error) };
    }
    const staleCheck = validateDeliverAtNotStale(parsed, deliverAt);
    if (!staleCheck.ok) return { error: staleCheck.error };
    const channelId = parsed.channelId ?? ctx.channelId;
    if (!channelId) {
      return { error: "No current channelId. Provide channelId explicitly." };
    }
    const targetAgentName = parsed.targetAgentName.trim();
    const targetMembership = await ensureAgentParticipantInChannel(
      ctx,
      channelId,
      targetAgentName,
    );
    if (!targetMembership.ok) {
      return { error: targetMembership.error };
    }
    const eventDraft = {
      type: "agent.scheduled.trigger",
      source: "system:scheduler",
      channelId,
      payload: {
        text: parsed.text,
        targetAgentName,
      },
      ...(deliverAt !== undefined ? { deliverAt } : {}),
    };
    try {
      validateEventOrThrow(ctx, eventDraft);
    } catch (error) {
      return { error: String(error) };
    }
    const response = await ctx.apiFetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(eventDraft),
    });
    const event = await response.json();
    return { channelId, event };
  }

  if (tool === "events_schedule_self") {
    const parsedResult = parseToolArgs(tool, scheduleSelfSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    let deliverAt: number | undefined;
    try {
      deliverAt = resolveDeliverAt(parsed);
    } catch (error) {
      return { error: String(error) };
    }
    const staleCheck = validateDeliverAtNotStale(parsed, deliverAt);
    if (!staleCheck.ok) return { error: staleCheck.error };
    const channelId = parsed.channelId ?? ctx.channelId;
    if (!channelId) {
      return { error: "No current channelId. Provide channelId explicitly." };
    }
    const selfMembership = await ensureAgentParticipantInChannel(
      ctx,
      channelId,
      ctx.agent.name,
    );
    if (!selfMembership.ok) {
      return { error: selfMembership.error };
    }
    const eventDraft = {
      type: "agent.scheduled.trigger",
      source: "system:scheduler",
      channelId,
      payload: {
        text: parsed.text,
        targetAgentName: ctx.agent.name,
      },
      ...(deliverAt !== undefined ? { deliverAt } : {}),
    };
    try {
      validateEventOrThrow(ctx, eventDraft);
    } catch (error) {
      return { error: String(error) };
    }
    const response = await ctx.apiFetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(eventDraft),
    });
    const event = await response.json();
    return { channelId, event };
  }

  if (tool === "events_notifications_list") {
    const parsedResult = parseToolArgs(tool, notificationsListSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const params = new URLSearchParams({
      status: parsed.status,
      agentName: ctx.agent.name,
    });
    if (parsed.channelId) params.set("channelId", parsed.channelId);
    if (parsed.limit) params.set("limit", String(parsed.limit));
    const response = await ctx.apiFetch(`/api/notifications?${params.toString()}`);
    if (!response.ok) {
      return { error: `Failed to list notifications (${response.status})` };
    }
    return response.json();
  }

  if (tool === "events_notifications_read") {
    const parsedResult = parseToolArgs(tool, notificationsReadSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    if (parsed.notificationId) {
      const response = await ctx.apiFetch(
        `/api/notifications/${encodeURIComponent(parsed.notificationId)}/read?agentName=${encodeURIComponent(ctx.agent.name)}`,
        { method: "POST" },
      );
      if (!response.ok) {
        return { error: `Failed to mark notification read (${response.status})` };
      }
      return response.json();
    }
    const response = await ctx.apiFetch("/api/notifications/read-all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentName: ctx.agent.name,
        ...(parsed.channelId ? { channelId: parsed.channelId } : {}),
      }),
    });
    if (!response.ok) {
      return { error: `Failed to mark notifications read (${response.status})` };
    }
    return response.json();
  }

  return { error: `Unknown events tool: ${tool}` };
}
