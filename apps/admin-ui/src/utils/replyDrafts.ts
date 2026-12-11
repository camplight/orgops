/**
 * Live reply drafts (`reply_draft` websocket messages): an agent's reply while it is
 * written. Never stored; the final `message.created` replaces the draft.
 */

export type ReplyDraft = {
  draftId: string;
  agentName: string;
  channelId: string;
  triggerEventId: string;
  seq: number;
  text: string;
  state: "streaming" | "discarded";
  startedAt: number;
  receivedAt: number;
};

export type ReplyDrafts = Record<string, ReplyDraft>;

export const REPLY_DRAFT_STALE_MS = 30_000;

type EventLike = { id?: string; type?: string; source?: string; channelId?: string; payload?: unknown };

/** Keeps the highest seq per draft; a discarded draft stays hidden until pruned. */
export function applyReplyDraft(drafts: ReplyDrafts, data: unknown, now: number): ReplyDrafts {
  if (!data || typeof data !== "object") return drafts;
  const record = data as Record<string, unknown>;
  if (
    typeof record.draftId !== "string" ||
    typeof record.agentName !== "string" ||
    typeof record.channelId !== "string" ||
    typeof record.triggerEventId !== "string" ||
    typeof record.seq !== "number" ||
    typeof record.text !== "string" ||
    (record.state !== "streaming" && record.state !== "discarded")
  ) {
    return drafts;
  }
  const existing = drafts[record.draftId];
  if (existing && (existing.seq >= record.seq || existing.state === "discarded")) return drafts;
  return {
    ...drafts,
    [record.draftId]: {
      draftId: record.draftId,
      agentName: record.agentName,
      channelId: record.channelId,
      triggerEventId: record.triggerEventId,
      seq: record.seq,
      text: record.text,
      state: record.state,
      startedAt: existing?.startedAt ?? now,
      receivedAt: now
    }
  };
}

/** Settles drafts the event ends (the stored reply, any reply from that agent, or the turn ending) as hidden tombstones. */
export function clearReplyDraftsForEvent(drafts: ReplyDrafts, event: EventLike): ReplyDrafts {
  const agentName = event.source?.startsWith("agent:") ? event.source.slice("agent:".length) : "";
  const payload =
    event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : {};
  const triggerEventId = typeof payload.triggerEventId === "string" ? payload.triggerEventId : "";
  let next = drafts;
  for (const draft of Object.values(drafts)) {
    const sameAgentChannel =
      Boolean(agentName) && draft.agentName === agentName && draft.channelId === event.channelId;
    const settled =
      event.type === "message.created"
        ? draft.draftId === event.id || sameAgentChannel
        : (event.type === "agent.turn.completed" || event.type === "agent.turn.failed") &&
          sameAgentChannel &&
          (!triggerEventId || draft.triggerEventId === triggerEventId);
    if (!settled) continue;
    if (draft.state === "discarded") continue;
    if (next === drafts) next = { ...drafts };
    // A tombstone, not a delete: a snapshot still in flight must not bring the draft back.
    next[draft.draftId] = { ...draft, state: "discarded", text: "" };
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

/** Plain draft text; secret-input forms only render from the stored message. */
export function replyDraftPlainText(text: string): string {
  return text
    .replace(/<orgops-secret-input\b[\s\S]*?(?:\/>|<\/orgops-secret-input>)/gi, "[preparing…]")
    .replace(/<orgops-secret-input\b[\s\S]*$/i, "[preparing…]");
}
