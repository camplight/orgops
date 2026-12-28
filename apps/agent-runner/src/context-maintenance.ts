import { createHash } from "node:crypto";
import { generate } from "@orgops/llm";
import { recordLlmUsage } from "./billing";
import { listChannelEventsAfter } from "./channel-events";
import { getLatestContextBoundary } from "./context-boundary";
import type { Agent, Event } from "./types";

type ApiFetch = (path: string, init?: RequestInit) => Promise<Response>;

export const RECENT_MEMORY_WINDOW_MS = 600_000;
const MAX_EVENTS_PER_PROMPT = 120;
const MAX_CROSS_CHANNEL_INPUTS = 80;
const DEFAULT_CROSS_CHANNEL_CHUNK_MAX_CHARS = 12_000;
const DEFAULT_CROSS_CHANNEL_CHUNK_MAX_ITEMS = 3;
const DEFAULT_CROSS_CHANNEL_DELTA_FLUSH_CHARS = 8_000;
const DEFAULT_CROSS_CHANNEL_DELTA_FLUSH_CHUNKS = 10;
const DEFAULT_MEMORY_SUMMARY_MAX_CHARS = 24_000;
const DEFAULT_MEMORY_PROMPT_SUMMARY_MAX_CHARS = 16_000;
const MEMORY_CROSS_PROMPT_BASE_MAX_CHARS = 12_000;
const DEFAULT_MEMORY_EVENT_PAYLOAD_MAX_CHARS = 12_000;
const MEMORY_EVENT_STRING_KEEP_EACH = 1_000;

function clipMiddle(text: string, keepEach: number): string {
  if (keepEach <= 0 || text.length <= keepEach * 2 + 40) return text;
  const omitted = text.length - keepEach * 2;
  return `${text.slice(0, keepEach)}\n...[truncated ${omitted} chars]...\n${text.slice(-keepEach)}`;
}

function capPayloadStrings(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return clipMiddle(value, MEMORY_EVENT_STRING_KEEP_EACH);
  if (depth >= 8) return value;
  if (Array.isArray(value)) return value.map((entry) => capPayloadStrings(entry, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
        key,
        capPayloadStrings(entry, depth + 1),
      ]),
    );
  }
  return value;
}

function capEventPayload(payload: unknown): unknown {
  const maxChars = readPositiveIntEnv(
    process.env.ORGOPS_MEMORY_EVENT_PAYLOAD_MAX_CHARS,
    DEFAULT_MEMORY_EVENT_PAYLOAD_MAX_CHARS,
  );
  const capped = capPayloadStrings(payload ?? {});
  const serialized = JSON.stringify(capped);
  if (!serialized || serialized.length <= maxChars) return capped;
  return clipMiddle(serialized, Math.max(256, Math.floor(maxChars / 2)));
}

function normalizeTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 0;
}

function isMeaningfulEvent(event: Event): boolean {
  const excludedPrefixes = [
    "audit.",
    "telemetry.",
    "tool.",
    "process.",
    "voice.",
    "wrapper.",
    "agent.turn.",
    "agent.control.",
    "agent.context.",
    "agent.lifecycle.",
    "memory.",
    "scheduler.",
  ];
  if (excludedPrefixes.some((prefix) => event.type.startsWith(prefix))) return false;
  if (
    event.type === "noop" ||
    event.type === "channel.forked" ||
    event.type === "channel.split" ||
    event.type === "event.deadlettered" ||
    event.source === "system:scheduler"
  ) {
    return false;
  }
  const source = String(event.source ?? "");
  return (
    event.type === "channel.merged" ||
    source.startsWith("human:") ||
    source.startsWith("agent:") ||
    (!source.startsWith("system:") && event.type.includes("."))
  );
}

function compactEvent(event: Event) {
  return {
    id: event.id,
    createdAt: normalizeTimestamp(event.createdAt),
    type: event.type,
    source: event.source,
    channelId: event.channelId,
    payload: capEventPayload(event.payload),
  };
}

function trimText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function readPositiveIntEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const MEMORY_SUMMARY_MAX_CHARS = readPositiveIntEnv(
  process.env.ORGOPS_MEMORY_SUMMARY_MAX_CHARS,
  DEFAULT_MEMORY_SUMMARY_MAX_CHARS,
);
const MEMORY_PROMPT_SUMMARY_MAX_CHARS = readPositiveIntEnv(
  process.env.ORGOPS_MEMORY_PROMPT_SUMMARY_MAX_CHARS,
  DEFAULT_MEMORY_PROMPT_SUMMARY_MAX_CHARS,
);

function clampSummaryText(text: string, maxChars: number): string {
  const normalized = trimText(text);
  if (normalized.length <= maxChars) return normalized;
  const omitted = normalized.length - maxChars;
  return `${normalized.slice(0, maxChars)}\n...[truncated ${omitted} chars]`;
}

type ChannelMemoryRecord = {
  agentName: string;
  channelId: string;
  summaryText: string;
  windowStartAt?: number;
  lastProcessedAt: number;
  lastProcessedEventId?: string;
  version: number;
  createdAt: number;
  updatedAt: number;
};

type CrossChannelWatermark = {
  version: number;
  lastProcessedAt: number;
  lastProcessedEventId?: string;
  boundaryId?: string;
  summaryHash: string;
};

type CrossChannelMemoryRecord = {
  agentName: string;
  summaryText: string;
  windowStartAt?: number;
  lastProcessedAt: number;
  lastProcessedEventId?: string;
  inputSignature?: string;
  channelWatermarks?: Record<string, CrossChannelWatermark>;
  pendingDeltaText?: string;
  pendingWatermarks?: Record<string, CrossChannelWatermark | null>;
  version: number;
  createdAt: number;
  updatedAt: number;
};

type ChannelMemoryMode = "recent" | "full";
type CrossMemoryMode = "recent" | "full";

async function channelIsOpenForMaintenance(
  apiFetch: ApiFetch,
  channelId: string,
): Promise<boolean> {
  const response = await apiFetch(`/api/channels/${encodeURIComponent(channelId)}`);
  if (response.status === 404) return false;
  if (!response.ok) {
    throw new Error(`Unable to read channel ${channelId} (${response.status})`);
  }
  const channel = (await response.json()) as { archivedAt?: number | null };
  return channel.archivedAt == null;
}

async function getChannelMemoryRecord(
  apiFetch: ApiFetch,
  mode: ChannelMemoryMode,
  agentName: string,
  channelId: string,
): Promise<ChannelMemoryRecord | null> {
  const query = new URLSearchParams();
  query.set("agentName", agentName);
  query.set("channelId", channelId);
  const response = await apiFetch(`/api/memory/channel/${mode}?${query.toString()}`);
  const payload = (await response.json()) as { record?: ChannelMemoryRecord | null };
  return payload.record ?? null;
}

async function listChannelMemoryRecords(
  apiFetch: ApiFetch,
  mode: ChannelMemoryMode,
  agentName: string,
  channelIds: string[],
): Promise<ChannelMemoryRecord[]> {
  const query = new URLSearchParams();
  query.set("agentName", agentName);
  if (channelIds.length > 0) {
    query.set("channelIds", channelIds.join(","));
  }
  const response = await apiFetch(`/api/memory/channel/${mode}?${query.toString()}`);
  const payload = (await response.json()) as { records?: ChannelMemoryRecord[] };
  return Array.isArray(payload.records) ? payload.records : [];
}

