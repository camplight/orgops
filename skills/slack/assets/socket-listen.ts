import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  emitOrgOpsEvent,
  ensureOrgOpsChannelSubscription,
  getAgent,
  getEnvForAgent,
  parseArgs,
  printUsage,
  slackApi,
  wantsHelp,
} from "./_shared";

// Minimal Slack Socket Mode client (no external deps)
// References:
// - https://api.slack.com/apis/connections/socket
// - apps.connections.open
// - assistant.threads.setStatus

type OpenResp = { url: string };
type AuthTestResp = { user_id?: string; bot_id?: string };

type SocketEnvelope = {
  envelope_id: string;
  type: string;
  payload?: any;
  accepts_response_payload?: boolean;
};

export type SlackIdentity = {
  userId: string;
  botId?: string;
};

export type OrgOpsEvent = {
  id: string;
  type: string;
  source?: string;
  channelId?: string;
  parentEventId?: string;
  createdAt?: number;
  payload?: Record<string, unknown>;
  status?: string;
};

type OutboundChannelCommand = {
  action: string;
  payload?: Record<string, unknown>;
};

export type OutboundCursorKind = "message" | "command";

export type OutboundCursorState = {
  lastMessageCreatedAt: number;
  lastCommandCreatedAt: number;
  deliveredIds: string[];
};

export type OutboundCursorStore = {
  getCursor(kind: OutboundCursorKind): number;
  hasDelivered(eventId: string): boolean;
  markDelivered(kind: OutboundCursorKind, eventId: string, createdAt?: number): void;
  advanceCursor(kind: OutboundCursorKind, createdAt?: number): void;
  snapshot(): OutboundCursorState;
};

export type ActiveSlackThread = {
  slackChannelId: string;
  threadTs: string;
  lastStatus: string;
  startedAt: number;
  lastStatusSentAt: number;
  statusActive: boolean;
};

export type ActiveThreadTracker = {
  get(orgopsChannelId: string): ActiveSlackThread | undefined;
  set(orgopsChannelId: string, thread: ActiveSlackThread): void;
  delete(orgopsChannelId: string): void;
  entries(): IterableIterator<[string, ActiveSlackThread]>;
  size(): number;
  getLifecycleCursor(): number;
  advanceLifecycleCursor(createdAt?: number): void;
  hasSeenLifecycleEvent(eventId: string): boolean;
  markLifecycleEventSeen(eventId: string): void;
};

export type BridgeChannelInfo = {
  id?: string;
  name?: string;
  metadata?: {
    integrationBridge?: {
      provider?: string;
      connection?: string;
      teamId?: string;
      channelId?: string;
      threadTs?: string;
    };
  };
};

export type ResolvedBridgeTarget = {
  channelId: string;
  teamId?: string;
  threadTs?: string;
  connection?: string;
};

