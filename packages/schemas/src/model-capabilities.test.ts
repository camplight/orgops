import { describe, expect, it } from "vitest";
import { indexModelCapabilities, resolveModelCapabilities, resolveReplyContract } from "./model-capabilities";

describe("replyContract capability", () => {
  it("defaults OpenAI realtime models to plain-text replies and others to JSON", () => {
    expect(resolveModelCapabilities("openai", "gpt-realtime").replyContract).toBe("plain-text");
    expect(resolveReplyContract("openai:gpt-realtime")).toBe("plain-text");
    expect(resolveReplyContract("openai:gpt-5")).toBe("json");
    expect(resolveReplyContract("anthropic:claude-4-sonnet")).toBe("json");
  });

  it("lets model defaults override the inferred contract", () => {
    const plain = resolveModelCapabilities("openai", "gpt-5", { capabilities: { replyContract: "plain-text" } });
    const json = resolveModelCapabilities("openai", "gpt-realtime", { capabilities: { replyContract: "json" } });
    expect(resolveReplyContract("openai:gpt-5", plain)).toBe("plain-text");
    expect(resolveReplyContract("openai:gpt-realtime", json)).toBe("json");
  });

  it("drops invalid contract values", () => {
    const caps = resolveModelCapabilities("openai", "gpt-5", { capabilities: { replyContract: "xml" } });
    expect(caps.replyContract).toBeUndefined();
  });

  it("infers realtime audio for Gemini Live and Liquid audio models", () => {
    expect(resolveModelCapabilities("google", "gemini-2.5-flash-native-audio-preview-09-2025")).toMatchObject({
      realtimeAudioInput: true,
      realtimeAudioOutput: true,
      classicTurns: false,
    });
    expect(resolveModelCapabilities("gemini", "gemini-2.0-flash-live-001").realtimeAudioInput).toBe(true);
    expect(resolveModelCapabilities("liquid", "lfm3-audio-2b")).toMatchObject({
      realtimeAudioInput: true,
      audioOutput: true,
    });
    expect(resolveModelCapabilities("openai-compatible", "LFM3-Omni-2B").realtimeAudioInput).toBe(true);
  });

  it("gives Gemini 4 Neon a 1M text context and keeps classic turns", () => {
    expect(resolveModelCapabilities("google", "gemini-4-neon")).toMatchObject({
      textInput: true,
      textOutput: true,
      imageInput: true,
      toolCalling: true,
      contextWindowTokens: 1_000_000,
    });
    expect(resolveModelCapabilities("gemini", "gemini-4-neon-001").contextWindowTokens).toBe(1_000_000);
    expect(resolveModelCapabilities("google", "gemini-4-neon").realtimeAudioInput).toBeUndefined();
    expect(resolveModelCapabilities("google", "gemini-4-neon").classicTurns).toBeUndefined();
  });
});

describe("indexModelCapabilities", () => {
  const glm = { provider: "openai-compatible", modelName: "accounts/fireworks/models/glm-5p3" };

  it("finds a record with a random id by the provider:model name agents use", () => {
    const index = indexModelCapabilities([
      { id: "d5115583", ...glm, enabled: true, defaults: { capabilities: { imageInput: false } } },
    ]);
    expect(index.get("openai-compatible:accounts/fireworks/models/glm-5p3")?.imageInput).toBe(false);
    expect(index.get("d5115583")?.imageInput).toBe(false);
  });

  it("prefers a record whose id is the model name, then an enabled record", () => {
    const named = indexModelCapabilities([
      { id: "random", ...glm, enabled: true, defaults: { capabilities: { imageInput: true } } },
      { id: "openai-compatible:accounts/fireworks/models/glm-5p3", ...glm, enabled: false, defaults: { capabilities: { imageInput: false } } },
    ]);
    expect(named.get("openai-compatible:accounts/fireworks/models/glm-5p3")?.imageInput).toBe(false);

    const enabled = indexModelCapabilities([
      { id: "old", ...glm, enabled: false, defaults: { capabilities: { imageInput: true } } },
      { id: "new", ...glm, enabled: true, defaults: { capabilities: { imageInput: false } } },
    ]);
    expect(enabled.get("openai-compatible:accounts/fireworks/models/glm-5p3")?.imageInput).toBe(false);
  });
});