async function upsertChannelMemoryRecord(
  apiFetch: ApiFetch,
  mode: ChannelMemoryMode,
  record: {
    agentName: string;
    channelId: string;
    summaryText: string;
    windowStartAt?: number;
    lastProcessedAt: number;
    lastProcessedEventId?: string;
    expectedVersion?: number | null;
  },
): Promise<ChannelMemoryRecord> {
  const response = await apiFetch(`/api/memory/channel/${mode}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(record),
  });
  const payload = (await response.json()) as { record?: ChannelMemoryRecord | null };
  if (!payload.record) {
    throw new Error(`Unable to upsert channel ${mode} memory for ${record.channelId}`);
  }
  return payload.record;
}

function isVersionConflict(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  if (status === 409) return true;
  return error instanceof Error && error.message.includes("failed: 409");
}

/**
 * Background maintenance holds an optimistic version across a slow summarization
 * call, so an agent memory tool writing the same record mid-pass legitimately wins.
 * Losing the race is a no-op for this pass: keep whatever is stored now.
 */
async function upsertOrKeepNewer<T>(
  upsert: () => Promise<T>,
  reread: () => Promise<T | null>,
): Promise<T | null> {
  try {
    return await upsert();
  } catch (error) {
    if (!isVersionConflict(error)) throw error;
    return await reread();
  }
}

async function getCrossMemoryRecord(
  apiFetch: ApiFetch,
  mode: CrossMemoryMode,
  agentName: string,
): Promise<CrossChannelMemoryRecord | null> {
  const query = new URLSearchParams();
  query.set("agentName", agentName);
  const response = await apiFetch(`/api/memory/cross/${mode}?${query.toString()}`);
  const payload = (await response.json()) as { record?: CrossChannelMemoryRecord | null };
  return payload.record ?? null;
}

async function upsertCrossMemoryRecord(
  apiFetch: ApiFetch,
  mode: CrossMemoryMode,
  record: {
    agentName: string;
    summaryText: string;
    windowStartAt?: number;
    lastProcessedAt: number;
    lastProcessedEventId?: string;
    inputSignature: string;
    channelWatermarks?: Record<string, CrossChannelWatermark>;
    pendingDeltaText?: string;
    pendingWatermarks?: Record<string, CrossChannelWatermark | null>;
    expectedVersion?: number | null;
  },
): Promise<CrossChannelMemoryRecord> {
  const response = await apiFetch(`/api/memory/cross/${mode}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(record),
  });
  const payload = (await response.json()) as { record?: CrossChannelMemoryRecord | null };
  if (!payload.record) {
    throw new Error(`Unable to upsert cross-channel ${mode} memory`);
  }
  return payload.record;
}

export type MemorySummaryEmptyErrorDetails = {
  agentName: string;
  modelId: string;
  channelId?: string;
  purpose: string;
  maxTokens?: number;
  finishReason?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
};

export type MemorySummaryEmptyError = Error & {
  code: "MEMORY_SUMMARY_EMPTY";
  details: MemorySummaryEmptyErrorDetails;
};

export function createMemorySummaryEmptyError(
  details: MemorySummaryEmptyErrorDetails,
): MemorySummaryEmptyError {
  const outputTokens = details.outputTokens ?? 0;
  const reasoningTokens = details.reasoningTokens ?? 0;
  const finishReason = details.finishReason ?? "unknown";
  const maxTokensLabel = details.maxTokens ?? "unset";
  const reason =
    reasoningTokens > 0 && outputTokens > 0 && reasoningTokens >= outputTokens
      ? `after spending ${reasoningTokens}/${outputTokens} output tokens on reasoning`
      : `(outputTokens=${outputTokens}, reasoningTokens=${reasoningTokens})`;
  const error = new Error(
    `Memory summarization (${details.purpose}) for ${details.agentName} returned empty text ${reason} (maxTokens=${maxTokensLabel}, finishReason=${finishReason}).`,
  ) as MemorySummaryEmptyError;
  error.name = "MemorySummaryEmptyError";
  error.code = "MEMORY_SUMMARY_EMPTY";
  error.details = details;
  return error;
}

export function isMemorySummaryEmptyError(
  error: unknown,
): error is MemorySummaryEmptyError {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === "MEMORY_SUMMARY_EMPTY"
  );
}