export type OutboundDeps = {
  getEvent: (id: string) => Promise<OrgOpsEvent>;
  listEventsAfter: (
    type: "message.created" | "channel.command.requested",
    afterMs: number,
  ) => Promise<OrgOpsEvent[]>;
  listLifecycleEventsAfter: (afterMs: number) => Promise<OrgOpsEvent[]>;
  listChannels: () => Promise<BridgeChannelInfo[]>;
  callSlackApi: (
    botToken: string,
    method: string,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  emitEvent: (input: {
    type: string;
    source: string;
    channelId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }) => Promise<unknown>;
  activeThreads?: ActiveThreadTracker;
  enableThinkingStatus?: boolean;
  now?: () => number;
  maxAttempts?: number;
  attemptCounts?: Map<string, number>;
};

export type InboundDeps = {
  forkThread: (parentId: string, name: string, threadTs: string) => Promise<string>;
  ensureChannelSubscription: (input: {
    channelId: string;
    agentName: string;
    metadata?: Record<string, unknown> | null;
  }) => Promise<string>;
  emitEvent: (input: {
    type: string;
    source: string;
    channelId: string;
    payload: Record<string, unknown>;
    idempotencyKey?: string;
  }) => Promise<unknown>;
  callSlackApi?: (
    botToken: string,
    method: string,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  botToken?: string;
  activeThreads?: ActiveThreadTracker;
  enableThinkingStatus?: boolean;
  now?: () => number;
  dedupeCache?: RecentKeyCache;
};

export type RecentKeyCache = {
  runOnce(key: string, persist: () => Promise<void>): Promise<void>;
};

const DEFAULT_MAX_DELIVERED_IDS = 500;
const DEFAULT_MAX_OUTBOUND_ATTEMPTS = 5;
const STATUS_REFRESH_INTERVAL_MS = 60_000;
const STATUS_UPDATE_THROTTLE_MS = 2_000;
const ACTIVE_THREAD_MAX_AGE_MS = 15 * 60_000;
const ALLOWED_MESSAGE_SUBTYPES = new Set(["", "file_share", "thread_broadcast"]);

const DEFAULT_THINKING_STATUS = "is thinking...";
const DEFAULT_LOADING_MESSAGES = [
  "Thinking through your request...",
  "Checking context and tools...",
  "Working on an answer...",
];

export function formatToolStatus(toolName: string): string {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized) return "is working...";
  if (normalized.startsWith("shell_")) return "is running a command...";
  if (normalized.startsWith("fs_")) return "is reading files...";
  if (normalized.startsWith("events_")) return "is checking event history...";
  if (normalized.startsWith("memory_")) return "is checking memory...";
  if (normalized.startsWith("agents_")) return "is coordinating with agents...";
  return "is working...";
}

export function createRecentKeyCache(maxSize = 1000): RecentKeyCache {
  const keys = new Map<string, Promise<void>>();
  return {
    runOnce(key, persist) {
      // Overlapping envelopes must both wait for persistence before acknowledging.
      const existing = keys.get(key);
      if (existing) return existing;
      const pending = persist().catch((error) => {
        if (keys.get(key) === pending) keys.delete(key);
        throw error;
      });
      keys.set(key, pending);
      if (keys.size > maxSize) {
        const oldest = keys.keys().next().value;
        if (oldest !== undefined) keys.delete(oldest);
      }
      return pending;
    },
  };
}

export function createActiveThreadTracker(now: () => number = () => Date.now()): ActiveThreadTracker {
  const threads = new Map<string, ActiveSlackThread>();
  const seenLifecycleIds = new Set<string>();
  let lifecycleCursor = now();

  return {
    get(orgopsChannelId) {
      return threads.get(orgopsChannelId);
    },
    set(orgopsChannelId, thread) {
      if (threads.size === 0) {
        lifecycleCursor = Math.min(lifecycleCursor, Math.max(0, thread.startedAt - 2_000));
      }
      threads.set(orgopsChannelId, thread);
    },
    delete(orgopsChannelId) {
      threads.delete(orgopsChannelId);
      if (threads.size === 0) {
        lifecycleCursor = Math.max(lifecycleCursor, now());
      }
    },
    entries() {
      return threads.entries();
    },
    size() {
      return threads.size;
    },
    getLifecycleCursor() {
      return lifecycleCursor;
    },
    advanceLifecycleCursor(createdAt) {
      if (typeof createdAt === "number" && Number.isFinite(createdAt) && createdAt > lifecycleCursor) {
        lifecycleCursor = createdAt;
      }
    },
    hasSeenLifecycleEvent(eventId) {
      return seenLifecycleIds.has(eventId);
    },
    markLifecycleEventSeen(eventId) {
      seenLifecycleIds.add(eventId);
      if (seenLifecycleIds.size > 1000) {
        const oldest = seenLifecycleIds.values().next().value;
        if (oldest !== undefined) seenLifecycleIds.delete(oldest);
      }
    },
  };
}

export function defaultStateFilePath(agent: string): string {
  const safeAgent = agent.replace(/[^a-zA-Z0-9._-]+/g, "_") || "agent";
  return path.join(process.cwd(), ".orgops-data", `slack-bridge-${safeAgent}.json`);
}

export function createOutboundCursorStore(options?: {
  statePath?: string | null;
  now?: () => number;
  maxIds?: number;
}): OutboundCursorStore {
  const now = options?.now ?? (() => Date.now());
  const maxIds = options?.maxIds ?? DEFAULT_MAX_DELIVERED_IDS;
  const statePath = options?.statePath?.trim() || null;
  let diskWritable = Boolean(statePath);
  let loggedPersistWarning = false;

  const persist = (state: OutboundCursorState) => {
    if (!statePath || !diskWritable) return;
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmpPath = `${statePath}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`;
      fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmpPath, statePath);
    } catch (error) {
      diskWritable = false;
      if (!loggedPersistWarning) {
        loggedPersistWarning = true;
        console.error(
          `Unable to persist Slack bridge cursor state at ${statePath}; falling back to in-memory state`,
          describeUnknownError(error),
        );
      }
    }
  };

  const loadInitial = (): OutboundCursorState => {
    const startMs = now();
    if (statePath) {
      try {
        const raw = fs.readFileSync(statePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<OutboundCursorState>;
        return {
          lastMessageCreatedAt:
            typeof parsed.lastMessageCreatedAt === "number" &&
            Number.isFinite(parsed.lastMessageCreatedAt)
              ? parsed.lastMessageCreatedAt
              : startMs,
          lastCommandCreatedAt:
            typeof parsed.lastCommandCreatedAt === "number" &&
            Number.isFinite(parsed.lastCommandCreatedAt)
              ? parsed.lastCommandCreatedAt
              : startMs,
          deliveredIds: Array.isArray(parsed.deliveredIds)
            ? parsed.deliveredIds
                .filter((id): id is string => typeof id === "string" && id.length > 0)
                .slice(-maxIds)
            : [],
        };
      } catch {
        // First run or unreadable file: initialize cursor to now so historical events are not replayed.
      }
    }
    const initial: OutboundCursorState = {
      lastMessageCreatedAt: startMs,
      lastCommandCreatedAt: startMs,
      deliveredIds: [],
    };
    persist(initial);
    return initial;
  };

  const state = loadInitial();
  const deliveredSet = new Set<string>(state.deliveredIds);

  const updateCursor = (kind: OutboundCursorKind, createdAt?: number): boolean => {
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt)) return false;
    if (kind === "message") {
      if (createdAt > state.lastMessageCreatedAt) {
        state.lastMessageCreatedAt = createdAt;
        return true;
      }
      return false;
    }
    if (createdAt > state.lastCommandCreatedAt) {
      state.lastCommandCreatedAt = createdAt;
      return true;
    }
    return false;
  };

  return {
    getCursor(kind) {
      return kind === "message" ? state.lastMessageCreatedAt : state.lastCommandCreatedAt;
    },
    hasDelivered(eventId) {
      return deliveredSet.has(eventId);
    },
    markDelivered(kind, eventId, createdAt) {
      let changed = updateCursor(kind, createdAt);
      if (eventId && !deliveredSet.has(eventId)) {
        deliveredSet.add(eventId);
        state.deliveredIds.push(eventId);
        if (state.deliveredIds.length > maxIds) {
          const evicted = state.deliveredIds.splice(0, state.deliveredIds.length - maxIds);
          for (const id of evicted) deliveredSet.delete(id);
        }
        changed = true;
      }
      if (changed) persist(state);
    },
    advanceCursor(kind, createdAt) {
      if (updateCursor(kind, createdAt)) {
        persist(state);
      }
    },
    snapshot() {
      return {
        lastMessageCreatedAt: state.lastMessageCreatedAt,
        lastCommandCreatedAt: state.lastCommandCreatedAt,
        deliveredIds: [...state.deliveredIds],
      };
    },
  };
}

