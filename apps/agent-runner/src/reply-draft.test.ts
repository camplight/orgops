import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createReplyDraftStreamer,
  visibleJsonReply,
  visiblePlainTextReply,
  type ReplyDraftMessage,
} from "./reply-draft";

function setup(replyContract: "json" | "plain-text" = "json") {
  const sent: ReplyDraftMessage[] = [];
  let ids = 0;
  const streamer = createReplyDraftStreamer({
    send: (message) => sent.push(message),
    agentName: "tester",
    channelId: "chat",
    triggerEventId: "trigger",
    replyContract,
    throttleMs: 100,
    newId: () => `draft-${++ids}`,
  });
  const write = (step: number, ...deltas: string[]) => {
    for (const delta of deltas) streamer.onStream({ type: "text-delta", step, delta });
  };
  return { sent, streamer, write };
}

// Lets async partial-JSON parsing and throttle timers run.
const settle = async (ms = 0) => {
  await vi.advanceTimersByTimeAsync(ms);
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("visibleJsonReply", () => {
  it("shows payload.text of a message.created completion as it is written", async () => {
    await expect(visibleJsonReply('{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Hel', "chat")).resolves.toEqual({ kind: "show", text: "Hel" });
    await expect(visibleJsonReply('```json\n{"turnStatus":"WAITING_USER","type":"message.created","payload":{"text":"Hi"}}\n```', "chat")).resolves.toEqual({ kind: "show", text: "Hi" });
    await expect(visibleJsonReply('{"turnStatus":"BLOCKED","message":"Need access', "chat")).resolves.toEqual({ kind: "show", text: "Need access" });
  });

  it("never shows other events, other channels, CONTINUE, invalid statuses or sensitive payload fields", async () => {
    await expect(visibleJsonReply('{"turnStatus":"CONT', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"turnStatus":"DONE","type":"message.created","payload":{"text":"x"}}', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"type":"noop","payload":{"text":"x"}}', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"type":"message.created","channelId":"other","payload":{"text":"x"}}', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"preview","sensitive":{"plaintext":"secret', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"type":"message.created","payload":{"sensitive":{"plaintext":"secret', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply("Sure! Here is", "chat")).resolves.toEqual({ kind: "block" });
  });

  it("shows nothing until the status and the message.created type are known", async () => {
    // The status could still turn out to be CONTINUE, and the type something other than a message.
    await expect(visibleJsonReply('{"type":"message.created","payload":{"text":"Hel', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleJsonReply('{"turnStatus":"WORK_FULLY_COMPLETE","payload":{"text":"Hel', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleJsonReply('{"message":"Need access', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleJsonReply('{"turnStatus":"WORK_FULLY_COMPLETE","message":"Need access', "chat")).resolves.toEqual({ kind: "show", text: "Need access" });
  });

  it("never shows a completion that schedules its message", async () => {
    await expect(visibleJsonReply('{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","deliverAt":1,"payload":{"text":"Later', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Later"},"deliverAt":1}', "chat")).resolves.toEqual({ kind: "block" });
  });

  it("holds while a field is still ambiguous", async () => {
    await expect(visibleJsonReply('{"type":"message.cr', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleJsonReply('{"type":"message.created","channelId":"ch', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleJsonReply("``", "chat")).resolves.toEqual({ kind: "hold" });
  });
});

describe("visiblePlainTextReply", () => {
  it("strips the status trailer and holds back a line that may become it", () => {
    expect(visiblePlainTextReply("Done.\nORGOPS_TURN_STATUS: WORK_FULLY_COMPLETE")).toEqual({ kind: "show", text: "Done." });
    expect(visiblePlainTextReply("Done.\nORGOPS_TU")).toEqual({ kind: "show", text: "Done." });
    expect(visiblePlainTextReply("Done.\nOR")).toEqual({ kind: "show", text: "Done." });
    expect(visiblePlainTextReply("Done.\nOrange")).toEqual({ kind: "show", text: "Done.\nOrange" });
    expect(visiblePlainTextReply("Working\nORGOPS_TURN_STATUS: CONTINUE")).toEqual({ kind: "block" });
  });
});

describe("createReplyDraftStreamer", () => {
  it("sends the first snapshot at once, then coalesced full-text snapshots with increasing seq", async () => {
    const { sent, streamer, write } = setup();
    streamer.beginAttempt(1);
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Hel');
    await settle();
    expect(sent).toEqual([
      {
        type: "reply.draft",
        draftId: "draft-2",
        agentName: "tester",
        channelId: "chat",
        triggerEventId: "trigger",
        attempt: 1,
        seq: 1,
        text: "Hel",
        state: "streaming",
      },
    ]);
    write(0, "lo", " wor", "ld");
    await settle(50);
    expect(sent).toHaveLength(1);
    await settle(60);
    expect(sent.map((message) => [message.seq, message.text])).toEqual([
      [1, "Hel"],
      [2, "Hello world"],
    ]);
    write(0, '"}}');
    streamer.onStream({ type: "step-finish", step: 0, finishReason: "stop" });
    await settle(200);
    // Unchanged text is not resent.
    expect(sent).toHaveLength(2);
    expect(streamer.commit({ type: "message.created", channelId: "chat" })).toBe("draft-2");
    expect(streamer.draftId).toBe("draft-3");
  });

  it("withdraws a step's text when the step calls a tool or starts tool input", async () => {
    const { sent, streamer, write } = setup("plain-text");
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "Let me check that.");
    await settle();
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    streamer.onStream({ type: "tool-input-delta", step: 0, id: "call-1", delta: '{"type":"message.created","payload":{"text":"Tool text"}}' });
    streamer.onStream({ type: "tool-call", step: 0, id: "call-1", toolName: "events_emit" });
    write(0, " more text after the call");
    await settle(500);
    expect(sent.map((message) => [message.draftId, message.state, message.text])).toEqual([
      ["draft-1", "streaming", "Let me check that."],
      ["draft-1", "discarded", ""],
    ]);
    streamer.onStream({ type: "step-start", step: 1 });
    write(1, "The answer is 4.");
    await settle();
    expect(sent.at(-1)).toMatchObject({ draftId: "draft-2", seq: 1, text: "The answer is 4.", state: "streaming" });
  });

  it("discards on retry and does not commit other events", async () => {
    const { sent, streamer, write } = setup("plain-text");
    streamer.beginAttempt(1);
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "First try");
    await settle();
    streamer.beginAttempt(2);
    expect(sent.at(-1)).toMatchObject({ draftId: "draft-2", attempt: 1, state: "discarded" });
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "Second try");
    await settle();
    expect(sent.at(-1)).toMatchObject({ draftId: "draft-3", attempt: 2, seq: 1, text: "Second try" });
    expect(streamer.commit({ type: "message.created", channelId: "elsewhere" })).toBeUndefined();
    expect(sent.at(-1)).toMatchObject({ draftId: "draft-3", seq: 2, state: "discarded" });
    // Nothing shown: discard sends nothing.
    const count = sent.length;
    streamer.discard("turn-ended");
    expect(sent).toHaveLength(count);
  });

  it("withdraws a JSON draft that turns out to be CONTINUE", async () => {
    const { sent, streamer, write } = setup();
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, '{"type":"message.created","payload":{"text":"Progress update"},"turnStatus":"CON');
    await settle();
    // The status arrived in the same snapshot, so nothing was ever shown.
    expect(sent).toEqual([]);
    write(0, 'TINUE"}');
    await settle(200);
    expect(sent).toEqual([]);
  });

  it("drops stale async results after a discard and caps text length", async () => {
    const sent: ReplyDraftMessage[] = [];
    const streamer = createReplyDraftStreamer({
      send: (message) => sent.push(message),
      agentName: "tester",
      channelId: "chat",
      triggerEventId: "trigger",
      replyContract: "json",
      maxChars: 5,
    });
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "text-delta", step: 0, delta: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Hello world' });
    streamer.discard("cancelled");
    await settle(500);
    expect(sent).toEqual([]);
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "text-delta", step: 0, delta: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Hello world' });
    await settle();
    expect(sent.at(-1)?.text).toBe("Hello");
  });

  it("still shows a new draft written while a stale snapshot was being parsed", async () => {
    const { sent, streamer, write } = setup();
    streamer.beginAttempt(1);
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Old');
    await settle();
    write(0, " answer");
    streamer.onStream({ type: "step-finish", step: 0, finishReason: "stop" });
    // While that snapshot is parsing, the attempt is retried and fully re-streamed.
    streamer.beginAttempt(2);
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"New answer"}}');
    streamer.onStream({ type: "step-finish", step: 0, finishReason: "stop" });
    await settle(500);
    expect(sent.map((message) => [message.attempt, message.state, message.text])).toEqual([
      [1, "streaming", "Old"],
      [1, "discarded", ""],
      [2, "streaming", "New answer"],
    ]);
  });

  it("never lets a failing transport break the turn", async () => {
    const streamer = createReplyDraftStreamer({
      send: () => {
        throw new Error("socket closed");
      },
      agentName: "tester",
      channelId: "chat",
      triggerEventId: "trigger",
      replyContract: "plain-text",
    });
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "text-delta", step: 0, delta: "Hi" });
    await settle();
    expect(() => streamer.discard("x")).not.toThrow();
  });
});

describe("closing the streamer", () => {
  it("withdraws the draft and ignores anything streamed after the turn ended", async () => {
    const { sent, streamer, write } = setup("plain-text");
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "Hello");
    await settle();
    streamer.close("turn-ended");
    expect(sent.map((message) => message.state)).toEqual(["streaming", "discarded"]);
    // A model call that outlived its turn keeps streaming into the closed streamer.
    streamer.onStream({ type: "step-start", step: 1 });
    write(1, "Ghost reply");
    streamer.onStream({ type: "step-finish", step: 1, finishReason: "stop" });
    streamer.discard("turn-ended");
    await settle(500);
    expect(sent).toHaveLength(2);
  });
});
