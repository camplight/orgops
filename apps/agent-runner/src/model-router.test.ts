import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveTurnModel } from "./model-router";
import type { Agent, Event } from "./types";

const generateMock = vi.fn();
vi.mock("@orgops/llm", () => ({
  generate: (...args: unknown[]) => generateMock(...args),
}));

function baseAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    name: "assistant",
    workspacePath: "/tmp/assistant",
    modelId: "openrouter:z-ai/glm-5.3",
    desiredState: "RUNNING",
    runtimeState: "RUNNING",
    ...overrides,
  };
}

function messageEvent(text: string, attachments?: Array<Record<string, unknown>>): Event {
  return {
    id: "evt-1",
    type: "message.created",
    source: "human:boris",
    channelId: "chan-1",
    payload: { text, ...(attachments ? { attachments } : {}) },
  };
}

describe("per-agent model router", () => {
  beforeEach(() => {
    generateMock.mockReset();
  });

  it("keeps saved model when router is unset or disabled", async () => {
    const decision = await resolveTurnModel({
      agent: baseAgent(),
      events: [messageEvent("hello")],
      env: {},
      channelId: "chan-1",
      triggerEventId: "evt-1",
    });
    expect(decision.modelId).toBe("openrouter:z-ai/glm-5.3");
    expect(decision.routed).toBe(false);
    expect(decision.brokerKind).toBe("none");
  });

  it("deterministically filters out text-only candidates when an image attachment is present", async () => {
    const agent = baseAgent({
      modelRouter: {
        enabled: true,
        broker: { kind: "llm", modelId: "openai:gpt-5-mini" },
        candidates: [
          { modelId: "openrouter:z-ai/glm-5.3", label: "fast", capabilities: { imageInput: false } },
          { modelId: "anthropic:claude-sonnet-4-6", label: "vision", capabilities: { imageInput: true } },
        ],
      },
    });
    const decision = await resolveTurnModel({
      agent,
      events: [messageEvent("inspect this png", [{ fileId: "f1", mime: "image/png", name: "ex.png" }])],
      env: {},
      channelId: "chan-1",
      triggerEventId: "evt-1",
    });
    expect(decision.modelId).toBe("anthropic:claude-sonnet-4-6");
    expect(decision.routed).toBe(true);
    expect(decision.reason).toBe("single_capable_candidate");
    expect(generateMock).not.toHaveBeenCalled();
  });

  it("routes via llm broker adapter and never mutates agent.modelId", async () => {
    generateMock.mockResolvedValue({
      text: JSON.stringify({ modelId: "anthropic:claude-opus-4-6", reason: "complex architecture", confidence: 0.92 }),
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    const agent = baseAgent({
      modelRouter: {
        enabled: true,
        broker: { kind: "llm", modelId: "openai:gpt-5-mini" },
        instructions: "Use opus for deep architecture work.",
        candidates: [
          { modelId: "openrouter:z-ai/glm-5.3", label: "fast" },
          { modelId: "anthropic:claude-opus-4-6", label: "deep" },
        ],
      },
    });
    const decision = await resolveTurnModel({
      agent,
      events: [messageEvent("Design a distributed consensus protocol")],
      env: { OPENAI_API_KEY: "test" },
      channelId: "chan-1",
      triggerEventId: "evt-1",
    });
    expect(decision.modelId).toBe("anthropic:claude-opus-4-6");
    expect(decision.routed).toBe(true);
    expect(decision.confidence).toBe(0.92);
    expect(agent.modelId).toBe("openrouter:z-ai/glm-5.3");
  });

  it("routes via system-one adapter (TypeSafe System One / OpenRouter Decisions)", async () => {
    const transport = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toBe("https://api.typesafe.ai/v1/systemone");
      const body = JSON.parse(String(init?.body ?? "{}"));
      expect(body.model).toBe("jev-latest");
      expect(body.questions.model_choice.type).toBe("choice");
      expect(Object.keys(body.questions.model_choice.criteria)).toContain("deep");
      return new Response(
        JSON.stringify({
          model: "jev-latest",
          answers: { model_choice: { type: "choice", choice: "deep", confidence: 0.88 } },
          usage: { input_tokens: 90, output_tokens: 5 },
        }),
        { status: 200 },
      );
    });
    const agent = baseAgent({
      modelRouter: {
        enabled: true,
        broker: {
          kind: "system-one",
          model: "jev-latest",
          minConfidence: 0.7,
        },
        candidates: [
          { modelId: "openrouter:z-ai/glm-5.3", label: "fast", notes: "simple chat" },
          { modelId: "anthropic:claude-opus-4-6", label: "deep", notes: "hard debugging" },
        ],
      },
    });
    const decision = await resolveTurnModel({
      agent,
      events: [messageEvent("Debug this race condition across 4 workers")],
      env: { TYPESAFE_API_KEY: "ts-secret" },
      channelId: "chan-1",
      triggerEventId: "evt-1",
      transport: transport as unknown as typeof fetch,
    });
    expect(decision.modelId).toBe("anthropic:claude-opus-4-6");
    expect(decision.routed).toBe(true);
    expect(decision.confidence).toBe(0.88);
    expect(decision.fallbackUsed).toBe(false);
  });

  it("falls back safely when system-one returns low confidence or http broker fails", async () => {
    const transport = vi.fn(async () => new Response("server error", { status: 503 }));
    const agent = baseAgent({
      modelRouter: {
        enabled: true,
        broker: { kind: "http", url: "https://classifier.internal/route" },
        candidates: [
          { modelId: "openrouter:z-ai/glm-5.3", label: "fast" },
          { modelId: "anthropic:claude-opus-4-6", label: "deep" },
        ],
        fallbackModelId: "openrouter:z-ai/glm-5.3",
      },
    });
    const decision = await resolveTurnModel({
      agent,
      events: [messageEvent("hello")],
      env: {},
      channelId: "chan-1",
      triggerEventId: "evt-1",
      transport: transport as unknown as typeof fetch,
    });
    expect(decision.modelId).toBe("openrouter:z-ai/glm-5.3");
    expect(decision.fallbackUsed).toBe(true);
  });
});