async function slackOpenSocket(appToken: string): Promise<string> {
  const res = await fetch("https://slack.com/api/apps.connections.open", {
    method: "POST",
    headers: {
      authorization: `Bearer ${appToken}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "",
  });
  const json = (await res.json()) as any;
  if (!json?.ok) throw new Error(`apps.connections.open failed: ${json?.error ?? "unknown"}`);
  return (json as OpenResp).url;
}

async function slackAuthTest(botToken: string): Promise<SlackIdentity> {
  const res = await fetch("https://slack.com/api/auth.test", {
    method: "POST",
    headers: {
      authorization: `Bearer ${botToken}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "",
  });
  const json = (await res.json()) as any;
  if (!json?.ok) {
    throw new Error(`auth.test failed: ${json?.error ?? "unknown"}`);
  }
  const userId = String((json as AuthTestResp).user_id ?? "").trim();
  const botIdRaw = String((json as AuthTestResp).bot_id ?? "").trim();
  if (!userId) {
    throw new Error("auth.test returned empty user_id");
  }
  return { userId, ...(botIdRaw ? { botId: botIdRaw } : {}) };
}

async function setSlackThreadStatusBestEffort(
  callSlackApi: (
    botToken: string,
    method: string,
    body: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
  botToken: string,
  input: {
    channelId: string;
    threadTs: string;
    status: string;
    loadingMessages?: string[];
  },
): Promise<boolean> {
  try {
    const body: Record<string, unknown> = {
      channel_id: input.channelId,
      thread_ts: input.threadTs,
      status: input.status,
    };
    if (input.status && input.loadingMessages && input.loadingMessages.length > 0) {
      body.loading_messages = input.loadingMessages;
    }
    await callSlackApi(botToken, "assistant.threads.setStatus", body);
    return true;
  } catch (error) {
    console.error("assistant.threads.setStatus failed (non-fatal)", {
      channelId: input.channelId,
      threadTs: input.threadTs,
      status: input.status,
      error: describeUnknownError(error),
    });
    return false;
  }
}

async function ackEnvelope(ws: WebSocket, envelopeId: string) {
  ws.send(JSON.stringify({ envelope_id: envelopeId }));
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function jitter(ms: number, pct = 0.2) {
  const delta = ms * pct;
  const min = Math.max(0, ms - delta);
  const max = ms + delta;
  return Math.round(min + Math.random() * (max - min));
}

function describeUnknownError(error: unknown) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }
  return {
    value: String(error),
  };
}

function describeSocketErrorEvent(event: Event) {
  const maybeError = event as Event & {
    error?: unknown;
    message?: unknown;
    code?: unknown;
    reason?: unknown;
  };
  return {
    type: event.type,
    defaultPrevented: event.defaultPrevented,
    message:
      typeof maybeError.message === "string" ? maybeError.message : undefined,
    code:
      typeof maybeError.code === "string" || typeof maybeError.code === "number"
        ? maybeError.code
        : undefined,
    reason:
      typeof maybeError.reason === "string" ? maybeError.reason : undefined,
    ...(maybeError.error !== undefined
      ? { error: describeUnknownError(maybeError.error) }
      : {}),
  };
}

function describeSocketCloseEvent(event: CloseEvent) {
  return {
    code: event.code,
    reason: event.reason,
    wasClean: event.wasClean,
    type: event.type,
  };
}

function toOrgOpsChannelId(teamId: string, channelId: string) {
  return `slack:${teamId}:${channelId}`;
}

export function inboundDedupeKey(
  agent: string,
  teamId: string,
  slackChannelId: string,
  ts: string,
): string {
  return `slack:${agent}:${teamId}:${slackChannelId}:${ts}`;
}

async function orgopsApiFetch(urlPath: string, init?: RequestInit) {
  const apiUrl = process.env.ORGOPS_API_URL ?? "http://localhost:8787";
  const token = process.env.ORGOPS_RUNNER_TOKEN;
  if (!token) throw new Error("Missing ORGOPS_RUNNER_TOKEN");
  const headers = new Headers(init?.headers);
  headers.set("x-orgops-runner-token", token);
  const response = await fetch(`${apiUrl}${urlPath}`, { ...init, headers });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`OrgOps API ${urlPath} failed: ${response.status} ${text}`);
  }
  return response;
}

async function forkThread(parentId: string, name: string, threadTs: string): Promise<string> {
  // The backend can resolve the origin by the root's inbound idempotency key,
  // including threads whose root predates this listener process.
  const response = await orgopsApiFetch(`/api/channels/${encodeURIComponent(parentId)}/fork`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "thread", name, threadTs }),
  });
  const { id } = await response.json() as BridgeChannelInfo;
  if (!id || id === parentId) throw new Error("Invalid Slack thread channel");
  return id;
}

async function getEvent(id: string): Promise<OrgOpsEvent> {
  const response = await orgopsApiFetch(`/api/events/${encodeURIComponent(id)}`);
  return await response.json() as OrgOpsEvent;
}

function buildBridgeTargetMap(
  channels: BridgeChannelInfo[],
): Map<string, ResolvedBridgeTarget> {
  const targets = new Map<string, ResolvedBridgeTarget>();
  for (const bridge of channels) {
    if (!bridge.id) continue;
    const integrationBridge = bridge.metadata?.integrationBridge;
    if (integrationBridge?.provider === "slack" && integrationBridge.channelId) {
      targets.set(bridge.id, {
        channelId: integrationBridge.channelId,
        teamId: integrationBridge.teamId,
        ...(integrationBridge.threadTs ? { threadTs: integrationBridge.threadTs } : {}),
        ...(integrationBridge.connection
          ? { connection: integrationBridge.connection }
          : {}),
      });
      continue;
    }
    const fromName = String(bridge.name ?? "");
    const parts = fromName.split(":");
    if (parts.length === 3 && parts[0] === "slack" && parts[2]) {
      targets.set(bridge.id, { channelId: parts[2], teamId: parts[1] });
    }
  }
  return targets;
}

function toRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

async function resolveReplyThread(
  event: OrgOpsEvent,
  target: ResolvedBridgeTarget,
  agent: string,
  loadEvent: OutboundDeps["getEvent"],
  explicit: unknown,
): Promise<string | undefined> {
  if (target.threadTs) return target.threadTs;
  if (!event.parentEventId) {
    if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
    if (target.channelId.startsWith("D")) return undefined;
    throw new Error("Missing Slack reply parent or explicit thread timestamp");
  }
  const parent = await loadEvent(event.parentEventId);
  const channel = toRecord(parent.payload?.channel);
  const timestamp = channel.threadId ?? channel.messageId;
  if (
    parent.id !== event.parentEventId ||
    parent.channelId !== event.channelId ||
    parent.type !== "channel.event.created" ||
    parent.source !== `channel:slack:${agent}` ||
    channel.provider !== "slack" ||
    channel.connection !== agent ||
    channel.spaceId !== target.channelId ||
    (target.teamId && channel.workspaceId !== target.teamId) ||
    typeof timestamp !== "string" || !timestamp.trim()
  ) {
    throw new Error("Cannot resolve inbound Slack reply parent");
  }
  return timestamp.trim();
}

function parseRequestedCommand(payload: Record<string, unknown>): OutboundChannelCommand | null {
  const command = toRecord(payload.command);
  const action = String(command.action ?? "").trim();
  if (!action) return null;
  const commandPayload = toRecord(command.payload);
  return {
    action,
    ...(Object.keys(commandPayload).length > 0 ? { payload: commandPayload } : {}),
  };
}

function parseRequestedChannel(payload: Record<string, unknown>): Record<string, unknown> {
  return toRecord(payload.channel);
}

function agentNameFromSource(source: string | undefined): string | null {
  if (!source?.startsWith("agent:")) return null;
  const name = source.slice("agent:".length).trim();
  return name || null;
}

async function emitChannelCommandSucceeded(
  emitEvent: OutboundDeps["emitEvent"],
  input: {
    agent: string;
    sourceChannelId: string;
    requestEventId: string;
    channel: Record<string, unknown>;
    command: OutboundChannelCommand;
    target?: Record<string, unknown>;
    result?: unknown;
  },
) {
  await emitEvent({
    type: "channel.command.succeeded",
    source: `channel:slack:${input.agent}`,
    channelId: input.sourceChannelId,
    payload: {
      channel: input.channel,
      requestEventId: input.requestEventId,
      command: input.command,
      ...(input.target ? { target: input.target } : {}),
      ...(input.result !== undefined ? { result: input.result } : {}),
    },
  });
}

async function emitChannelCommandFailed(
  emitEvent: OutboundDeps["emitEvent"],
  input: {
    agent: string;
    sourceChannelId: string;
    requestEventId: string;
    channel: Record<string, unknown>;
    command: OutboundChannelCommand;
    error: unknown;
    details?: unknown;
  },
) {
  await emitEvent({
    type: "channel.command.failed",
    source: `channel:slack:${input.agent}`,
    channelId: input.sourceChannelId,
    payload: {
      channel: input.channel,
      requestEventId: input.requestEventId,
      command: input.command,
      error: String(input.error),
      ...(input.details !== undefined ? { details: input.details } : {}),
    },
  });
}

async function listOutboundEventsAfter(
  type: "message.created" | "channel.command.requested",
  afterMs: number,
): Promise<OrgOpsEvent[]> {
  const query = new URLSearchParams({
    type,
    sourcePrefix: "agent:",
    after: String(afterMs),
    order: "asc",
    limit: "50",
  });
  const response = await orgopsApiFetch(`/api/events?${query.toString()}`);
  return (await response.json()) as OrgOpsEvent[];
}

async function listLifecycleEventsAfter(afterMs: number): Promise<OrgOpsEvent[]> {
  const turnQuery = new URLSearchParams({
    typePrefix: "agent.turn.",
    sourcePrefix: "agent:",
    after: String(afterMs),
    order: "asc",
    limit: "50",
  });
  const toolQuery = new URLSearchParams({
    type: "tool.started",
    sourcePrefix: "agent:",
    after: String(afterMs),
    order: "asc",
    limit: "50",
  });
  const [turnRes, toolRes] = await Promise.all([
    orgopsApiFetch(`/api/events?${turnQuery.toString()}`),
    orgopsApiFetch(`/api/events?${toolQuery.toString()}`),
  ]);
  const [turnEvents, toolEvents] = (await Promise.all([
    turnRes.json(),
    toolRes.json(),
  ])) as [OrgOpsEvent[], OrgOpsEvent[]];
  return [...turnEvents, ...toolEvents].sort(
    (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0),
  );
}

async function listOrgOpsChannels(): Promise<BridgeChannelInfo[]> {
  const response = await orgopsApiFetch("/api/channels");
  return (await response.json()) as BridgeChannelInfo[];
}

const defaultOutboundAttemptCounts = new Map<string, number>();
const defaultActiveThreads = createActiveThreadTracker();