function resolveMemorySummaryMaxTokens(): number | undefined {
  const parsed = Number(process.env.ORGOPS_MEMORY_SUMMARY_MAX_TOKENS);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function resolveCrossChannelChunkMaxChars(): number {
  const parsed = Number(process.env.ORGOPS_CROSS_CHANNEL_CHUNK_MAX_CHARS);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CROSS_CHANNEL_CHUNK_MAX_CHARS;
}

function resolveCrossChannelChunkMaxItems(): number {
  const parsed = Number(process.env.ORGOPS_CROSS_CHANNEL_CHUNK_MAX_ITEMS);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CROSS_CHANNEL_CHUNK_MAX_ITEMS;
}

function resolveCrossChannelDeltaFlushChars(): number {
  const parsed = Number(process.env.ORGOPS_CROSS_CHANNEL_DELTA_FLUSH_CHARS);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CROSS_CHANNEL_DELTA_FLUSH_CHARS;
}

function resolveCrossChannelDeltaFlushChunks(): number {
  const parsed = Number(process.env.ORGOPS_CROSS_CHANNEL_DELTA_FLUSH_CHUNKS);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? parsed
    : DEFAULT_CROSS_CHANNEL_DELTA_FLUSH_CHUNKS;
}

async function summarizeText(
  agent: Agent,
  env: Record<string, string>,
  apiFetch: ApiFetch,
  channelId: string | undefined,
  purpose: string,
  systemPrompt: string,
  userPrompt: string,
): Promise<string> {
  const maxTokens = resolveMemorySummaryMaxTokens();
  const result = await generate(
    agent.modelId,
    [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    {
      temperature: 0.2,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      openaiCompatibleReasoningEffort:
        agent.openaiCompatibleReasoningEffort ?? undefined,
      env,
    },
  );
  await recordLlmUsage(apiFetch, {
    channelId,
    agentName: agent.name,
    modelId: agent.modelId,
    runtime: "memory",
    purpose,
    usage: result.usage,
  });
  const text = trimText(result.text ?? "");
  if (!text) {
    throw createMemorySummaryEmptyError({
      agentName: agent.name,
      modelId: agent.modelId,
      ...(channelId ? { channelId } : {}),
      purpose,
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(result.finishReason ? { finishReason: result.finishReason } : {}),
      ...(result.usage?.inputTokens !== undefined
        ? { inputTokens: result.usage.inputTokens }
        : {}),
      ...(result.usage?.outputTokens !== undefined
        ? { outputTokens: result.usage.outputTokens }
        : {}),
      ...(result.usage?.reasoningTokens !== undefined
        ? { reasoningTokens: result.usage.reasoningTokens }
        : {}),
    });
  }
  return text;
}

function maxEventTimestamp(events: Event[]): number {
  return events.reduce(
    (max, event) => Math.max(max, normalizeTimestamp(event.createdAt)),
    0,
  );
}

function getLastEventId(events: Event[]): string | undefined {
  if (events.length === 0) return undefined;
  return events[events.length - 1]?.id;
}

function isCurrentlyDeliverable(event: Event, now: number): boolean {
  return !event.deliverAt || event.deliverAt <= now;
}

/**
 * Summaries may only claim contiguous createdAt coverage. Skipping a not-yet-due
 * event and watermarking a later due event would permanently hide the skipped
 * event from both memory refreshes and prompt "events after coverage" queries.
 */
function contiguousDeliverablePrefix(events: Event[], now: number): Event[] {
  const ordered = events
    .slice()
    .sort((left, right) => (left.createdAt ?? 0) - (right.createdAt ?? 0));
  const prefix: Event[] = [];
  for (const event of ordered) {
    if (!isCurrentlyDeliverable(event, now)) break;
    prefix.push(event);
  }
  return prefix;
}

type RecentWindowCacheEntry = {
  version: number;
  updatedAt: number;
  lastProcessedAt: number;
  lastProcessedEventId?: string;
  boundaryEventId?: string;
  signature: string;
};

const recentWindowCache = new Map<string, RecentWindowCacheEntry>();

function buildRecentWindowSignature(events: Event[]): string {
  const hash = createHash("sha256");
  for (const event of events) {
    hash.update(event.id);
    hash.update(":");
    hash.update(String(normalizeTimestamp(event.createdAt)));
    hash.update("\n");
  }
  return hash.digest("hex");
}

export async function refreshChannelRecentMemory(input: {
  agent: Agent;
  channelId: string;
  apiFetch: ApiFetch;
  getEnv: () => Promise<Record<string, string>>;
}): Promise<ChannelMemoryRecord | null> {
  if (!(await channelIsOpenForMaintenance(input.apiFetch, input.channelId))) return null;
  const now = Date.now();
  const windowStartAt = now - RECENT_MEMORY_WINDOW_MS;
  const cacheKey = `${input.agent.name}::${input.channelId}`;
  const [storedExisting, boundary] = await Promise.all([
    getChannelMemoryRecord(
      input.apiFetch,
      "recent",
      input.agent.name,
      input.channelId,
    ),
    getLatestContextBoundary(input.apiFetch, input.agent.name, input.channelId),
  ]);
  const existing =
    storedExisting &&
    normalizeTimestamp(storedExisting.lastProcessedAt) >=
      normalizeTimestamp(boundary?.cutoffAt)
      ? storedExisting
      : null;
  const events = await listChannelEventsAfter(
    input.apiFetch,
    input.channelId,
    Math.max(0, windowStartAt - 1, normalizeTimestamp(boundary?.cutoffAt)),
  );
  const meaningfulEvents = contiguousDeliverablePrefix(events, now).filter(
    isMeaningfulEvent,
  );
  if (meaningfulEvents.length === 0) {
    recentWindowCache.delete(cacheKey);
    if (
      existing &&
      !trimText(existing.summaryText) &&
      normalizeTimestamp(existing.lastProcessedAt) === 0
    ) {
      return existing;
    }
    const currentBoundary = await getLatestContextBoundary(
      input.apiFetch,
      input.agent.name,
      input.channelId,
    );
    if (currentBoundary?.eventId !== boundary?.eventId) {
      return getChannelMemoryRecord(
        input.apiFetch,
        "recent",
        input.agent.name,
        input.channelId,
      );
    }
    return upsertOrKeepNewer(
      () => upsertChannelMemoryRecord(input.apiFetch, "recent", {
        agentName: input.agent.name,
        channelId: input.channelId,
        summaryText: "",
        windowStartAt,
        lastProcessedAt: 0,
        expectedVersion: storedExisting?.version ?? null,
      }),
      () => getChannelMemoryRecord(input.apiFetch, "recent", input.agent.name, input.channelId),
    );
  }
  const windowSignature = buildRecentWindowSignature(meaningfulEvents);
  const cached = recentWindowCache.get(cacheKey);
  if (
    existing &&
    trimText(existing.summaryText) &&
    cached &&
    cached.signature === windowSignature &&
    cached.version === existing.version &&
    cached.updatedAt === existing.updatedAt &&
    cached.lastProcessedAt === normalizeTimestamp(existing.lastProcessedAt) &&
    (cached.lastProcessedEventId ?? "") === (existing.lastProcessedEventId ?? "") &&
    (cached.boundaryEventId ?? "") === (boundary?.eventId ?? "")
  ) {
    return existing;
  }
  let summaryText = "";
  let processedEvents: Event[] = [];
  for (const chunk of chunkEvents(meaningfulEvents, MAX_EVENTS_PER_PROMPT)) {
    const summary = await summarizeText(
      input.agent,
      await input.getEnv(),
      input.apiFetch,
      input.channelId,
      "memory.channel.recent",
      "You summarize only the supplied current 10-minute channel window. Keep it concise, factual, and action-oriented. Return plain text only.",
      [
        "Produce a current-window channel summary for agent execution context.",
        "- Include active tasks, decisions, blockers, and unresolved questions.",
        "- Do not preserve facts merely because they appeared in an older recent summary.",
        "",
        `Agent: ${input.agent.name}`,
        `Channel: ${input.channelId}`,
        `WindowStartAt: ${windowStartAt}`,
        summaryText ? `Current summary built in this pass:\n${summaryText}` : "Current summary: <none>",
        "",
        "Next meaningful events (ordered):",
        JSON.stringify(chunk.map(compactEvent), null, 2),
      ].join("\n"),
    );
    summaryText = clampSummaryText(summary, MEMORY_SUMMARY_MAX_CHARS);
    processedEvents = processedEvents.concat(chunk);
  }
  const currentBoundary = await getLatestContextBoundary(
    input.apiFetch,
    input.agent.name,
    input.channelId,
  );
  if (currentBoundary?.eventId !== boundary?.eventId) {
    return getChannelMemoryRecord(
      input.apiFetch,
      "recent",
      input.agent.name,
      input.channelId,
    );
  }
  const processedAt = maxEventTimestamp(processedEvents);
  const processedEventId = getLastEventId(processedEvents);
  const saved = await upsertOrKeepNewer(
    () =>
      upsertChannelMemoryRecord(input.apiFetch, "recent", {
        agentName: input.agent.name,
        channelId: input.channelId,
        summaryText,
        windowStartAt,
        lastProcessedAt: processedAt,
        ...(processedEventId
          ? { lastProcessedEventId: processedEventId }
          : {}),
        expectedVersion: storedExisting?.version ?? null,
      }),
    () =>
      getChannelMemoryRecord(input.apiFetch, "recent", input.agent.name, input.channelId),
  );
  if (
    saved &&
    trimText(saved.summaryText) &&
    normalizeTimestamp(saved.lastProcessedAt) === processedAt &&
    (saved.lastProcessedEventId ?? "") === (processedEventId ?? "")
  ) {
    recentWindowCache.set(cacheKey, {
      version: saved.version,
      updatedAt: saved.updatedAt,
      lastProcessedAt: normalizeTimestamp(saved.lastProcessedAt),
      lastProcessedEventId: saved.lastProcessedEventId,
      boundaryEventId: boundary?.eventId,
      signature: windowSignature,
    });
  }
  return saved;
}

function chunkEvents<T>(items: T[], chunkSize: number): T[][] {
  if (items.length === 0) return [];
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += chunkSize) {
    chunks.push(items.slice(index, index + chunkSize));
  }
  return chunks;
}

export async function refreshChannelFullMemory(input: {
  agent: Agent;
  channelId: string;
  apiFetch: ApiFetch;
  getEnv: () => Promise<Record<string, string>>;
}): Promise<ChannelMemoryRecord | null> {
  if (!(await channelIsOpenForMaintenance(input.apiFetch, input.channelId))) return null;
  const [storedExisting, boundary] = await Promise.all([
    getChannelMemoryRecord(
      input.apiFetch,
      "full",
      input.agent.name,
      input.channelId,
    ),
    getLatestContextBoundary(input.apiFetch, input.agent.name, input.channelId),
  ]);
  const existing =
    storedExisting &&
    normalizeTimestamp(storedExisting.lastProcessedAt) >=
      normalizeTimestamp(boundary?.cutoffAt)
      ? storedExisting
      : null;
  const after = Math.max(
    normalizeTimestamp(existing?.lastProcessedAt),
    normalizeTimestamp(boundary?.cutoffAt),
  );
  const newEvents = await listChannelEventsAfter(
    input.apiFetch,
    input.channelId,
    after > 0 ? after : undefined,
  );
  const now = Date.now();
  const meaningfulNewEvents = contiguousDeliverablePrefix(newEvents, now).filter(
    isMeaningfulEvent,
  );
  if (meaningfulNewEvents.length === 0) {
    if (existing) return existing;
    const currentBoundary = await getLatestContextBoundary(
      input.apiFetch,
      input.agent.name,
      input.channelId,
    );
    if (currentBoundary?.eventId !== boundary?.eventId) {
      return getChannelMemoryRecord(
        input.apiFetch,
        "full",
        input.agent.name,
        input.channelId,
      );
    }
    return await upsertOrKeepNewer(
      () =>
        upsertChannelMemoryRecord(input.apiFetch, "full", {
          agentName: input.agent.name,
          channelId: input.channelId,
          summaryText:
            boundary?.kind === "compact" ? boundary.summary ?? "" : "",
          lastProcessedAt: after,
          ...(boundary?.cutoffEventId || boundary?.eventId
            ? { lastProcessedEventId: boundary.cutoffEventId ?? boundary.eventId }
            : {}),
          expectedVersion: storedExisting?.version ?? null,
        }),
      () =>
        getChannelMemoryRecord(
          input.apiFetch,
          "full",
          input.agent.name,
          input.channelId,
        ),
    );
  }
  const chunks = chunkEvents(meaningfulNewEvents, MAX_EVENTS_PER_PROMPT);
  let summaryText = clampSummaryText(
    existing?.summaryText ??
      (boundary?.kind === "compact" ? boundary.summary ?? "" : ""),
    MEMORY_SUMMARY_MAX_CHARS,
  );
  const processedEvents: Event[] = [];
  for (const chunk of chunks) {
    const nextSummary = await summarizeText(
      input.agent,
      await input.getEnv(),
      input.apiFetch,
      input.channelId,
      "memory.channel.full",
      "You maintain a full rolling channel memory for execution context. Keep it concise, durable, and strictly factual. Return plain text only.",
      [
        "Update this full channel memory using existing memory + new events.",
        "- Keep long-term context useful for future execution turns.",
        "- Prefer durable decisions, constraints, active plans, and unresolved follow-ups.",
        "- Remove stale or superseded points when new events invalidate them.",
        "",
        `Agent: ${input.agent.name}`,
        `Channel: ${input.channelId}`,
        "",
        summaryText
          ? `Existing full memory:\n${summaryText}`
          : "Existing full memory: <none>",
        "",
        "New meaningful events to merge:",
        JSON.stringify(chunk.map(compactEvent), null, 2),
      ].join("\n"),
    );
    summaryText = clampSummaryText(nextSummary, MEMORY_SUMMARY_MAX_CHARS);
    processedEvents.push(...chunk);
  }
  if (processedEvents.length === 0) return existing;
  const nextLastProcessedAt = Math.max(
    maxEventTimestamp(processedEvents),
    normalizeTimestamp(existing?.lastProcessedAt),
    normalizeTimestamp(boundary?.cutoffAt),
  );
  const currentBoundary = await getLatestContextBoundary(
    input.apiFetch,
    input.agent.name,
    input.channelId,
  );
  if (currentBoundary?.eventId !== boundary?.eventId) {
    return getChannelMemoryRecord(
      input.apiFetch,
      "full",
      input.agent.name,
      input.channelId,
    );
  }
  return await upsertOrKeepNewer(
    () =>
      upsertChannelMemoryRecord(input.apiFetch, "full", {
        agentName: input.agent.name,
        channelId: input.channelId,
        summaryText,
        lastProcessedAt: nextLastProcessedAt,
        ...(getLastEventId(processedEvents)
          ? { lastProcessedEventId: getLastEventId(processedEvents) }
          : {}),
        expectedVersion: storedExisting?.version ?? null,
      }),
    () => getChannelMemoryRecord(input.apiFetch, "full", input.agent.name, input.channelId),
  );
}

type CrossChannelChangeItem =
  | {
      channelId: string;
      status: "updated";
      record: ChannelMemoryRecord;
      watermark: CrossChannelWatermark;
    }
  | {
      channelId: string;
      status: "removed_or_cleared";
      watermark: null;
    };

function hashSummaryText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function buildChannelWatermark(
  record: ChannelMemoryRecord,
  boundaryId?: string,
): CrossChannelWatermark {
  const normalizedBoundary = trimText(boundaryId ?? "");
  const lastEventId = trimText(record.lastProcessedEventId ?? "");
  return {
    version: normalizeTimestamp(record.version),
    lastProcessedAt: normalizeTimestamp(record.lastProcessedAt),
    ...(lastEventId ? { lastProcessedEventId: lastEventId } : {}),
    ...(normalizedBoundary ? { boundaryId: normalizedBoundary } : {}),
    summaryHash: hashSummaryText(record.summaryText ?? ""),
  };
}

function parseSingleWatermark(value: unknown): CrossChannelWatermark | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const summaryHash = typeof raw.summaryHash === "string" ? raw.summaryHash.trim() : "";
  if (!summaryHash) return null;
  const lastEventId =
    typeof raw.lastProcessedEventId === "string" ? raw.lastProcessedEventId.trim() : "";
  const boundaryId =
    typeof raw.boundaryId === "string" ? raw.boundaryId.trim() : "";
  return {
    version: normalizeTimestamp(raw.version),
    lastProcessedAt: normalizeTimestamp(raw.lastProcessedAt),
    ...(lastEventId ? { lastProcessedEventId: lastEventId } : {}),
    ...(boundaryId ? { boundaryId } : {}),
    summaryHash,
  };
}

