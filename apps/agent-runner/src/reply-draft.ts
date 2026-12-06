import { randomUUID } from "node:crypto";
import { parsePartialJson, type GenerateStreamPart } from "@orgops/llm";

/**
 * Live reply drafts for CLASSIC turns.
 *
 * While the model writes its final answer, the runner sends snapshots of the visible
 * reply text over its socket. The API forwards them to channel viewers as transient
 * `reply_draft` messages; nothing is stored. The final `message.created` event reuses
 * the draft id so clients can swap the draft for the real message. A reply the model
 * posts with the `events_emit` tool is streamed the same way from the call's arguments.
 */

export type ReplyDraftState = "streaming" | "discarded";

export type ReplyDraftMessage = {
  type: "reply.draft";
  draftId: string;
  agentName: string;
  channelId: string;
  triggerEventId: string;
  attempt: number;
  seq: number;
  text: string;
  state: ReplyDraftState;
};

export type ReplyContract = "json" | "plain-text";

type CreateReplyDraftStreamerInput = {
  send: (message: ReplyDraftMessage) => void;
  agentName: string;
  channelId: string;
  triggerEventId: string;
  replyContract: ReplyContract;
  throttleMs?: number;
  maxChars?: number;
  newId?: () => string;
  now?: () => number;
};

type Visible = { kind: "show"; text: string } | { kind: "hold" } | { kind: "block" };

const STATUS_PREFIX = "ORGOPS_TURN_STATUS";

function isPrefixOf(value: string, full: string) {
  return value.length > 0 && full.startsWith(value);
}

function stripJsonFence(raw: string) {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("`")) return trimmed;
  // A fence still being opened ("`", "``", "```js") is not content yet.
  const fence = trimmed.match(/^```[a-zA-Z]*[ \t]*\n?/);
  if (!fence || !fence[0].endsWith("\n")) return "";
  return trimmed.slice(fence[0].length).replace(/\n?```\s*$/, "");
}

/** Visible reply text of a JSON completion (`{turnStatus, type, payload: {text}}`) being written. */
export async function visibleJsonReply(raw: string, channelId: string): Promise<Visible> {
  const body = stripJsonFence(raw);
  if (!body) return { kind: "hold" };
  if (!body.startsWith("{")) return { kind: "block" };
  const { value } = await parsePartialJson(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "hold" };
  const record = value as Record<string, unknown>;
  const turnStatus = typeof record.turnStatus === "string" ? record.turnStatus.trim().toUpperCase() : "";
  // Statuses have distinct first letters, so a "C…" prefix already means CONTINUE.
  if (isPrefixOf(turnStatus, "CONTINUE")) return { kind: "block" };
  const type = typeof record.type === "string" ? record.type.trim() : undefined;
  if (type !== undefined && type !== "message.created") {
    return isPrefixOf(type, "message.created") || type === "" ? { kind: "hold" } : { kind: "block" };
  }
  const targetChannelId = typeof record.channelId === "string" ? record.channelId.trim() : "";
  if (targetChannelId && targetChannelId !== channelId) {
    return channelId.startsWith(targetChannelId) ? { kind: "hold" } : { kind: "block" };
  }
  const payload =
    record.payload && typeof record.payload === "object" && !Array.isArray(record.payload)
      ? (record.payload as Record<string, unknown>)
      : null;
  if (typeof payload?.text === "string") return { kind: "show", text: payload.text };
  // `{turnStatus, message}` completions post their message as message.created.
  if (type === undefined && typeof record.message === "string") {
    return { kind: "show", text: record.message };
  }
  return { kind: "hold" };
}

/** The tool whose `message.created` calls post a reply now (see visibleToolReply). */
export const REPLY_TOOL_NAME = "events_emit";
const SCHEDULING_KEYS = ["deliverAt", "deliverAtIso", "delayMs", "delaySeconds"];

/**
 * Visible reply text of `events_emit` arguments being written: a `message.created` for the
 * turn's channel that is posted now (not scheduled, not staged until the turn settles).
 */