export async function pollOutboundMessages(
  agent: string,
  botToken: string,
  cursorStore: OutboundCursorStore,
  depsOverrides?: Partial<OutboundDeps>,
) {
  const now = depsOverrides?.now ?? (() => Date.now());
  const enableThinkingStatus = depsOverrides?.enableThinkingStatus ?? true;
  const activeThreads = depsOverrides?.activeThreads ?? defaultActiveThreads;

  const deps: OutboundDeps = {
    getEvent: depsOverrides?.getEvent ?? getEvent,
    listEventsAfter: depsOverrides?.listEventsAfter ?? listOutboundEventsAfter,
    listLifecycleEventsAfter:
      depsOverrides?.listLifecycleEventsAfter ?? listLifecycleEventsAfter,
    listChannels: depsOverrides?.listChannels ?? listOrgOpsChannels,
    callSlackApi:
      depsOverrides?.callSlackApi ??
      ((token, method, body) => slackApi<Record<string, unknown>>(token, method, body)),
    emitEvent: depsOverrides?.emitEvent ?? emitOrgOpsEvent,
    activeThreads,
    enableThinkingStatus,
    now,
    maxAttempts: depsOverrides?.maxAttempts ?? DEFAULT_MAX_OUTBOUND_ATTEMPTS,
    attemptCounts: depsOverrides?.attemptCounts ?? defaultOutboundAttemptCounts,
  };

  const shouldPollLifecycle = enableThinkingStatus && activeThreads.size() > 0;
  const [messageEvents, channelCommandEvents, lifecycleEvents] = await Promise.all([
    deps.listEventsAfter("message.created", cursorStore.getCursor("message")),
    deps.listEventsAfter("channel.command.requested", cursorStore.getCursor("command")),
    shouldPollLifecycle
      ? deps.listLifecycleEventsAfter(activeThreads.getLifecycleCursor())
      : Promise.resolve([] as OrgOpsEvent[]),
  ]);

  if (messageEvents.length > 0 || channelCommandEvents.length > 0) {
    const targets = buildBridgeTargetMap(await deps.listChannels());

    for (const event of messageEvents) {
      if (cursorStore.hasDelivered(event.id)) {
        cursorStore.advanceCursor("message", event.createdAt);
        continue;
      }

      const skip = () => {
        deps.attemptCounts!.delete(event.id);
        cursorStore.markDelivered("message", event.id, event.createdAt);
      };

      if (event.type !== "message.created" || !event.source?.startsWith("agent:")) {
        skip();
        continue;
      }
      if (event.source === `channel:slack:${agent}`) {
        skip();
        continue;
      }

      const eventChannelId = String(event.channelId ?? "").trim();
      const target = eventChannelId ? targets.get(eventChannelId) : undefined;
      const payload = toRecord(event.payload);
      const text = String(payload.text ?? "").trim();

      if (!target || (target.connection && target.connection !== agent) || !text) {
        skip();
        continue;
      }

      const activeThread = enableThinkingStatus ? activeThreads.get(eventChannelId) : undefined;
      try {
        const threadTs = await resolveReplyThread(
          event, target, agent, deps.getEvent, payload.threadTs ?? payload.thread_ts,
        );
        await deps.callSlackApi(botToken, "chat.postMessage", {
          channel: target.channelId,
          text,
          ...(threadTs ? { thread_ts: threadTs } : {}),
        });
        if (
          activeThread &&
          activeThread.slackChannelId === target.channelId &&
          threadTs === activeThread.threadTs
        ) {
          // Slack automatically clears assistant.threads.setStatus when the app replies in thread.
          activeThread.statusActive = false;
        }
        skip();
      } catch (error) {
        const attempts = (deps.attemptCounts!.get(event.id) ?? 0) + 1;
        deps.attemptCounts!.set(event.id, attempts);
        console.error("outbound Slack message delivery failed", {
          agent,
          eventId: event.id,
          channelId: target.channelId,
          attempts,
          maxAttempts: deps.maxAttempts,
          error: describeUnknownError(error),
        });
        if (attempts >= deps.maxAttempts!) {
          skip();
        } else {
          // Stop advancing the message cursor so this event is retried in order on the next poll.
          break;
        }
      }
    }

    for (const event of channelCommandEvents) {
      if (cursorStore.hasDelivered(event.id)) {
        cursorStore.advanceCursor("command", event.createdAt);
        continue;
      }

      const skip = () => {
        deps.attemptCounts!.delete(event.id);
        cursorStore.markDelivered("command", event.id, event.createdAt);
      };

      if (event.type !== "channel.command.requested" || !event.source?.startsWith("agent:")) {
        skip();
        continue;
      }
      const sourceAgent = agentNameFromSource(event.source);
      if (!sourceAgent || sourceAgent !== agent) {
        skip();
        continue;
      }

      const eventChannelId = String(event.channelId ?? "").trim();
      if (!eventChannelId) {
        skip();
        continue;
      }

      const payload = toRecord(event.payload);
      const channel = parseRequestedChannel(payload);
      const command = parseRequestedCommand(payload);
      if (!command) {
        await emitChannelCommandFailed(deps.emitEvent, {
          agent,
          sourceChannelId: eventChannelId,
          requestEventId: event.id,
          channel,
          command: { action: "unknown" },
          error: "Invalid channel.command.requested payload.command",
          details: payload,
        });
        skip();
        continue;
      }

      const provider = String(channel.provider ?? "").trim();
      if (provider && provider !== "slack") {
        await emitChannelCommandFailed(deps.emitEvent, {
          agent,
          sourceChannelId: eventChannelId,
          requestEventId: event.id,
          channel,
          command,
          error: `Unsupported provider: ${provider}`,
        });
        skip();
        continue;
      }

      const channelConnection = String(channel.connection ?? "").trim();
      if (channelConnection && channelConnection !== agent) {
        skip();
        continue;
      }

      const target = targets.get(eventChannelId);
      if (!target) {
        await emitChannelCommandFailed(deps.emitEvent, {
          agent,
          sourceChannelId: eventChannelId,
          requestEventId: event.id,
          channel,
          command,
          error: "Unable to resolve Slack bridge target for channel",
        });
        skip();
        continue;
      }
      if (target.connection && target.connection !== agent) {
        skip();
        continue;
      }

      const activeThread = enableThinkingStatus ? activeThreads.get(eventChannelId) : undefined;
      const commandPayload: Record<string, unknown> = { ...(command.payload ?? {}) };
      if (!commandPayload.channel) {
        commandPayload.channel = target.channelId;
      }
      try {
        if (command.action === "chat.postMessage" && commandPayload.channel === target.channelId) {
          const threadTs = await resolveReplyThread(
            event, target, agent, deps.getEvent, commandPayload.thread_ts,
          );
          if (threadTs) commandPayload.thread_ts = threadTs;
        }
        const result = await deps.callSlackApi(botToken, command.action, commandPayload);
        if (
          command.action === "chat.postMessage" &&
          activeThread &&
          commandPayload.channel === activeThread.slackChannelId &&
          commandPayload.thread_ts === activeThread.threadTs
        ) {
          activeThread.statusActive = false;
        }
        await emitChannelCommandSucceeded(deps.emitEvent, {
          agent,
          sourceChannelId: eventChannelId,
          requestEventId: event.id,
          channel: channel.provider ? channel : { provider: "slack", connection: agent },
          command: {
            action: command.action,
            payload: commandPayload,
          },
          target: {
            channelId: target.channelId,
            ...(target.threadTs ? { threadTs: target.threadTs } : {}),
          },
          result,
        });
        skip();
      } catch (error) {
        const attempts = (deps.attemptCounts!.get(event.id) ?? 0) + 1;
        deps.attemptCounts!.set(event.id, attempts);
        if (attempts >= deps.maxAttempts!) {
          await emitChannelCommandFailed(deps.emitEvent, {
            agent,
            sourceChannelId: eventChannelId,
            requestEventId: event.id,
            channel: channel.provider ? channel : { provider: "slack", connection: agent },
            command,
            error,
          });
          skip();
        } else {
          console.error("outbound Slack command failed; will retry", {
            agent,
            eventId: event.id,
            action: command.action,
            attempts,
            maxAttempts: deps.maxAttempts,
            error: describeUnknownError(error),
          });
          break;
        }
      }
    }
  }

  if (enableThinkingStatus) {
    for (const event of lifecycleEvents) {
      activeThreads.advanceLifecycleCursor(event.createdAt);
      if (activeThreads.hasSeenLifecycleEvent(event.id)) continue;
      activeThreads.markLifecycleEventSeen(event.id);

      const sourceAgent = agentNameFromSource(event.source);
      if (sourceAgent && sourceAgent !== agent) continue;

      const eventChannelId = String(event.channelId ?? "").trim();
      const activeThread = eventChannelId ? activeThreads.get(eventChannelId) : undefined;
      if (!activeThread) continue;

      if (event.type === "tool.started") {
        const toolName = String(toRecord(event.payload).tool ?? "");
        const nextStatus = formatToolStatus(toolName);
        const currentTime = now();
        const shouldSend =
          !activeThread.statusActive ||
          (nextStatus !== activeThread.lastStatus &&
            currentTime - activeThread.lastStatusSentAt >= STATUS_UPDATE_THROTTLE_MS);
        if (shouldSend) {
          await setSlackThreadStatusBestEffort(deps.callSlackApi, botToken, {
            channelId: activeThread.slackChannelId,
            threadTs: activeThread.threadTs,
            status: nextStatus,
          });
          activeThread.lastStatus = nextStatus;
          activeThread.lastStatusSentAt = currentTime;
          activeThread.statusActive = true;
        }
      } else if (
        event.type === "agent.turn.completed" ||
        event.type === "agent.turn.failed"
      ) {
        if (activeThread.statusActive) {
          await setSlackThreadStatusBestEffort(deps.callSlackApi, botToken, {
            channelId: activeThread.slackChannelId,
            threadTs: activeThread.threadTs,
            status: "",
          });
        }
        activeThreads.delete(eventChannelId);
      }
    }

    const currentTime = now();
    for (const [orgopsChannelId, activeThread] of [...activeThreads.entries()]) {
      if (currentTime - activeThread.startedAt >= ACTIVE_THREAD_MAX_AGE_MS) {
        if (activeThread.statusActive) {
          await setSlackThreadStatusBestEffort(deps.callSlackApi, botToken, {
            channelId: activeThread.slackChannelId,
            threadTs: activeThread.threadTs,
            status: "",
          });
        }
        activeThreads.delete(orgopsChannelId);
        continue;
      }

      if (
        activeThread.statusActive &&
        currentTime - activeThread.lastStatusSentAt >= STATUS_REFRESH_INTERVAL_MS
      ) {
        await setSlackThreadStatusBestEffort(deps.callSlackApi, botToken, {
          channelId: activeThread.slackChannelId,
          threadTs: activeThread.threadTs,
          status: activeThread.lastStatus,
        });
        activeThread.lastStatusSentAt = currentTime;
      }
    }
  }
}