function normalizeChannelWatermarks(
  raw: unknown,
): Record<string, CrossChannelWatermark> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, CrossChannelWatermark> = {};
  for (const [channelId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!channelId) continue;
    const parsed = parseSingleWatermark(value);
    if (parsed) result[channelId] = parsed;
  }
  return result;
}

function normalizePendingWatermarks(
  raw: unknown,
): Record<string, CrossChannelWatermark | null> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const result: Record<string, CrossChannelWatermark | null> = {};
  for (const [channelId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!channelId) continue;
    if (value === null) {
      result[channelId] = null;
      continue;
    }
    const parsed = parseSingleWatermark(value);
    if (parsed) result[channelId] = parsed;
  }
  return result;
}

function watermarksEqual(
  left: CrossChannelWatermark | null | undefined,
  right: CrossChannelWatermark | null | undefined,
): boolean {
  if (!left || !right) return !left && !right;
  return (
    left.version === right.version &&
    left.lastProcessedAt === right.lastProcessedAt &&
    (left.lastProcessedEventId ?? "") === (right.lastProcessedEventId ?? "") &&
    (left.boundaryId ?? "") === (right.boundaryId ?? "") &&
    left.summaryHash === right.summaryHash
  );
}

function applyPendingWatermarks(
  committed: Record<string, CrossChannelWatermark>,
  pending: Record<string, CrossChannelWatermark | null>,
): Record<string, CrossChannelWatermark> {
  const merged: Record<string, CrossChannelWatermark> = { ...committed };
  for (const [channelId, watermark] of Object.entries(pending)) {
    if (watermark === null) {
      delete merged[channelId];
    } else {
      merged[channelId] = watermark;
    }
  }
  return merged;
}

