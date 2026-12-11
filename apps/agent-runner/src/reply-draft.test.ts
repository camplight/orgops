import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createReplyDraftStreamer,
  visibleJsonReply,
  visiblePlainTextReply,
  visibleToolReply,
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

  it("never shows other events, other channels, CONTINUE or sensitive payload fields", async () => {
    await expect(visibleJsonReply('{"turnStatus":"CONT', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"type":"noop","payload":{"text":"x"}}', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"type":"message.created","channelId":"other","payload":{"text":"x"}}', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleJsonReply('{"type":"message.created","payload":{"sensitive":{"plaintext":"secret', "chat")).resolves.toEqual({ kind: "hold" });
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

  it("withdraws a step's text when the step calls a tool", async () => {
    const { sent, streamer, write } = setup("plain-text");
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "Let me check that.");
    await settle();
    streamer.onStream({ type: "tool-call", step: 0 });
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

describe("visibleToolReply", () => {
  it("shows the text of a message.created posted now to the turn's channel", async () => {
    await expect(visibleToolReply('{"type":"message.created","channelId":"chat","payload":{"text":"Hel', "chat")).resolves.toEqual({ kind: "show", text: "Hel" });
    // Complete arguments without a channelId post to the turn's channel.
    await expect(visibleToolReply('{"type":"message.created","payload":{"text":"Hello"}}', "chat")).resolves.toEqual({ kind: "show", text: "Hello" });
    await expect(visibleToolReply('{"type":"message.cr', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleToolReply('{"payload":{"text":"Hel', "chat")).resolves.toEqual({ kind: "hold" });
  });

  it("holds text until the call's channel is known", async () => {
    // A channelId written after the text could still send the message elsewhere.
    await expect(visibleToolReply('{"type":"message.created","payload":{"text":"Hel', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleToolReply('{"type":"message.created","payload":{"text":"Hello"},"channelId":"ch', "chat")).resolves.toEqual({ kind: "hold" });
    await expect(visibleToolReply('{"type":"message.created","payload":{"text":"Hello"},"channelId":"other"}', "chat")).resolves.toEqual({ kind: "block" });
  });

  it("never shows scheduled, staged, other-channel or other events", async () => {
    await expect(visibleToolReply('{"type":"message.created","delaySeconds":60,"payload":{"text":"Later', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleToolReply('{"type":"message.created","stageUntilTurnSettled":true,"payload":{"text":"Hi', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleToolReply('{"type":"message.created","channelId":"other","payload":{"text":"Hi', "chat")).resolves.toEqual({ kind: "block" });
    await expect(visibleToolReply('{"type":"task.created","payload":{"text":"Hi', "chat")).resolves.toEqual({ kind: "block" });
  });
});

describe("replies posted with events_emit", () => {
  const input = (streamer: ReturnType<typeof setup>["streamer"], id: string, ...deltas: string[]) => {
    for (const delta of deltas) streamer.onStream({ type: "tool-input-delta", step: 0, id, delta });
  };

  it("streams the call's message text and hands the draft id to the posted message", async () => {
    const { sent, streamer, write } = setup("json");
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "I will post it.");
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    input(streamer, "call-1", '{"type":"message.created","channelId":"chat","payload":{"text":"Hel');
    await settle();
    input(streamer, "call-1", 'lo there"}}');
    streamer.onStream({ type: "tool-call", step: 0, id: "call-1", toolName: "events_emit" });
    await settle();
    expect(sent.map((message) => [message.draftId, message.state, message.text])).toEqual([
      ["draft-1", "streaming", "Hel"],
      ["draft-1", "streaming", "Hello there"],
    ]);
    expect(streamer.commitToolReply({ type: "message.created", channelId: "chat", payload: { text: "Hello there" } })).toBe("draft-1");
    // The posted message ends the draft; the next step starts a new one without a discard.
    streamer.onStream({ type: "step-start", step: 1 });
    expect(sent).toHaveLength(2);
    expect(streamer.draftId).toBe("draft-2");
  });

  it("withdraws a shown text draft when the step then posts with events_emit", async () => {
    const { sent, streamer, write } = setup("plain-text");
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "Let me post that.");
    await settle();
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    input(streamer, "call-1", '{"type":"message.created","payload":{"text":"Done"}}');
    await settle();
    expect(sent.map((message) => [message.draftId, message.state, message.text])).toEqual([
      ["draft-1", "streaming", "Let me post that."],
      ["draft-1", "discarded", ""],
      ["draft-2", "streaming", "Done"],
    ]);
  });

  it("follows only the step's first reply call and ignores other tools' input", async () => {
    const { sent, streamer } = setup("json");
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    input(streamer, "call-1", '{"type":"message.created","payload":{"text":"First"}}');
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-2", toolName: "shell_run" });
    input(streamer, "call-2", '{"command":"ls"}');
    streamer.onStream({ type: "tool-call", step: 0, id: "call-2", toolName: "shell_run" });
    await settle();
    expect(sent.map((message) => message.text)).toEqual(["First"]);
  });

  it("does not give the draft id to a different message, and withdraws the draft", async () => {
    const { sent, streamer } = setup("json");
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    input(streamer, "call-1", '{"type":"message.created","payload":{"text":"Draft text"}}');
    await settle();
    expect(streamer.commitToolReply({ type: "message.created", channelId: "other", payload: { text: "Draft text" } })).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(streamer.commitToolReply({ type: "message.created", payload: { text: "Something else" } })).toBeUndefined();
    expect(sent.at(-1)).toMatchObject({ draftId: "draft-1", state: "discarded" });
  });

  it("withdraws the draft when the arguments turn out to schedule the message", async () => {
    const { sent, streamer } = setup("json");
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    input(streamer, "call-1", '{"type":"message.created","channelId":"chat","payload":{"text":"Reminder"}');
    await settle();
    input(streamer, "call-1", ',"delaySeconds":3600}');
    streamer.onStream({ type: "tool-call", step: 0, id: "call-1", toolName: "events_emit" });
    await settle();
    expect(sent.map((message) => message.state)).toEqual(["streaming", "discarded"]);
    expect(streamer.commitToolReply({ type: "message.created", payload: { text: "Reminder" } })).toBeUndefined();
  });

  it("drops a snapshot still being parsed when events_emit posts the message, and blocks the rest of the step", async () => {
    const { sent, streamer } = setup("json");
    streamer.onStream({ type: "step-start", step: 0 });
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
    input(streamer, "call-1", '{"type":"message.created","channelId":"chat","payload":{"text":"Hi there"}}');
    streamer.onStream({ type: "tool-call", step: 0, id: "call-1", toolName: "events_emit" });
    // The tool runs before the first snapshot finished parsing, so nothing was shown yet.
    expect(streamer.commitToolReply({ type: "message.created", channelId: "chat", payload: { text: "Hi there" } })).toBeUndefined();
    await settle(500);
    expect(sent).toEqual([]);
    streamer.onStream({ type: "tool-input-start", step: 0, id: "call-2", toolName: "events_emit" });
    input(streamer, "call-2", '{"type":"message.created","channelId":"chat","payload":{"text":"Again"}}');
    streamer.onStream({ type: "tool-call", step: 0, id: "call-2", toolName: "events_emit" });
    await settle(500);
    expect(sent).toEqual([]);
    // The next step streams again.
    streamer.onStream({ type: "step-start", step: 1 });
    streamer.onStream({ type: "text-delta", step: 1, delta: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"Next' });
    await settle();
    expect(sent.map((message) => message.text)).toEqual(["Next"]);
  });

  it("keeps blocking a step's tool calls when the provider does not stream tool input", async () => {
    const { sent, streamer, write } = setup("plain-text");
    streamer.onStream({ type: "step-start", step: 0 });
    write(0, "Checking.");
    await settle();
    streamer.onStream({ type: "tool-call", step: 0, id: "call-1", toolName: "events_emit" });
    expect(sent.map((message) => message.state)).toEqual(["streaming", "discarded"]);
  });
});