async function emitSlackEventToOrgOps(
  agent: string,
  input: {
    type: "slack.message.created" | "slack.app_mention";
    teamId: string;
    slackChannelId: string;
    payload: Record<string, unknown>;
  },
  deps: InboundDeps,
) {
  const orgopsChannelId = toOrgOpsChannelId(input.teamId, input.slackChannelId);
  const rootId = await deps.ensureChannelSubscription({
    channelId: orgopsChannelId,
    agentName: agent,
    metadata: {
      integrationBridge: {
        provider: "slack",
        connection: agent,
        teamId: input.teamId,
        channelId: input.slackChannelId,
      },
    },
  });
  const slackTs = String(input.payload.ts ?? "").trim() || undefined;
  const slackThreadTs = String(input.payload.threadTs ?? "").trim() || undefined;
  const canonicalOrgOpsChannelId = slackThreadTs && slackThreadTs !== slackTs
    ? await deps.forkThread(rootId, `${orgopsChannelId}:${slackThreadTs}`, slackThreadTs)
    : rootId;
  const slackUserId = String(input.payload.userId ?? "").trim() || undefined;
  const text = String(input.payload.text ?? "");
  const inboundAction = input.type === "slack.app_mention" ? "app_mention" : "message_created";

  // Generic channel event envelope for connector-agnostic routing.
  await deps.emitEvent({
    type: "channel.event.created",
    source: `channel:slack:${agent}`,
    channelId: canonicalOrgOpsChannelId,
    ...(slackTs
      ? { idempotencyKey: inboundDedupeKey(agent, input.teamId, input.slackChannelId, slackTs) }
      : {}),
    payload: {
      channel: {
        provider: "slack",
        connection: agent,
        workspaceId: input.teamId,
        spaceId: input.slackChannelId,
        ...(slackThreadTs ? { threadId: slackThreadTs } : {}),
        ...(slackTs ? { messageId: slackTs } : {}),
      },
      event: {
        action: inboundAction,
      },
      actor: {
        ...(slackUserId ? { externalUserId: slackUserId } : {}),
      },
      text,
      data: input.payload,
    },
  });

  const replyThreadTs = slackThreadTs ?? slackTs;
  const enableThinkingStatus = deps.enableThinkingStatus ?? true;
  if (enableThinkingStatus && replyThreadTs && deps.botToken && deps.callSlackApi) {
    const now = (deps.now ?? (() => Date.now()))();
    const activeThreads = deps.activeThreads ?? defaultActiveThreads;
    activeThreads.set(canonicalOrgOpsChannelId, {
      slackChannelId: input.slackChannelId,
      threadTs: replyThreadTs,
      lastStatus: DEFAULT_THINKING_STATUS,
      startedAt: now,
      lastStatusSentAt: now,
      statusActive: true,
    });
    await setSlackThreadStatusBestEffort(deps.callSlackApi, deps.botToken, {
      channelId: input.slackChannelId,
      threadTs: replyThreadTs,
      status: DEFAULT_THINKING_STATUS,
      loadingMessages: DEFAULT_LOADING_MESSAGES,
    });
  }
}