export async function visibleToolReply(raw: string, channelId: string): Promise<Visible> {
  const body = raw.trimStart();
  if (!body) return { kind: "hold" };
  if (!body.startsWith("{")) return { kind: "block" };
  const { value } = await parsePartialJson(body);
  if (!value || typeof value !== "object" || Array.isArray(value)) return { kind: "hold" };
  const record = value as Record<string, unknown>;
  if (SCHEDULING_KEYS.some((key) => key in record) || record.stageUntilTurnSettled === true) {
    return { kind: "block" };
  }
  // Without a type yet, a top-level `message` would not be the posted text.
  if (typeof record.type !== "string") return { kind: "hold" };
  return visibleJsonReply(body, channelId);
}

/** Visible reply text of a plain-text completion; the trailing status line is never shown. */
export function visiblePlainTextReply(raw: string): Visible {
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.trim();
    const upper = line.toUpperCase();
    const isLast = index === lines.length - 1;
    if (upper.startsWith(`${STATUS_PREFIX}:`)) {
      const status = upper.slice(STATUS_PREFIX.length + 1).trim();
      if (isPrefixOf(status, "CONTINUE")) return { kind: "block" };
      return { kind: "show", text: lines.slice(0, index).join("\n").trimEnd() };
    }
    // Hold back a last line that may still become the status line.
    if (isLast && (isPrefixOf(upper, `${STATUS_PREFIX}:`) || upper === STATUS_PREFIX)) {
      return { kind: "show", text: lines.slice(0, index).join("\n").trimEnd() };
    }
  }
  return { kind: "show", text: raw };
}