function buildPartialCrossSignature(
  committed: Record<string, CrossChannelWatermark>,
  pending: Record<string, CrossChannelWatermark | null>,
): string {
  const sortObj = <T>(obj: Record<string, T>) =>
    Object.keys(obj)
      .sort()
      .map((key) => [key, obj[key]]);
  const hash = createHash("sha256")
    .update(JSON.stringify({ committed: sortObj(committed), pending: sortObj(pending) }))
    .digest("hex");
  return `in-progress:${hash}`;
}

function compactChannelMemoryInput(record: ChannelMemoryRecord) {
  return {
    channelId: record.channelId,
    summaryText: clampSummaryText(record.summaryText, MEMORY_PROMPT_SUMMARY_MAX_CHARS),
    lastProcessedAt: normalizeTimestamp(record.lastProcessedAt),
    updatedAt: normalizeTimestamp(record.updatedAt),
  };
}

function compactCrossChannelChangeInput(change: CrossChannelChangeItem) {
  if (change.status === "removed_or_cleared") {
    return {
      channelId: change.channelId,
      status: "removed_or_cleared",
    };
  }
  return {
    channelId: change.channelId,
    status: "updated",
    summaryText: clampSummaryText(
      change.record.summaryText,
      MEMORY_PROMPT_SUMMARY_MAX_CHARS,
    ),
    lastProcessedAt: normalizeTimestamp(change.record.lastProcessedAt),
    updatedAt: normalizeTimestamp(change.record.updatedAt),
  };
}

