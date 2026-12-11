import { splitInlineSensitiveText } from "./inlineSensitiveMarkdown";

/**
 * Live reply drafts: transient `reply_draft` websocket messages that show an agent's
 * reply while it is written. Drafts are never stored; the final `message.created`
 * (whose id equals the draft id when it is the drafted reply) replaces them.
 */

export type ReplyDraft = {
  draftId: string;
  agentName: string;
  channelId: string;
  triggerEventId: string;
  attempt: number;
  seq: number;
  text: string;
  state: "streaming" | "discarded";
  startedAt: number;
  receivedAt: number;
};

export type ReplyDrafts = Record<string, ReplyDraft>;

export const REPLY_DRAFT_STALE_MS = 30_000;
export const REPLY_DRAFT_PREPARING = "_preparing…_";

type EventLike = {
  id?: string;
  type?: string;
  source?: string;
  channelId?: string;
  payload?: unknown;
};

export function parseReplyDraft(data: unknown): Omit<ReplyDraft, "startedAt" | "receivedAt"> | null {
  if (!data || typeof data !== "object") return null;
  const record = data as Record<string, unknown>;
  const text = typeof record.text === "string" ? record.text : null;
  const state = record.state === "streaming" || record.state === "discarded" ? record.state : null;
  if (
    typeof record.draftId !== "string" ||
    typeof record.agentName !== "string" ||
    typeof record.channelId !== "string" ||
    typeof record.triggerEventId !== "string" ||
    typeof record.seq !== "number" ||
    text === null ||
    state === null
  ) {
    return null;
  }
  return {
    draftId: record.draftId,
    agentName: record.agentName,
    channelId: record.channelId,
    triggerEventId: record.triggerEventId,
    attempt: typeof record.attempt === "number" ? record.attempt : 1,
    seq: record.seq,
    text,
    state,
  };
}

/** Keeps the highest seq per draft; a `discarded` draft stays as a tombstone until pruned. */
export function applyReplyDraft(drafts: ReplyDrafts, data: unknown, now: number): ReplyDrafts {
  const draft = parseReplyDraft(data);
  if (!draft) return drafts;
  const existing = drafts[draft.draftId];
  if (existing && (existing.seq >= draft.seq || existing.state === "discarded")) return drafts;
  return {
    ...drafts,
    [draft.draftId]: { ...draft, startedAt: existing?.startedAt ?? now, receivedAt: now },
  };
}

function agentNameFromSource(source: string | undefined) {
  return source?.startsWith("agent:") ? source.slice("agent:".length) : "";
}

/** Settles drafts the event ends (the stored reply, any reply from that agent, or the turn ending) as hidden tombstones. */
export function clearReplyDraftsForEvent(drafts: ReplyDrafts, event: EventLike): ReplyDrafts {
  const agentName = agentNameFromSource(event.source);
  const payload =
    event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
  const triggerEventId = typeof payload.triggerEventId === "string" ? payload.triggerEventId : "";
  let next = drafts;
  for (const draft of Object.values(drafts)) {
    let settled = false;
    if (event.type === "message.created") {
      settled =
        draft.draftId === event.id ||
        (Boolean(agentName) && draft.agentName === agentName && draft.channelId === event.channelId);
    } else if (event.type === "agent.turn.completed" || event.type === "agent.turn.failed") {
      settled =
        draft.agentName === agentName &&
        draft.channelId === event.channelId &&
        (!triggerEventId || draft.triggerEventId === triggerEventId);
    }
    if (!settled) continue;
    if (draft.state === "discarded") continue;
    if (next === drafts) next = { ...drafts };
    // A tombstone, not a delete: a snapshot still in flight must not bring the draft back.
    next[draft.draftId] = { ...draft, state: "discarded", text: "" };
  }
  return next;
}

export function clearReplyDraftsForEvents(drafts: ReplyDrafts, events: EventLike[]): ReplyDrafts {
  let next = drafts;
  for (const event of events) {
    next = clearReplyDraftsForEvent(next, event);
  }
  return next;
}

export function pruneStaleReplyDrafts(drafts: ReplyDrafts, now: number): ReplyDrafts {
  let next = drafts;
  for (const draft of Object.values(drafts)) {
    if (now - draft.receivedAt < REPLY_DRAFT_STALE_MS) continue;
    if (next === drafts) next = { ...drafts };
    delete next[draft.draftId];
  }
  return next;
}

export function visibleReplyDrafts(drafts: ReplyDrafts, channelId: string | null): ReplyDraft[] {
  if (!channelId) return [];
  return Object.values(drafts)
    .filter((draft) => draft.channelId === channelId && draft.state === "streaming" && draft.text.trim())
    .sort((left, right) => left.startedAt - right.startedAt || left.draftId.localeCompare(right.draftId));
}

const FENCE_LINE_RE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*([^\n`]*)$/;

/**
 * Markdown that is safe to render while it is still being written. Interactive blocks
 * (json-render fences, secret-input tags) only render from the final message; an
 * unterminated code fence or tag becomes a short placeholder, and inline sensitive
 * values are masked.
 */
export function replyDraftDisplayText(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: { marker: string; jsonRender: boolean; lines: string[] } | null = null;
  for (const line of lines) {
    const match = line.match(FENCE_LINE_RE);
    if (!fence) {
      if (match) {
        fence = {
          marker: match[1]!,
          jsonRender: /^json-render(?:\s|$)/i.test((match[2] ?? "").trim()),
          lines: [line],
        };
      } else {
        out.push(line);
      }
      continue;
    }
    fence.lines.push(line);
    const closes =
      match &&
      !(match[2] ?? "").trim() &&
      match[1]![0] === fence.marker[0] &&
      match[1]!.length >= fence.marker.length;
    if (closes) {
      out.push(...(fence.jsonRender ? [REPLY_DRAFT_PREPARING] : fence.lines));
      fence = null;
    }
  }
  let body = out.join("\n");
  if (fence) body = `${body}${body ? "\n\n" : ""}${REPLY_DRAFT_PREPARING}`;

  // Secret inputs render only from the stored message.
  body = body.replace(/<orgops-secret-input\b[\s\S]*?(?:\/>|<\/orgops-secret-input>)/gi, REPLY_DRAFT_PREPARING);
  body = body.replace(/<orgops-secret-input\b[\s\S]*$/i, REPLY_DRAFT_PREPARING);
  // An opening sensitive tag or `||` without its end: hide the rest until it closes.
  body = body.replace(/<(?:orgops-sensitive|sensitive)\b(?![\s\S]*<\/(?:orgops-sensitive|sensitive)>)[\s\S]*$/i, "•••");
  const lastLine = body.slice(body.lastIndexOf("\n") + 1);
  if ((lastLine.match(/\|\|/g)?.length ?? 0) % 2 === 1) {
    body = body.slice(0, body.length - lastLine.length + lastLine.lastIndexOf("||")) + "•••";
  }
  // A trailing partial tag ("<orgops-sec") may still become one of the above.
  body = body.replace(/<[a-z-]*$/i, (partial) =>
    "<orgops-secret-input".startsWith(partial.toLowerCase()) ||
    "<orgops-sensitive".startsWith(partial.toLowerCase()) ||
    "<sensitive".startsWith(partial.toLowerCase())
      ? ""
      : partial,
  );
  return splitInlineSensitiveText(body)
    .map((part) => (part.kind === "sensitive" ? "•••" : part.text))
    .join("");
}