export function createReplyDraftStreamer(input: CreateReplyDraftStreamerInput) {
  const throttleMs = input.throttleMs ?? 120;
  const maxChars = input.maxChars ?? 16_000;
  const newId = input.newId ?? randomUUID;
  const now = input.now ?? Date.now;

  let draftId = newId();
  let attempt = 1;
  let seq = 0;
  let shown = false;
  let lastSentText = "";
  let lastSentAt = 0;
  // Bumped whenever the draft is reset, so in-flight async flushes are dropped.
  let generation = 0;
  let stepText = "";
  let stepBlocked = false;
  // The step's `events_emit` call whose arguments the draft follows, if any.
  let toolCallId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let flushing = false;
  let flushAgain = false;

  const base = () => ({
    type: "reply.draft" as const,
    draftId,
    agentName: input.agentName,
    channelId: input.channelId,
    triggerEventId: input.triggerEventId,
    attempt,
  });

  function safeSend(message: ReplyDraftMessage) {
    try {
      input.send(message);
    } catch {
      // Drafts are advisory; transport failures never affect the turn.
    }
  }

  function clearTimer() {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function reset(rotateId: boolean) {
    clearTimer();
    generation += 1;
    stepText = "";
    stepBlocked = false;
    toolCallId = null;
    flushAgain = false;
    if (rotateId) {
      draftId = newId();
      seq = 0;
      shown = false;
      lastSentText = "";
      lastSentAt = 0;
    }
  }

  /** Withdraws a shown draft and starts a fresh one. No-op when nothing was shown. */
  function discard(_reason: string) {
    if (shown) {
      seq += 1;
      safeSend({ ...base(), seq, text: "", state: "discarded" });
    }
    reset(true);
  }

  function blockStep(reason: string) {
    if (shown) discard(reason);
    else reset(false);
    stepBlocked = true;
  }

  async function flush() {
    timer = null;
    if (stepBlocked) return;
    if (flushing) {
      flushAgain = true;
      return;
    }
    flushing = true;
    const flushGeneration = generation;
    try {
      const visible = toolCallId
        ? await visibleToolReply(stepText, input.channelId)
        : input.replyContract === "json"
          ? await visibleJsonReply(stepText, input.channelId)
          : visiblePlainTextReply(stepText);
      if (flushGeneration !== generation || stepBlocked) return;
      if (visible.kind === "block") {
        blockStep("not-a-reply");
        return;
      }
      if (visible.kind === "hold") return;
      const text = visible.text.slice(0, maxChars);
      if (!text.trim() || text === lastSentText) return;
      seq += 1;
      shown = true;
      lastSentText = text;
      lastSentAt = now();
      safeSend({ ...base(), seq, text, state: "streaming" });
    } catch {
      // A malformed partial reply is simply not shown.
    } finally {
      flushing = false;
      // reset() clears flushAgain, so a set flag always belongs to the current draft
      // (including text that arrived for a new draft while a stale flush was parsing).
      if (flushAgain) {
        flushAgain = false;
        schedule();
      }
    }
  }

  // First snapshot goes out at once; later ones are coalesced to one per throttle window.
  function schedule() {
    if (timer || stepBlocked) return;
    if (flushing) {
      flushAgain = true;
      return;
    }
    const wait = lastSentAt === 0 ? 0 : Math.max(0, throttleMs - (now() - lastSentAt));
    if (wait === 0) {
      void flush();
      return;
    }
    timer = setTimeout(() => void flush(), wait);
  }

  function onStream(part: GenerateStreamPart) {
    switch (part.type) {
      case "step-start":
        // Text of an earlier step was followed by tool calls; it is not the reply.
        if (shown) discard("new-step");
        else reset(false);
        return;
      case "text-delta":
        if (stepBlocked || toolCallId) return;
        stepText += part.delta;
        schedule();
        return;
      case "tool-input-start":
        // Later calls of the step leave a followed reply call alone.
        if (toolCallId) return;
        if (part.toolName !== REPLY_TOOL_NAME) {
          blockStep("tool-call");
          return;
        }
        // The step's text came before a tool call, so it is not the reply.
        if (shown) discard("tool-reply");
        else reset(false);
        toolCallId = part.id;
        return;
      case "tool-input-delta":
        if (stepBlocked || part.id !== toolCallId) return;
        stepText += part.delta;
        schedule();
        return;
      case "tool-call":
        if (!toolCallId) {
          blockStep("tool-call");
        } else if (part.id === toolCallId && !stepBlocked) {
          clearTimer();
          void flush();
        }
        return;
      case "step-finish":
        if (stepBlocked) return;
        clearTimer();
        void flush();
        return;
    }
  }

  /** Starts a model attempt; any draft of the previous attempt is withdrawn. */
  function beginAttempt(nextAttempt: number) {
    discard("retry");
    attempt = nextAttempt;
  }

  /**
   * Hands the draft id to the final reply when it is the message the draft showed:
   * a `message.created` in the turn's channel. Returns undefined (and withdraws the
   * draft) otherwise. Either way the next reply starts a new draft.
   */
  function commit(event: { type: string; channelId?: string }): string | undefined {
    const matches =
      shown &&
      !toolCallId &&
      event.type === "message.created" &&
      (event.channelId === undefined || event.channelId === input.channelId);
    if (!matches) {
      discard("not-committed");
      return undefined;
    }
    const committedId = draftId;
    reset(true);
    return committedId;
  }

  /**
   * Hands the draft id to a message an `events_emit` call is posting now, when the draft
   * followed that call: the message continues the shown text. Returns undefined otherwise;
   * a different message for this channel withdraws the draft, which it would duplicate.
   */
  function commitToolReply(event: {
    type: string;
    channelId?: string;
    payload?: unknown;
  }): string | undefined {
    if (event.type !== "message.created") return undefined;
    if (event.channelId !== undefined && event.channelId !== input.channelId) return undefined;
    const payload =
      event.payload && typeof event.payload === "object" && !Array.isArray(event.payload)
        ? (event.payload as Record<string, unknown>)
        : {};
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!shown || !toolCallId || !text.startsWith(lastSentText)) {
      if (shown) discard("not-committed");
      return undefined;
    }
    const committedId = draftId;
    reset(true);
    return committedId;
  }

  return {
    onStream,
    beginAttempt,
    discard,
    commit,
    commitToolReply,
    get draftId() {
      return draftId;
    },
  };
}

export type ReplyDraftStreamer = ReturnType<typeof createReplyDraftStreamer>;
