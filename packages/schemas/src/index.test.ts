import { describe, expect, it } from "vitest";
import {
  AgentSchema,
  EventSchema,
  getCoreEventShapes,
  validateEventAgainstShapes,
} from "./index";

describe("schemas", () => {
  it("keeps agent reply streaming off unless it is enabled", () => {
    const base = { name: "agent", modelId: "openai:gpt-4o-mini", workspacePath: "/tmp/agent" };
    expect(AgentSchema.parse(base).streamReplies).toBe(false);
    expect(AgentSchema.parse({ ...base, streamReplies: true }).streamReplies).toBe(true);
    expect(AgentSchema.safeParse({ ...base, streamReplies: "yes" }).success).toBe(false);
  });

  it("validates event payload", () => {
    const parsed = EventSchema.safeParse({
      type: "message.created",
      payload: { text: "hello" },
      source: "human:admin",
    });
    expect(parsed.success).toBe(true);
  });

  it("validates typed core event shapes", () => {
    const result = validateEventAgainstShapes(
      {
        type: "message.created",
        source: "human:admin",
        channelId: "chan-1",
        payload: { text: "hello" },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(true);
  });

  it("validates message.created with intent metadata", () => {
    const result = validateEventAgainstShapes(
      {
        type: "message.created",
        source: "agent:worker-a",
        channelId: "chan-1",
        payload: {
          text: "I will do this shortly.",
          intent: {
            id: "intent-1",
            label: "follow up with concrete output",
            timeoutMs: 45_000,
          },
        },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(true);
  });

  it("validates message.created with sensitive metadata", () => {
    const result = validateEventAgainstShapes(
      {
        type: "message.created",
        source: "agent:worker-a",
        channelId: "chan-1",
        payload: {
          text: "Sensitive message locked. Reveal with your password.",
          sensitive: {
            ciphertextB64: "ZmFrZS1jaXBoZXJ0ZXh0",
            algorithm: "aes-256-gcm",
            requiresPassword: true,
          },
        },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(true);
  });

  it("validates message.created with plaintext sensitive content for API encryption", () => {
    const result = validateEventAgainstShapes(
      {
        type: "message.created",
        source: "agent:worker-a",
        channelId: "chan-1",
        payload: {
          text: "Sensitive message locked. Reveal with your password.",
          sensitive: {
            plaintext: "org_sk_secret-token-shown-once",
            hint: "Integration API key",
          },
        },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(true);
  });

  it("validates agent.intent.timeout core event shape", () => {
    const result = validateEventAgainstShapes(
      {
        type: "agent.intent.timeout",
        source: "system:runner:intent-watchdog",
        channelId: "chan-1",
        payload: {
          targetAgentName: "worker-a",
          intentId: "intent-1",
          intentMessageEventId: "evt-message-1",
          timeoutMs: 45_000,
          timeoutCount: 1,
          text: "Intent has not been acted on yet.",
        },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(true);
  });

  it("validates noop core event shape", () => {
    const result = validateEventAgainstShapes(
      {
        type: "noop",
        source: "agent:worker-a",
        channelId: "chan-1",
        payload: { reason: "not_mentioned_in_group_channel" },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(true);
  });

  it("validates compact and clear context lifecycle events", () => {
    const shapes = getCoreEventShapes();
    expect(
      validateEventAgainstShapes(
        {
          type: "agent.context.compacted",
          source: "agent:worker-a",
          channelId: "chan-1",
          payload: {
            targetAgentName: "worker-a",
            summary: "Whole-channel runtime memory.",
            cutoffAt: 123,
            cutoffEventId: "evt-123",
          },
        },
        shapes,
      ).ok,
    ).toBe(true);
    expect(
      validateEventAgainstShapes(
        {
          type: "agent.context.cleared",
          source: "agent:worker-a",
          channelId: "chan-1",
          payload: { targetAgentName: "worker-a" },
        },
        shapes,
      ).ok,
    ).toBe(true);
    expect(
      validateEventAgainstShapes(
        {
          type: "agent.context.compacted",
          source: "agent:worker-a",
          channelId: "chan-1",
          payload: {
            targetAgentName: "worker-a",
            summary: "",
            cutoffAt: 123,
          },
        },
        shapes,
      ).ok,
    ).toBe(false);
  });

  it("returns shape issues for invalid event payload", () => {
    const result = validateEventAgainstShapes(
      {
        type: "message.created",
        source: "human:admin",
        channelId: "chan-1",
        payload: { text: "" },
      },
      getCoreEventShapes(),
    );
    expect(result.ok).toBe(false);
  });
});

it("validates message target lists", () => {
  const validate = (targetAgentNames: unknown) => validateEventAgainstShapes({
    type: "message.created", source: "human:admin", channelId: "channel",
    payload: {text: "Review together", targetAgentNames},
  }, getCoreEventShapes()).ok;
  expect(validate(["one", "two"])).toBe(true);
  for (const names of [[], [" "], [1], "one", null, Array(31).fill("one")]) {
    expect(validate(names)).toBe(false);
  }
});

it("short-circuits oversized arrays on voice.room.started and telemetry.prompt.composed", () => {
  const shapes = getCoreEventShapes();

  const validVoice = validateEventAgainstShapes(
    {
      type: "voice.room.started",
      source: "human:admin",
      channelId: "chan-1",
      payload: {
        roomId: "room-1",
        sessionId: "sess-1",
        broker: "livekit",
        agentNames: [],
        startedAt: 1,
      },
    },
    shapes,
  );
  expect(validVoice.ok).toBe(true);

  const oversizedVoice = validateEventAgainstShapes(
    {
      type: "voice.room.started",
      source: "human:admin",
      channelId: "chan-1",
      payload: {
        roomId: "room-1",
        sessionId: "sess-1",
        broker: "livekit",
        agentNames: Array(1_001).fill(123),
        startedAt: 1,
      },
    },
    shapes,
  );
  expect(oversizedVoice.ok).toBe(false);
  if (!oversizedVoice.ok) {
    expect(oversizedVoice.issues).toHaveLength(1);
  }

  const validPrompt = validateEventAgainstShapes(
    {
      type: "telemetry.prompt.composed",
      source: "system:runner:prompt",
      channelId: "chan-1",
      payload: {
        agentName: "worker-a",
        modelId: "openai:gpt-5",
        systemPrompt: "sys",
        systemContextMessages: ["ctx"],
        messages: [{ role: "user", content: "hi" }],
      },
    },
    shapes,
  );
  expect(validPrompt.ok).toBe(true);

  const oversizedSystemContext = validateEventAgainstShapes(
    {
      type: "telemetry.prompt.composed",
      source: "system:runner:prompt",
      channelId: "chan-1",
      payload: {
        agentName: "worker-a",
        modelId: "openai:gpt-5",
        systemPrompt: "sys",
        systemContextMessages: Array(10_001).fill(123),
      },
    },
    shapes,
  );
  expect(oversizedSystemContext.ok).toBe(false);
  if (!oversizedSystemContext.ok) {
    expect(oversizedSystemContext.issues).toHaveLength(1);
  }

  const oversizedMessages = validateEventAgainstShapes(
    {
      type: "telemetry.prompt.composed",
      source: "system:runner:prompt",
      channelId: "chan-1",
      payload: {
        agentName: "worker-a",
        modelId: "openai:gpt-5",
        systemPrompt: "sys",
        messages: Array(10_001).fill(123),
      },
    },
    shapes,
  );
  expect(oversizedMessages.ok).toBe(false);
  if (!oversizedMessages.ok) {
    expect(oversizedMessages.issues).toHaveLength(1);
  }
});
