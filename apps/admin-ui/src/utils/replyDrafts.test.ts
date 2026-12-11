import { describe, expect, it } from "vitest";
import {
  REPLY_DRAFT_STALE_MS,
  applyReplyDraft,
  clearReplyDraftsForEvent,
  pruneStaleReplyDrafts,
  replyDraftPlainText,
  visibleReplyDrafts,
  type ReplyDrafts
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
  ...overrides
});

describe("admin reply drafts", () => {
  it("keeps the newest snapshot and hides discarded drafts", () => {
    let drafts: ReplyDrafts = {};
    drafts = applyReplyDraft(drafts, draft({ seq: 2, text: "Hello there" }), 5);
    drafts = applyReplyDraft(drafts, draft({ seq: 1 }), 6);
    expect(visibleReplyDrafts(drafts, "chat").map((entry) => entry.text)).toEqual(["Hello there"]);
    drafts = applyReplyDraft(drafts, draft({ seq: 3, text: "", state: "discarded" }), 7);
    drafts = applyReplyDraft(drafts, draft({ seq: 4, text: "late" }), 8);
    expect(visibleReplyDrafts(drafts, "chat")).toEqual([]);
  });

  it("clears on the stored reply or the turn ending, and expires stale drafts", () => {
    const drafts = applyReplyDraft({}, draft(), 1_000);
    const settled = clearReplyDraftsForEvent(drafts, { id: "draft-1", type: "message.created", source: "agent:helper", channelId: "chat" });
    expect(visibleReplyDrafts(settled, "chat")).toEqual([]);
    const failed = clearReplyDraftsForEvent(drafts, {
      id: "x",
      type: "agent.turn.failed",
      source: "agent:helper",
      channelId: "chat",
      payload: { triggerEventId: "trigger-1" }
    });
    expect(visibleReplyDrafts(failed, "chat")).toEqual([]);
    // A late snapshot of a settled draft stays hidden until the tombstone expires.
    expect(visibleReplyDrafts(applyReplyDraft(failed, draft({ seq: 2, text: "Hello again" }), 1_500), "chat")).toEqual([]);
    expect(pruneStaleReplyDrafts(failed, 1_000 + REPLY_DRAFT_STALE_MS)).toEqual({});
    expect(clearReplyDraftsForEvent(drafts, { id: "y", type: "message.created", source: "human:ana", channelId: "chat" })).toBe(drafts);
    expect(pruneStaleReplyDrafts(drafts, 1_000 + REPLY_DRAFT_STALE_MS)).toEqual({});
  });

  it("keeps secret-input forms out of draft text", () => {
    expect(replyDraftPlainText('Paste it: <orgops-secret-input key="TOKEN" /> thanks')).toBe("Paste it: [preparing…] thanks");
    expect(replyDraftPlainText('Paste it: <orgops-secret-input key="TO')).toBe("Paste it: [preparing…]");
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