function chunkCrossChannelInputs(
  records: ChannelMemoryRecord[],
  maxItems: number,
  maxChars: number,
): ChannelMemoryRecord[][] {
  if (records.length === 0) return [];
  const chunks: ChannelMemoryRecord[][] = [];
  let current: ChannelMemoryRecord[] = [];
  let currentChars = 0;
  for (const record of records) {
    const itemChars = JSON.stringify(compactChannelMemoryInput(record)).length;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentChars + itemChars > maxChars)
    ) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(record);
    currentChars += itemChars;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function chunkCrossChannelChanges(
  changes: CrossChannelChangeItem[],
  maxItems: number,
  maxChars: number,
): CrossChannelChangeItem[][] {
  if (changes.length === 0) return [];
  const chunks: CrossChannelChangeItem[][] = [];
  let current: CrossChannelChangeItem[] = [];
  let currentChars = 0;
  for (const change of changes) {
    const itemChars = JSON.stringify(compactCrossChannelChangeInput(change)).length;
    if (
      current.length > 0 &&
      (current.length >= maxItems || currentChars + itemChars > maxChars)
    ) {
      chunks.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(change);
    currentChars += itemChars;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function buildCrossInputSignature(
  mode: CrossMemoryMode,
  channelIds: string[],
  records: ChannelMemoryRecord[],
  boundarySignature: string,
): string {
  const byChannel = new Map(records.map((record) => [record.channelId, record]));
  const canonical = [...new Set(channelIds)]
    .sort()
    .map((channelId) => {
      const record = byChannel.get(channelId);
      return {
        channelId,
        version: record?.version ?? 0,
        lastProcessedAt: record?.lastProcessedAt ?? 0,
        lastProcessedEventId: record?.lastProcessedEventId ?? "",
        summaryHash: hashSummaryText(record?.summaryText ?? ""),
      };
    });
  return createHash("sha256")
    .update(JSON.stringify({ mode, boundarySignature, channels: canonical }))
    .digest("hex");
}

async function getContextBoundaryState(
  apiFetch: ApiFetch,
  agentName: string,
  channelIds: string[],
): Promise<{ boundaryByChannel: Map<string, string>; signature: string }> {
  const uniqueSorted = [...new Set(channelIds)].sort();
  const boundaryByChannel = new Map<string, string>();
  const entries = await Promise.all(
    uniqueSorted.map(async (channelId) => {
      const boundary = await getLatestContextBoundary(
        apiFetch,
        agentName,
        channelId,
      );
      const boundaryId = boundary?.eventId ?? "";
      boundaryByChannel.set(channelId, boundaryId);
      return `${channelId}:${boundaryId}`;
    }),
  );
  return { boundaryByChannel, signature: entries.join("|") };
}

function computeCrossChannelChanges(
  channelIds: string[],
  usable: ChannelMemoryRecord[],
  boundaryByChannel: Map<string, string>,
  committed: Record<string, CrossChannelWatermark>,
  pending: Record<string, CrossChannelWatermark | null>,
): CrossChannelChangeItem[] {
  const effective = applyPendingWatermarks(committed, pending);
  const usableByChannel = new Map(usable.map((record) => [record.channelId, record]));
  const uniqueSorted = [...new Set(channelIds)].sort();
  const uniqueSet = new Set(uniqueSorted);
  const changes: CrossChannelChangeItem[] = [];
  for (const channelId of uniqueSorted) {
    const record = usableByChannel.get(channelId);
    if (record) {
      const currentWatermark = buildChannelWatermark(
        record,
        boundaryByChannel.get(channelId),
      );
      if (!watermarksEqual(effective[channelId], currentWatermark)) {
        changes.push({
          channelId,
          status: "updated",
          record,
          watermark: currentWatermark,
        });
      }
    } else if (effective[channelId]) {
      changes.push({
        channelId,
        status: "removed_or_cleared",
        watermark: null,
      });
    }
  }
  for (const channelId of Object.keys(effective).sort()) {
    if (!uniqueSet.has(channelId)) {
      changes.push({
        channelId,
        status: "removed_or_cleared",
        watermark: null,
      });
    }
  }
  return changes;
}

function seedLegacyWatermarksIfNeeded(
  existing: CrossChannelMemoryRecord | null,
  usable: ChannelMemoryRecord[],
  boundaryByChannel: Map<string, string>,
  committed: Record<string, CrossChannelWatermark>,
  pending: Record<string, CrossChannelWatermark | null>,
): Record<string, CrossChannelWatermark> {
  if (
    !existing ||
    trimText(existing.summaryText).length === 0 ||
    Object.keys(committed).length > 0 ||
    Object.keys(pending).length > 0 ||
    trimText(existing.pendingDeltaText ?? "").length > 0
  ) {
    return committed;
  }
  const existingUpdatedAt = normalizeTimestamp(existing.updatedAt);
  if (existingUpdatedAt <= 0) return committed;
  const seeded: Record<string, CrossChannelWatermark> = {};
  for (const record of usable) {
    const recordUpdatedAt = normalizeTimestamp(record.updatedAt);
    if (recordUpdatedAt > 0 && recordUpdatedAt <= existingUpdatedAt) {
      seeded[record.channelId] = buildChannelWatermark(
        record,
        boundaryByChannel.get(record.channelId),
      );
    }
  }
  return seeded;
}

async function refreshCrossChannelRecentMemoryImpl(input: {
  agent: Agent;
  channelIds: string[];
  apiFetch: ApiFetch;
  getEnv: () => Promise<Record<string, string>>;
}): Promise<CrossChannelMemoryRecord | null> {
  const { signature: boundarySignature } = await getContextBoundaryState(
    input.apiFetch,
    input.agent.name,
    input.channelIds,
  );
  const existing = await getCrossMemoryRecord(input.apiFetch, "recent", input.agent.name);
  const channelMemories = await listChannelMemoryRecords(
    input.apiFetch,
    "recent",
    input.agent.name,
    input.channelIds,
  );
  const inputSignature = buildCrossInputSignature(
    "recent",
    input.channelIds,
    channelMemories,
    boundarySignature,
  );
  const usable = channelMemories.filter((record) => trimText(record.summaryText).length > 0);
  const maxProcessedAt = usable.reduce(
    (max, record) => Math.max(max, normalizeTimestamp(record.lastProcessedAt)),
    0,
  );
  if (existing && existing.inputSignature === inputSignature) {
    return existing;
  }
  if (usable.length === 0) {
    const { signature: currentBoundarySignature } = await getContextBoundaryState(
      input.apiFetch,
      input.agent.name,
      input.channelIds,
    );
    const currentChannelMemories = await listChannelMemoryRecords(
      input.apiFetch,
      "recent",
      input.agent.name,
      input.channelIds,
    );
    const currentInputSignature = buildCrossInputSignature(
      "recent",
      input.channelIds,
      currentChannelMemories,
      currentBoundarySignature,
    );
    if (currentInputSignature !== inputSignature) {
      return getCrossMemoryRecord(input.apiFetch, "recent", input.agent.name);
    }
    return await upsertOrKeepNewer(
      () =>
        upsertCrossMemoryRecord(input.apiFetch, "recent", {
          agentName: input.agent.name,
          summaryText: "",
          windowStartAt: Date.now() - RECENT_MEMORY_WINDOW_MS,
          lastProcessedAt: maxProcessedAt,
          inputSignature,
          expectedVersion: existing?.version ?? null,
        }),
      () => getCrossMemoryRecord(input.apiFetch, "recent", input.agent.name),
    );
  }
  let finalSummary = "";
  for (const chunk of chunkCrossChannelInputs(
    usable,
    MAX_CROSS_CHANNEL_INPUTS,
    resolveCrossChannelChunkMaxChars(),
  )) {
    const summaryText = await summarizeText(
      input.agent,
      await input.getEnv(),
      input.apiFetch,
      undefined,
      "memory.cross.recent",
      "You summarize only the supplied current cross-channel window. Keep it concise and strictly factual. Return plain text only.",
      [
        "Produce a single concise cross-channel summary for the latest 10-minute context.",
        "- Synthesize overlaps and dependencies across channels.",
        "- Highlight blockers, assignments, pending follow-ups, and open decisions.",
        "",
        `Agent: ${input.agent.name}`,
        finalSummary
          ? `Summary built so far:\n${finalSummary}`
          : "Summary built so far: <none>",
        "",
        "Next per-channel memory inputs:",
        JSON.stringify(chunk.map(compactChannelMemoryInput), null, 2),
      ].join("\n"),
    );
    finalSummary = clampSummaryText(summaryText, MEMORY_SUMMARY_MAX_CHARS);
  }
  const { signature: currentBoundarySignature } = await getContextBoundaryState(
    input.apiFetch,
    input.agent.name,
    input.channelIds,
  );
  const currentChannelMemories = await listChannelMemoryRecords(
    input.apiFetch,
    "recent",
    input.agent.name,
    input.channelIds,
  );
  const currentInputSignature = buildCrossInputSignature(
    "recent",
    input.channelIds,
    currentChannelMemories,
    currentBoundarySignature,
  );
  if (currentInputSignature !== inputSignature) {
    return getCrossMemoryRecord(input.apiFetch, "recent", input.agent.name);
  }
  return await upsertOrKeepNewer(
    () =>
      upsertCrossMemoryRecord(input.apiFetch, "recent", {
        agentName: input.agent.name,
        summaryText: finalSummary,
        windowStartAt: Date.now() - RECENT_MEMORY_WINDOW_MS,
        lastProcessedAt: maxProcessedAt,
        inputSignature,
        ...(usable[usable.length - 1]?.lastProcessedEventId
          ? { lastProcessedEventId: usable[usable.length - 1]?.lastProcessedEventId }
          : {}),
        expectedVersion: existing?.version ?? null,
      }),
    () => getCrossMemoryRecord(input.apiFetch, "recent", input.agent.name),
  );
}

async function refreshCrossChannelFullMemoryImpl(input: {
  agent: Agent;
  channelIds: string[];
  apiFetch: ApiFetch;
  getEnv: () => Promise<Record<string, string>>;
}): Promise<CrossChannelMemoryRecord | null> {
  const { boundaryByChannel, signature: boundarySignature } =
    await getContextBoundaryState(
      input.apiFetch,
      input.agent.name,
      input.channelIds,
    );
  const existing = await getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
  const channelMemories = await listChannelMemoryRecords(
    input.apiFetch,
    "full",
    input.agent.name,
    input.channelIds,
  );
  const inputSignature = buildCrossInputSignature(
    "full",
    input.channelIds,
    channelMemories,
    boundarySignature,
  );
  const usable = channelMemories.filter((record) => trimText(record.summaryText).length > 0);
  const maxProcessedAt = usable.reduce(
    (max, record) => Math.max(max, normalizeTimestamp(record.lastProcessedAt)),
    0,
  );
  const lastEventId = usable[usable.length - 1]?.lastProcessedEventId;
  let pendingDeltaText = clampSummaryText(
    existing?.pendingDeltaText ?? "",
    MEMORY_SUMMARY_MAX_CHARS,
  );
  let pendingWatermarks = normalizePendingWatermarks(existing?.pendingWatermarks);
  let committedWatermarks = normalizeChannelWatermarks(existing?.channelWatermarks);
  const hasPendingState =
    pendingDeltaText.length > 0 || Object.keys(pendingWatermarks).length > 0;

  if (existing && existing.inputSignature === inputSignature && !hasPendingState) {
    return existing;
  }

  if (usable.length === 0) {
    const { signature: currentBoundarySignature } = await getContextBoundaryState(
      input.apiFetch,
      input.agent.name,
      input.channelIds,
    );
    const currentChannelMemories = await listChannelMemoryRecords(
      input.apiFetch,
      "full",
      input.agent.name,
      input.channelIds,
    );
    const currentInputSignature = buildCrossInputSignature(
      "full",
      input.channelIds,
      currentChannelMemories,
      currentBoundarySignature,
    );
    if (currentInputSignature !== inputSignature) {
      return getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
    }
    return await upsertOrKeepNewer(
      () =>
        upsertCrossMemoryRecord(input.apiFetch, "full", {
          agentName: input.agent.name,
          summaryText: "",
          lastProcessedAt: maxProcessedAt,
          inputSignature,
          channelWatermarks: {},
          pendingDeltaText: "",
          pendingWatermarks: {},
          expectedVersion: existing?.version ?? null,
        }),
      () => getCrossMemoryRecord(input.apiFetch, "full", input.agent.name),
    );
  }

  committedWatermarks = seedLegacyWatermarksIfNeeded(
    existing,
    usable,
    boundaryByChannel,
    committedWatermarks,
    pendingWatermarks,
  );
  let baseSummary = clampSummaryText(
    existing?.summaryText ?? "",
    MEMORY_SUMMARY_MAX_CHARS,
  );
  let currentRecord = existing;

  const changes = computeCrossChannelChanges(
    input.channelIds,
    usable,
    boundaryByChannel,
    committedWatermarks,
    pendingWatermarks,
  );

  const inspectCurrentState = async (
    nextCommitted: Record<string, CrossChannelWatermark>,
    processedChannelIds?: Set<string>,
  ): Promise<{ signature: string; processedChannelStale: boolean }> => {
    const {
      boundaryByChannel: currentBoundaryByChannel,
      signature: currentBoundarySignature,
    } = await getContextBoundaryState(
      input.apiFetch,
      input.agent.name,
      input.channelIds,
    );
    const currentChannelMemories = await listChannelMemoryRecords(
      input.apiFetch,
      "full",
      input.agent.name,
      input.channelIds,
    );
    const currentInputSignature = buildCrossInputSignature(
      "full",
      input.channelIds,
      currentChannelMemories,
      currentBoundarySignature,
    );
    if (currentInputSignature === inputSignature) {
      return { signature: inputSignature, processedChannelStale: false };
    }
    let processedChannelStale = false;
    if (processedChannelIds && processedChannelIds.size > 0) {
      const currentUsableByChannel = new Map(
        currentChannelMemories
          .filter((record) => trimText(record.summaryText).length > 0)
          .map((record) => [record.channelId, record]),
      );
      for (const channelId of processedChannelIds) {
        const expectedWatermark = nextCommitted[channelId] ?? null;
        const currentRec = currentUsableByChannel.get(channelId);
        const currentWatermark = currentRec
          ? buildChannelWatermark(
              currentRec,
              currentBoundaryByChannel.get(channelId),
            )
          : null;
        if (!watermarksEqual(expectedWatermark, currentWatermark)) {
          processedChannelStale = true;
          break;
        }
      }
    }
    return {
      signature: buildPartialCrossSignature(nextCommitted, {}),
      processedChannelStale,
    };
  };

  const reconcileDeltaIntoBase = async (
    currentBase: string,
    delta: string,
  ): Promise<string> => {
    const reconciled = await summarizeText(
      input.agent,
      await input.getEnv(),
      input.apiFetch,
      undefined,
      "memory.cross.full",
      "You reconcile a concise, durable, strictly factual full cross-channel memory for agent execution. Keep it compact (target <= 1,500 words). Return plain text only.",
      [
        "Merge the pending cross-channel delta into the previous committed cross-channel memory.",
        "- Keep durable cross-channel overlaps, dependencies, blockers, assignments, pending follow-ups, and open decisions.",
        "- Update or remove facts superseded by newer channel updates or removed/cleared channels.",
        "- Do not copy verbose single-channel logs verbatim; stay concise and structured.",
        "",
        `Agent: ${input.agent.name}`,
        currentBase
          ? `Previous committed cross-channel memory:\n${clampSummaryText(currentBase, MEMORY_CROSS_PROMPT_BASE_MAX_CHARS)}`
          : "Previous committed cross-channel memory: <none>",
        "",
        `Pending cross-channel delta to reconcile:\n${clampSummaryText(delta, MEMORY_CROSS_PROMPT_BASE_MAX_CHARS)}`,
      ].join("\n"),
    );
    return clampSummaryText(reconciled, MEMORY_SUMMARY_MAX_CHARS);
  };

  const persistCheckpoint = async (params: {
    summaryText: string;
    channelWatermarks: Record<string, CrossChannelWatermark>;
    pendingDeltaText: string;
    pendingWatermarks: Record<string, CrossChannelWatermark | null>;
    signature: string;
  }): Promise<CrossChannelMemoryRecord | null> => {
    try {
      const saved = await upsertCrossMemoryRecord(input.apiFetch, "full", {
        agentName: input.agent.name,
        summaryText: params.summaryText,
        lastProcessedAt: Math.max(
          maxProcessedAt,
          normalizeTimestamp(currentRecord?.lastProcessedAt),
        ),
        ...(lastEventId ? { lastProcessedEventId: lastEventId } : {}),
        inputSignature: params.signature,
        channelWatermarks: params.channelWatermarks,
        pendingDeltaText: params.pendingDeltaText,
        pendingWatermarks: params.pendingWatermarks,
        expectedVersion: currentRecord?.version ?? null,
      });
      currentRecord = saved;
      return saved;
    } catch (error) {
      if (!isVersionConflict(error)) throw error;
      return null;
    }
  };

  if (changes.length === 0) {
    if (!hasPendingState) {
      const { signature: finalSig } = await inspectCurrentState(committedWatermarks);
      const saved = await persistCheckpoint({
        summaryText: baseSummary,
        channelWatermarks: committedWatermarks,
        pendingDeltaText: "",
        pendingWatermarks: {},
        signature: finalSig,
      });
      return saved ?? getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
    }
    const nextSummary = pendingDeltaText
      ? await reconcileDeltaIntoBase(baseSummary, pendingDeltaText)
      : baseSummary;
    const nextCommitted = applyPendingWatermarks(committedWatermarks, pendingWatermarks);
    const { signature: finalSig } = await inspectCurrentState(nextCommitted);
    const saved = await persistCheckpoint({
      summaryText: nextSummary,
      channelWatermarks: nextCommitted,
      pendingDeltaText: "",
      pendingWatermarks: {},
      signature: finalSig,
    });
    return saved ?? getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
  }

  const chunks = chunkCrossChannelChanges(
    changes,
    resolveCrossChannelChunkMaxItems(),
    resolveCrossChannelChunkMaxChars(),
  );

  // Fast path: steady state with no pending delta and all changes fitting in 1 small chunk.
  if (!hasPendingState && chunks.length === 1) {
    const onlyChunk = chunks[0]!;
    const summaryText = await summarizeText(
      input.agent,
      await input.getEnv(),
      input.apiFetch,
      undefined,
      "memory.cross.full",
      "You maintain a concise, durable, strictly factual full cross-channel memory for agent execution. Keep it compact (target <= 1,500 words). Return plain text only.",
      [
        "Update the full cross-channel memory using the previous committed memory plus only the changed channel updates below.",
        "- Keep durable cross-channel overlaps, dependencies, blockers, assignments, pending follow-ups, and open decisions.",
        "- Update or remove facts superseded by newer channel updates or channels marked removed_or_cleared.",
        "- Do not copy verbose per-channel logs verbatim; keep the result concise.",
        "",
        `Agent: ${input.agent.name}`,
        baseSummary
          ? `Previous committed cross-channel memory:\n${clampSummaryText(baseSummary, MEMORY_CROSS_PROMPT_BASE_MAX_CHARS)}`
          : "Previous committed cross-channel memory: <none>",
        "",
        "Changed per-channel memory inputs:",
        JSON.stringify(onlyChunk.map(compactCrossChannelChangeInput), null, 2),
      ].join("\n"),
    );
    const nextSummary = clampSummaryText(summaryText, MEMORY_SUMMARY_MAX_CHARS);
    const chunkPending: Record<string, CrossChannelWatermark | null> = {};
    const processedChannelIds = new Set<string>();
    for (const item of onlyChunk) {
      chunkPending[item.channelId] = item.watermark;
      processedChannelIds.add(item.channelId);
    }
    const nextCommitted = applyPendingWatermarks(committedWatermarks, chunkPending);
    const { signature: finalSig, processedChannelStale } = await inspectCurrentState(
      nextCommitted,
      processedChannelIds,
    );
    if (processedChannelStale) {
      return getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
    }
    const saved = await persistCheckpoint({
      summaryText: nextSummary,
      channelWatermarks: nextCommitted,
      pendingDeltaText: "",
      pendingWatermarks: {},
      signature: finalSig,
    });
    return saved ?? getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
  }

  // Multi-chunk path: keep committed summary frozen while accumulating a checkpointed delta,
  // flushing periodically if a huge burst (e.g. 1,000 channels) grows the delta past budget,
  // then reconcile once into the committed cross-channel summary at the end.
  const flushChars = resolveCrossChannelDeltaFlushChars();
  const flushChunks = resolveCrossChannelDeltaFlushChunks();
  let chunksSinceFlush = 0;

  for (let index = 0; index < chunks.length; index++) {
    const chunk = chunks[index]!;
    const deltaText = await summarizeText(
      input.agent,
      await input.getEnv(),
      input.apiFetch,
      undefined,
      "memory.cross.full",
      "You accumulate a concise, strictly factual cross-channel memory delta across channel updates. Keep the delta compact (target <= 600 words). Return plain text only.",
      [
        "Update the pending cross-channel delta with the next changed per-channel memory inputs.",
        "- Capture only new, changed, or invalidated cross-channel facts, dependencies, blockers, assignments, and open decisions relative to the previous committed memory.",
        "- Note facts to remove for any channel marked removed_or_cleared.",
        "- Keep the delta concise; do not rewrite unchanged parts of the previous committed memory or copy per-channel logs verbatim.",
        "",
        `Agent: ${input.agent.name}`,
        baseSummary
          ? `Previous committed cross-channel memory (read-only reference):\n${clampSummaryText(baseSummary, MEMORY_CROSS_PROMPT_BASE_MAX_CHARS)}`
          : "Previous committed cross-channel memory (read-only reference): <none>",
        "",
        pendingDeltaText
          ? `Pending delta built so far:\n${clampSummaryText(pendingDeltaText, MEMORY_CROSS_PROMPT_BASE_MAX_CHARS)}`
          : "Pending delta built so far: <none>",
        "",
        "Next changed per-channel memory inputs:",
        JSON.stringify(chunk.map(compactCrossChannelChangeInput), null, 2),
      ].join("\n"),
    );
    pendingDeltaText = clampSummaryText(deltaText, MEMORY_SUMMARY_MAX_CHARS);
    for (const item of chunk) {
      pendingWatermarks[item.channelId] = item.watermark;
    }
    chunksSinceFlush += 1;

    const checkpointSaved = await persistCheckpoint({
      summaryText: baseSummary,
      channelWatermarks: committedWatermarks,
      pendingDeltaText,
      pendingWatermarks,
      signature: buildPartialCrossSignature(committedWatermarks, pendingWatermarks),
    });
    if (!checkpointSaved) {
      return getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
    }

    const hasMoreChunks = index < chunks.length - 1;
    if (
      hasMoreChunks &&
      (pendingDeltaText.length >= flushChars || chunksSinceFlush >= flushChunks)
    ) {
      baseSummary = await reconcileDeltaIntoBase(baseSummary, pendingDeltaText);
      committedWatermarks = applyPendingWatermarks(
        committedWatermarks,
        pendingWatermarks,
      );
      pendingDeltaText = "";
      pendingWatermarks = {};
      chunksSinceFlush = 0;
      const flushSaved = await persistCheckpoint({
        summaryText: baseSummary,
        channelWatermarks: committedWatermarks,
        pendingDeltaText: "",
        pendingWatermarks: {},
        signature: buildPartialCrossSignature(committedWatermarks, {}),
      });
      if (!flushSaved) {
        return getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
      }
    }
  }

  const finalSummary = pendingDeltaText
    ? await reconcileDeltaIntoBase(baseSummary, pendingDeltaText)
    : baseSummary;
  const finalCommitted = applyPendingWatermarks(committedWatermarks, pendingWatermarks);
  const { signature: finalSig } = await inspectCurrentState(finalCommitted);
  const finalSaved = await persistCheckpoint({
    summaryText: finalSummary,
    channelWatermarks: finalCommitted,
    pendingDeltaText: "",
    pendingWatermarks: {},
    signature: finalSig,
  });
  return finalSaved ?? getCrossMemoryRecord(input.apiFetch, "full", input.agent.name);
}

export async function refreshCrossChannelRecentMemory(input: {
  agent: Agent;
  channelIds: string[];
  apiFetch: ApiFetch;
  getEnv: () => Promise<Record<string, string>>;
}): Promise<CrossChannelMemoryRecord | null> {
  return refreshCrossChannelRecentMemoryImpl(input);
}

export async function refreshCrossChannelFullMemory(input: {
  agent: Agent;
  channelIds: string[];
  apiFetch: ApiFetch;
  getEnv: () => Promise<Record<string, string>>;
}): Promise<CrossChannelMemoryRecord | null> {
  return refreshCrossChannelFullMemoryImpl(input);
}

export async function getChannelRecentMemoryRecord(
  apiFetch: ApiFetch,
  agentName: string,
  channelId: string,
): Promise<ChannelMemoryRecord | null> {
  return getChannelMemoryRecord(apiFetch, "recent", agentName, channelId);
}

export async function getChannelFullMemoryRecord(
  apiFetch: ApiFetch,
  agentName: string,
  channelId: string,
): Promise<ChannelMemoryRecord | null> {
  return getChannelMemoryRecord(apiFetch, "full", agentName, channelId);
}

export async function getCrossRecentMemoryRecord(
  apiFetch: ApiFetch,
  agentName: string,
): Promise<CrossChannelMemoryRecord | null> {
  return getCrossMemoryRecord(apiFetch, "recent", agentName);
}

export async function getCrossFullMemoryRecord(
  apiFetch: ApiFetch,
  agentName: string,
): Promise<CrossChannelMemoryRecord | null> {
  return getCrossMemoryRecord(apiFetch, "full", agentName);
}

export async function listEventsAfterTimestamp(
  apiFetch: ApiFetch,
  channelId: string,
  afterExclusive?: number,
): Promise<Event[]> {
  return listChannelEventsAfter(apiFetch, channelId, afterExclusive);
}

export function getMeaningfulEvents(events: Event[]): Event[] {
  return events.filter(isMeaningfulEvent);
}

export function buildSystemMemoryMessage(title: string, summaryText: string): string {
  return `${title}\n${clampSummaryText(summaryText, MEMORY_PROMPT_SUMMARY_MAX_CHARS)}`;
}