function messageMentionsSelf(inner: any, selfUserId: string) {
  const text = String(inner?.text ?? "");
  if (!text) return false;
  return text.includes(`<@${selfUserId}>`);
}

const defaultInboundDedupeCache = createRecentKeyCache();

export async function handleSlackEventWithIdentity(
  agent: string,
  identity: SlackIdentity,
  event: any,
  depsOverrides?: Partial<InboundDeps>,
) {
  const deps: InboundDeps = {
    forkThread: depsOverrides?.forkThread ?? forkThread,
    ensureChannelSubscription:
      depsOverrides?.ensureChannelSubscription ?? ensureOrgOpsChannelSubscription,
    emitEvent: depsOverrides?.emitEvent ?? emitOrgOpsEvent,
    callSlackApi:
      depsOverrides?.callSlackApi ??
      ((token, method, body) => slackApi<Record<string, unknown>>(token, method, body)),
    botToken: depsOverrides?.botToken,
    activeThreads: depsOverrides?.activeThreads ?? defaultActiveThreads,
    enableThinkingStatus: depsOverrides?.enableThinkingStatus ?? true,
    now: depsOverrides?.now ?? (() => Date.now()),
    dedupeCache: depsOverrides?.dedupeCache ?? defaultInboundDedupeCache,
  };

  const teamId = String(event?.team_id ?? event?.team ?? "").trim();
  const inner = event?.event;
  if (!teamId || !inner) return;

  if (inner.type !== "message" && inner.type !== "app_mention") return;
  const mentioned = inner.type === "app_mention" || messageMentionsSelf(inner, identity.userId);
  if (inner.type === "message") {
    const subtype = String(inner.subtype ?? "").trim();
    if (!ALLOWED_MESSAGE_SUBTYPES.has(subtype)) return;
    if (inner.bot_id && !mentioned) return;
  }
  const channelId = String(inner.channel ?? "").trim();
  const senderBotId = String(inner.bot_id ?? "").trim();
  const userId = String(inner.user ?? "").trim() || senderBotId;
  const text = String(inner.text ?? "");
  const ts = String(inner.ts ?? "").trim();
  const threadTs = inner.thread_ts ? String(inner.thread_ts).trim() : undefined;
  if (!channelId || !userId || !ts) return;
  if (userId === identity.userId || (identity.botId && senderBotId === identity.botId)) return;
  return deps.dedupeCache!.runOnce(inboundDedupeKey(agent, teamId, channelId, ts), () =>
    emitSlackEventToOrgOps(
      agent,
      {
        type: inner.type === "app_mention" ? "slack.app_mention" : "slack.message.created",
        teamId,
        slackChannelId: channelId,
        payload: {
          teamId,
          channelId,
          channelType: inner.channel_type,
          mentioned,
          userId,
          text,
          ts,
          threadTs,
          raw: inner,
        },
      },
      deps,
    ),
  );
}

