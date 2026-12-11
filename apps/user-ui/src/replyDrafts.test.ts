import { describe, expect, it } from "vitest";
import {
  REPLY_DRAFT_PREPARING,
  REPLY_DRAFT_STALE_MS,
  applyReplyDraft,
  clearReplyDraftsForEvent,
  pruneStaleReplyDrafts,
  replyDraftDisplayText,
  visibleReplyDrafts,
  type ReplyDrafts,
} from "./replyDrafts";

const draft = (overrides: Record<string, unknown> = {}) => ({
  draftId: "draft-1",
  agentName: "helper",
  channelId: "chat",
  triggerEventId: "trigger-1",
  attempt: 1,
  seq: 1,
  text: "Hello",
  state: "streaming",
  ...overrides,
});

describe("reply draft state", () => {
  it("keeps the highest seq and ignores malformed drafts", () => {
    let drafts: ReplyDrafts = {};
    drafts = applyReplyDraft(drafts, draft({ seq: 2, text: "Hello world" }), 10);
    drafts = applyReplyDraft(drafts, draft({ seq: 1, text: "Hello" }), 11);
    drafts = applyReplyDraft(drafts, { draftId: "x" }, 12);
    expect(Object.keys(drafts)).toEqual(["draft-1"]);
    expect(drafts["draft-1"]).toMatchObject({ seq: 2, text: "Hello world", receivedAt: 10 });
    expect(visibleReplyDrafts(drafts, "chat").map((entry) => entry.text)).toEqual(["Hello world"]);
    expect(visibleReplyDrafts(drafts, "other")).toEqual([]);
  });

  it("hides a discarded draft even if an older snapshot arrives late", () => {
    let drafts: ReplyDrafts = {};
    drafts = applyReplyDraft(drafts, draft({ seq: 3, text: "", state: "discarded" }), 10);
    drafts = applyReplyDraft(drafts, draft({ seq: 2 }), 11);
    expect(visibleReplyDrafts(drafts, "chat")).toEqual([]);
  });

  it("clears drafts when the reply, another reply from the agent, or the turn end arrives", () => {
    let drafts: ReplyDrafts = {};
    drafts = applyReplyDraft(drafts, draft(), 1);
    drafts = applyReplyDraft(drafts, draft({ draftId: "draft-2", agentName: "other", triggerEventId: "trigger-2" }), 1);
    const visibleIds = (next: ReplyDrafts) => visibleReplyDrafts(next, "chat").map((entry) => entry.draftId);
    expect(visibleIds(clearReplyDraftsForEvent(drafts, { id: "draft-1", type: "message.created", source: "agent:helper", channelId: "chat" }))).toEqual(["draft-2"]);
    expect(visibleIds(clearReplyDraftsForEvent(drafts, { id: "evt-9", type: "message.created", source: "agent:helper", channelId: "chat" }))).toEqual(["draft-2"]);
    // A human message does not settle the agent's draft.
    expect(clearReplyDraftsForEvent(drafts, { id: "evt-9", type: "message.created", source: "human:ana", channelId: "chat" })).toBe(drafts);
    const afterTurn = clearReplyDraftsForEvent(drafts, {
      id: "evt-10",
      type: "agent.turn.completed",
      source: "agent:other",
      channelId: "chat",
      payload: { triggerEventId: "trigger-2" },
    });
    expect(visibleIds(afterTurn)).toEqual(["draft-1"]);
  });

  it("keeps a settled draft hidden when a late snapshot of it arrives", () => {
    let drafts: ReplyDrafts = applyReplyDraft({}, draft(), 1);
    drafts = clearReplyDraftsForEvent(drafts, {
      id: "evt-10",
      type: "agent.turn.failed",
      source: "agent:helper",
      channelId: "chat",
      payload: { triggerEventId: "trigger-1" },
    });
    drafts = applyReplyDraft(drafts, draft({ seq: 2, text: "Hello again" }), 2);
    expect(visibleReplyDrafts(drafts, "chat")).toEqual([]);
    // The tombstone expires like any other draft.
    expect(pruneStaleReplyDrafts(drafts, 1 + REPLY_DRAFT_STALE_MS)).toEqual({});
  });

  it("expires drafts without updates", () => {
    const drafts = applyReplyDraft({}, draft(), 1_000);
    expect(pruneStaleReplyDrafts(drafts, 1_000 + REPLY_DRAFT_STALE_MS - 1)).toBe(drafts);
    expect(pruneStaleReplyDrafts(drafts, 1_000 + REPLY_DRAFT_STALE_MS)).toEqual({});
  });

  it("keeps stable draft ordering by startedAt while snapshots interleave", () => {
    let drafts: ReplyDrafts = {};
    drafts = applyReplyDraft(drafts, draft({ draftId: "draft-a", agentName: "alpha", seq: 1, text: "A1" }), 100);
    drafts = applyReplyDraft(drafts, draft({ draftId: "draft-b", agentName: "beta", seq: 1, text: "B1" }), 200);
    drafts = applyReplyDraft(drafts, draft({ draftId: "draft-a", agentName: "alpha", seq: 2, text: "A2" }), 300);
    expect(visibleReplyDrafts(drafts, "chat").map((entry) => entry.draftId)).toEqual(["draft-a", "draft-b"]);
    expect(drafts["draft-a"]).toMatchObject({ startedAt: 100, receivedAt: 300 });
  });
});

describe("replyDraftDisplayText", () => {
  it("keeps plain markdown and finished code blocks", () => {
    const text = "Here is **bold**\n\n```ts\nconst x = 1;\n```\nDone.";
    expect(replyDraftDisplayText(text)).toBe(text);
  });

  it("replaces unfinished code fences and every json-render block", () => {
    expect(replyDraftDisplayText("Look:\n```ts\nconst x =")).toBe(`Look:\n\n${REPLY_DRAFT_PREPARING}`);
    expect(replyDraftDisplayText('Chart:\n```json-render\n{"root":"a"}\n```\nAfter')).toBe(
      `Chart:\n${REPLY_DRAFT_PREPARING}\nAfter`,
    );
    expect(replyDraftDisplayText('Chart:\n```json-render\n{"root"')).toBe(`Chart:\n\n${REPLY_DRAFT_PREPARING}`);
  });

  it("never renders secret inputs or unmasked sensitive values", () => {
    expect(replyDraftDisplayText('Enter it: <orgops-secret-input key="TOKEN" />')).toBe(`Enter it: ${REPLY_DRAFT_PREPARING}`);
    expect(replyDraftDisplayText('Enter it: <orgops-secret-input key="TOK')).toBe(`Enter it: ${REPLY_DRAFT_PREPARING}`);
    expect(replyDraftDisplayText("Enter it: <orgops-sec")).toBe("Enter it: ");
    expect(replyDraftDisplayText("Key ||abc123|| ok")).toBe("Key ••• ok");
    expect(replyDraftDisplayText("Key ||abc1")).toBe("Key •••");
    expect(replyDraftDisplayText("Key <sensitive>abc1")).toBe("Key •••");
    expect(replyDraftDisplayText("Token org_sk_1234567890abcdef1234 here")).toBe("Token ••• here");
  });
});