export function isMainModule(
  metaUrl: string = import.meta.url,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (typeof argv1 !== "string" || !argv1.trim()) return false;
  const resolveReal = (filePath: string) => {
    try {
      return fs.realpathSync(filePath);
    } catch {
      return path.resolve(filePath);
    }
  };
  return resolveReal(fileURLToPath(metaUrl)) === resolveReal(argv1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (wantsHelp(args)) {
    printUsage(`Usage:
  node --import tsx skills/slack/assets/socket-listen.ts -- --agent <agent> [--state-file <path>] [--no-status]

Options:
  --agent       Agent name (uses SLACK_BOT_TOKEN__<agent> and SLACK_APP_TOKEN__<agent>)
  --state-file  Path to persist outbound delivery cursor/dedupe state (env: SLACK_BRIDGE_STATE_PATH)
  --no-status   Disable native Slack thinking indicator (assistant.threads.setStatus) (env: SLACK_THINKING_STATUS=0)
  --help        Show this help

Behavior:
  Starts Slack Socket Mode listener:
  - Slack inbound messages/app_mentions -> OrgOps channel.event.created (+ native thinking status)
  - OrgOps outbound message.created + channel.command.requested (agent source) in slack bridge channels -> Slack Web API
`);
    return;
  }
  const agent = getAgent(args);
  const stateFileArg = typeof args["state-file"] === "string" ? args["state-file"] : undefined;
  const statePath =
    stateFileArg?.trim() ||
    process.env.SLACK_BRIDGE_STATE_PATH?.trim() ||
    defaultStateFilePath(agent);
  const enableThinkingStatus =
    args["no-status"] !== true && process.env.SLACK_THINKING_STATUS !== "0";
  const cursorStore = createOutboundCursorStore({ statePath });
  const activeThreads = createActiveThreadTracker();

  const botToken = getEnvForAgent(agent, "SLACK_BOT_TOKEN");
  const appToken = getEnvForAgent(agent, "SLACK_APP_TOKEN");
  const identity = await slackAuthTest(botToken);
  const runSocketSession = async () => {
    const url = await slackOpenSocket(appToken);
    const ws = new WebSocket(url);
    let outboundPollInFlight = false;
    let didOpen = false;
    let lastInboundAt = Date.now();
    let lastOutboundPollAt = 0;
    let pingFailures = 0;

    console.log(
      `Socket Mode connected for agent=${agent} as user=${identity.userId}`,
    );

    return await new Promise<{
      didOpen: boolean;
      close?: ReturnType<typeof describeSocketCloseEvent>;
    }>((resolve) => {
      const pollTimer = setInterval(async () => {
        if (outboundPollInFlight) return;
        outboundPollInFlight = true;
        try {
          await pollOutboundMessages(agent, botToken, cursorStore, {
            activeThreads,
            enableThinkingStatus,
          });
          lastOutboundPollAt = Date.now();
        } catch (error) {
          console.error(
            "outbound message poll failed",
            describeUnknownError(error),
          );
        } finally {
          outboundPollInFlight = false;
        }
      }, 1000);

      // Keepalive: Slack Socket Mode doesn't require ping/pong, but sending a ping
      // helps keep intermediaries from idling out the connection.
      const pingTimer = setInterval(() => {
        try {
          // undici WebSocket supports ping() in Node >= 22.
          (ws as any).ping?.();
          pingFailures = 0;
        } catch (error) {
          pingFailures += 1;
          if (pingFailures <= 3) {
            console.error("ws ping failed", describeUnknownError(error));
          }
        }
      }, 25_000);

      // Health log: if we haven't seen inbound traffic for a while, emit a single
      // periodic line to help correlate disconnects/missed events.
      const healthTimer = setInterval(() => {
        const now = Date.now();
        const inboundAgeMs = now - lastInboundAt;
        if (inboundAgeMs > 60_000) {
          console.error("ws health", {
            agent,
            inboundAgeMs,
            lastInboundAt,
            lastOutboundPollAt,
            readyState: (ws as any).readyState,
          });
        }
      }, 30_000);

      ws.addEventListener("open", () => {
        didOpen = true;
        console.log("ws open");
      });

      ws.addEventListener("message", async (msg) => {
        try {
          lastInboundAt = Date.now();
          const data =
            typeof msg.data === "string"
              ? msg.data
              : Buffer.from(msg.data as any).toString("utf-8");
          const env = JSON.parse(data) as SocketEnvelope;
          if (!env?.envelope_id) return;

          // Persist first, then ack. If persistence fails the envelope stays
          // unacknowledged and Slack redelivers it; the idempotency key keeps
          // a redelivered event from being stored twice.
          if (env.type === "events_api") {
            await handleSlackEventWithIdentity(agent, identity, env.payload, {
              botToken,
              activeThreads,
              enableThinkingStatus,
            });
          }
          await ackEnvelope(ws, env.envelope_id);
        } catch (err) {
          console.error(
            "socket message handling error; envelope not acknowledged",
            describeUnknownError(err),
          );
        }
      });

      ws.addEventListener("close", (event) => {
        clearInterval(pollTimer);
        clearInterval(pingTimer);
        clearInterval(healthTimer);
        const close = describeSocketCloseEvent(event);
        console.error("ws closed", close);
        resolve({ didOpen, close });
      });

      ws.addEventListener("error", (event) => {
        console.error("ws error", describeSocketErrorEvent(event));
      });
    });
  };

  let reconnectAttempt = 0;
  while (true) {
    try {
      const closeInfo = await runSocketSession();
      reconnectAttempt = closeInfo.didOpen ? 0 : reconnectAttempt + 1;
      const baseDelayMs = Math.min(
        30_000,
        1_000 * 2 ** Math.min(reconnectAttempt, 5),
      );
      const delayMs = jitter(baseDelayMs, 0.25);
      console.error(
        `socket session ended; reconnecting in ${delayMs}ms`,
        closeInfo.close ?? {},
      );
      await sleep(delayMs);
    } catch (error) {
      reconnectAttempt += 1;
      const baseDelayMs = Math.min(
        30_000,
        1_000 * 2 ** Math.min(reconnectAttempt, 5),
      );
      const delayMs = jitter(baseDelayMs, 0.25);
      console.error(
        `socket session setup failed; reconnecting in ${delayMs}ms`,
        describeUnknownError(error),
      );
      await sleep(delayMs);
    }
  }
}

if (isMainModule()) {
  main().catch((err) => {
    console.error(err?.stack ?? String(err));
    process.exit(1);
  });
}
