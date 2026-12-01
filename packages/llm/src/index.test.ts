import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(async (_input: Record<string, unknown>) => ({
    text: "mock response",
    toolCalls: [],
    toolResults: [],
    response: { messages: [{role: "assistant" as const, content: "mock response"}] },
  })),
  stepCountIs: vi.fn((stepCount: number) => ({ stepCount })),
  createOpenAI: vi.fn(() => ({
    chat: vi.fn((modelName: string) => ({ provider: "openai-chat", modelName })),
    completion: vi.fn((modelName: string) => ({
      provider: "openai-completion",
      modelName,
    })),
  })),
  createAnthropic: vi.fn(() => vi.fn((modelName: string) => ({
    provider: "anthropic",
    modelName,
  }))),
  createMistral: vi.fn(() =>
    Object.assign(
      vi.fn((modelName: string) => ({ provider: "mistral", modelName })),
      {
        transcription: vi.fn((modelName: string) => ({
          provider: "mistral-transcription",
          modelName,
        })),
      },
    ),
  ),
  experimentalTranscribe: vi.fn(async (_input: Record<string, unknown>) => ({
    text: " hello team ",
    language: "en",
    durationInSeconds: 1.5,
  })),
  createGoogleGenerativeAI: vi.fn(() =>
    vi.fn((modelName: string) => ({ provider: "google", modelName })),
  ),
}));

vi.mock("ai", () => ({
  generateText: mocks.generateText,
  stepCountIs: mocks.stepCountIs,
  experimental_transcribe: mocks.experimentalTranscribe,
}));

vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: mocks.createOpenAI,
}));

vi.mock("@ai-sdk/anthropic", () => ({
  createAnthropic: mocks.createAnthropic,
}));

vi.mock("@ai-sdk/mistral", () => ({
  createMistral: mocks.createMistral,
}));

vi.mock("@ai-sdk/google", () => ({
  createGoogleGenerativeAI: mocks.createGoogleGenerativeAI,
}));

import {
  generate,
  isOpenAICompletionModel,
  isOpenAIReasoningModel,
  normalizeLlmStyle,
  openaiChatForbidsToolsWithReasoning,
  resolveLlmStyleCallOptions,
  resolveGoogleThinkingLevel,
  resolveTranscriptionModelId,
  transcribe,
} from "./index";

describe("llm", () => {
  beforeEach(() => {
    mocks.generateText.mockClear();
    mocks.stepCountIs.mockClear();
    mocks.createOpenAI.mockClear();
    mocks.createAnthropic.mockClear();
    mocks.createMistral.mockClear();
    mocks.createGoogleGenerativeAI.mockClear();
    delete process.env.ORGOPS_LLM_STUB;
    delete process.env.OPENAI_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.MISTRAL_API_KEY;
    delete process.env.LIQUID_API_KEY;
    delete process.env.LIQUID_BASE_URL;
    delete process.env.OPENAI_COMPATIBLE_API_KEY;
    delete process.env.OPENAI_COMPATIBLE_BASE_URL;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  it("preserves SDK response history for tool-free finalization", async () => {
    const result = await generate("openrouter:test/model", [{role:"user",content:"question"}], {env:{OPENROUTER_API_KEY:"test-key"}});
    expect(result.responseMessages).toEqual([{role:"assistant",content:"mock response"}]);
  });

  it("detects completion-only OpenAI model ids", () => {
    expect(isOpenAICompletionModel("gpt-5.3-codex")).toBe(true);
    expect(isOpenAICompletionModel("gpt-3.5-turbo-instruct")).toBe(true);
    expect(isOpenAICompletionModel("gpt-4o-mini")).toBe(false);
  });

  it("detects OpenAI reasoning model ids", () => {
    expect(isOpenAIReasoningModel("gpt-5.2")).toBe(true);
    expect(isOpenAIReasoningModel("gpt-5.6")).toBe(true);
    expect(isOpenAIReasoningModel("gpt-6-terra")).toBe(true);
    expect(isOpenAIReasoningModel("o3")).toBe(true);
    expect(isOpenAIReasoningModel("openai/gpt-5")).toBe(true);
    expect(isOpenAIReasoningModel("gpt-4o-mini")).toBe(false);
  });

  it("normalizes llm style and OpenAI tools+reasoning conflict models", () => {
    expect(normalizeLlmStyle("think")).toBe("THINK");
    expect(normalizeLlmStyle("nope")).toBe("DO");
    expect(openaiChatForbidsToolsWithReasoning("gpt-5.6")).toBe(true);
    expect(openaiChatForbidsToolsWithReasoning("gpt-5.6-terra")).toBe(true);
    expect(openaiChatForbidsToolsWithReasoning("openai/gpt-5.4")).toBe(true);
    expect(openaiChatForbidsToolsWithReasoning("gpt-5.5")).toBe(false);
    expect(openaiChatForbidsToolsWithReasoning("gpt-4o-mini")).toBe(false);
  });

  it("resolves DO/THINK call options for OpenAI chat models", () => {
    const tools = {
      shell_run: { description: "run", parameters: { type: "object" } },
    };
    expect(
      resolveLlmStyleCallOptions({
        provider: "openai",
        modelName: "gpt-5.6",
        llmStyle: "DO",
        tools,
      }),
    ).toEqual({
      tools,
      providerOptions: { openai: { reasoningEffort: "none" } },
      toolsDisabledForReasoning: false,
    });
    expect(
      resolveLlmStyleCallOptions({
        provider: "openai",
        modelName: "gpt-5.6",
        llmStyle: "THINK",
        tools,
      }),
    ).toEqual({
      tools: undefined,
      providerOptions: { openai: { reasoningEffort: "medium" } },
      toolsDisabledForReasoning: true,
    });
    expect(
      resolveLlmStyleCallOptions({
        provider: "openai",
        modelName: "gpt-5.5",
        llmStyle: "THINK",
        tools,
      }),
    ).toEqual({
      tools,
      providerOptions: { openai: { reasoningEffort: "medium" } },
      toolsDisabledForReasoning: false,
    });
  });

  it("passes reasoningEffort none for DO style OpenAI reasoning models", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    process.env.OPENAI_API_KEY = "test-key";
    await generate(
      "openai:gpt-5.6",
      [{ role: "user", content: "hello" }],
      {
        llmStyle: "DO",
        tools: {
          shell_run: { description: "run", parameters: { type: "object" } },
        },
      },
    );
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        providerOptions: { openai: { reasoningEffort: "none" } },
        tools: expect.objectContaining({ shell_run: expect.any(Object) }),
      }),
    );
  });

  it("returns stub response when configured", async () => {
    process.env.ORGOPS_LLM_STUB = "1";
    const result = await generate("openai:gpt-4o-mini", [
      { role: "user", content: "hello" },
    ]);
    expect(result.text.length).toBeGreaterThan(0);
    expect(result.toolCalls).toEqual([]);
    expect(result.toolResults).toEqual([]);
  });

  it("does not fall back to process provider keys when env is injected", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    process.env.OPENAI_API_KEY = "host-key";
    await generate(
      "openai:gpt-4o-mini",
      [{ role: "user", content: "hello" }],
      { env: {} },
    );
    expect(mocks.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: undefined,
      }),
    );
  });

  it("uses injected provider keys when provided", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    process.env.OPENAI_API_KEY = "host-key";
    await generate(
      "openai:gpt-4o-mini",
      [{ role: "user", content: "hello" }],
      { env: { OPENAI_API_KEY: "scoped-key" } },
    );
    expect(mocks.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "scoped-key",
      }),
    );
  });

  it("uses injected Mistral provider keys", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    process.env.MISTRAL_API_KEY = "host-key";
    await generate(
      "mistral:mistral-small-latest",
      [{ role: "user", content: "hello" }],
      { env: { MISTRAL_API_KEY: "scoped-key" } },
    );
    expect(mocks.createMistral).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "scoped-key",
      }),
    );
  });

  it("uses Liquid as an OpenAI-compatible provider", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await generate(
      "liquid:lfm3",
      [{ role: "user", content: "hello" }],
      { env: { LIQUID_API_KEY: "liquid-key", LIQUID_BASE_URL: "https://liquid.example/v1" } },
    );
    expect(mocks.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "liquid-key",
        baseURL: "https://liquid.example/v1",
      }),
    );
  });

  it("defaults Liquid to the hosted Labs API", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await generate(
      "liquid:lfm3",
      [{ role: "user", content: "hello" }],
      { env: { LIQUID_API_KEY: "liquid-key" } },
    );
    expect(mocks.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "liquid-key",
        baseURL: "https://labs.liquid.ai/api/v1",
      }),
    );
  });

  it("uses generic OpenAI-compatible provider endpoints", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await generate(
      "openai-compatible:local-model",
      [{ role: "user", content: "hello" }],
      {
        env: {
          OPENAI_COMPATIBLE_API_KEY: "local-key",
          OPENAI_COMPATIBLE_BASE_URL: "http://127.0.0.1:8000/v1",
        },
      },
    );
    expect(mocks.createOpenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: "local-key",
        baseURL: "http://127.0.0.1:8000/v1",
      }),
    );
  });

  it("sends the configured reasoning effort to OpenAI-compatible endpoints only when set", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    const call = (effort?: "minimal" | "low" | "medium" | "high") =>
      generate("openai-compatible:thinking-model", [{ role: "user", content: "hello" }], {
        env: {
          OPENAI_COMPATIBLE_API_KEY: "local-key",
          OPENAI_COMPATIBLE_BASE_URL: "http://127.0.0.1:8000/v1",
        },
        openaiCompatibleReasoningEffort: effort,
      });
    await call("low");
    expect(mocks.generateText.mock.calls.at(-1)?.[0]).toMatchObject({
      providerOptions: { openai: { reasoningEffort: "low" } },
    });
    await call();
    expect(mocks.generateText.mock.calls.at(-1)?.[0]).not.toHaveProperty("providerOptions");
  });

  it("calls Gemini 4 Neon with high thinking by default and xhigh in Think style", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    const tools = {
      shell_run: { description: "run", parameters: { type: "object" } },
    };
    await generate(
      "google:gemini-4-neon",
      [{ role: "user", content: "hello" }],
      { env: { GOOGLE_API_KEY: "google-key" }, tools },
    );
    expect(mocks.createGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: "google-key" });
    expect(mocks.createGoogleGenerativeAI.mock.results[0]?.value).toHaveBeenCalledWith("gemini-4-neon");
    expect(mocks.generateText.mock.calls.at(-1)?.[0]).toMatchObject({
      tools: expect.objectContaining({ shell_run: expect.anything() }),
      providerOptions: { google: { thinkingConfig: { thinkingLevel: "high" } } },
    });

    await generate(
      "gemini:gemini-4-neon",
      [{ role: "user", content: "hello" }],
      { env: { GEMINI_API_KEY: "alias-key" }, llmStyle: "THINK", tools },
    );
    expect(mocks.createGoogleGenerativeAI).toHaveBeenLastCalledWith({ apiKey: "alias-key" });
    expect(mocks.generateText.mock.calls.at(-1)?.[0]).toMatchObject({
      tools: expect.objectContaining({ shell_run: expect.anything() }),
      providerOptions: { google: { thinkingConfig: { thinkingLevel: "xhigh" } } },
    });
  });

  it("prefers GOOGLE_API_KEY over GEMINI_API_KEY and leaves other Gemini models at the provider default", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    expect(resolveGoogleThinkingLevel("gemini-2.5-pro", "THINK")).toBeUndefined();
    await generate(
      "google:gemini-2.5-pro",
      [{ role: "user", content: "hello" }],
      { env: { GOOGLE_API_KEY: "google-key", GEMINI_API_KEY: "alias-key" }, llmStyle: "THINK" },
    );
    expect(mocks.createGoogleGenerativeAI).toHaveBeenCalledWith({ apiKey: "google-key" });
    expect(mocks.generateText.mock.calls.at(-1)?.[0]).not.toHaveProperty("providerOptions");
  });

  it("requires a base URL for generic OpenAI-compatible provider endpoints", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await expect(
      generate(
        "openai-compatible:local-model",
        [{ role: "user", content: "hello" }],
        { env: { OPENAI_COMPATIBLE_API_KEY: "local-key" } },
      ),
    ).rejects.toThrow("OPENAI_COMPATIBLE_BASE_URL is required");
  });

  it("rejects unsupported providers", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await expect(
      generate("foo:bar", [{ role: "user", content: "hello" }]),
    ).rejects.toThrow("Unsupported provider: foo");
  });

  it("passes a system-only prompt without an empty messages array", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await generate("openai:gpt-4o-mini", [
      { role: "system", content: "Only system guidance." },
    ]);

    expect(mocks.generateText).toHaveBeenCalledTimes(1);
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Only system guidance.",
      }),
    );
    const generateTextInput = mocks.generateText.mock.calls[0]?.[0] as
      | Record<string, unknown>
      | undefined;
    expect(generateTextInput).not.toHaveProperty("messages");
  });

  it("rejects empty prompts before calling the SDK", async () => {
    process.env.ORGOPS_LLM_STUB = "0";
    await expect(generate("openai:gpt-4o-mini", [])).rejects.toThrow(
      "LLM generate requires at least one non-empty message.",
    );
    expect(mocks.generateText).not.toHaveBeenCalled();
  });

  it("picks a transcription model from explicit config or available keys", () => {
    expect(resolveTranscriptionModelId({})).toBeNull();
    expect(resolveTranscriptionModelId({ ORGOPS_TRANSCRIPTION_MODEL: "off", MISTRAL_API_KEY: "k" })).toBeNull();
    expect(resolveTranscriptionModelId({ ORGOPS_TRANSCRIPTION_MODEL: "openai:whisper-1" })).toBe(
      "openai:whisper-1",
    );
    expect(resolveTranscriptionModelId({ ORGOPS_LLM_STUB: "1" })).toBe("stub:transcriber");
    expect(resolveTranscriptionModelId({ MISTRAL_API_KEY: "k", OPENAI_API_KEY: "k" })).toBe(
      "mistral:voxtral-mini-latest",
    );
    expect(resolveTranscriptionModelId({ OPENAI_API_KEY: "k" })).toBe("openai:gpt-4o-mini-transcribe");
  });

  it("transcribes audio with the provider transcription model", async () => {
    const audio = new Uint8Array([1, 2, 3]);
    const result = await transcribe("mistral:voxtral-mini-latest", { data: audio }, {
      env: { MISTRAL_API_KEY: "mistral-key" },
      language: "en",
    });
    expect(result).toEqual({ text: "hello team", language: "en", durationInSeconds: 1.5 });
    expect(mocks.createMistral).toHaveBeenCalledWith({ apiKey: "mistral-key" });
    expect(mocks.experimentalTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        model: { provider: "mistral-transcription", modelName: "voxtral-mini-latest" },
        audio,
        providerOptions: { mistral: { language: "en" } },
      }),
    );
  });

  it("returns a stub transcript without calling providers in stub mode", async () => {
    mocks.experimentalTranscribe.mockClear();
    const result = await transcribe("stub:transcriber", { data: new Uint8Array(32000) });
    expect(result.text).toBe("Stub transcript of 2s voice input.");
    expect(mocks.experimentalTranscribe).not.toHaveBeenCalled();
  });

  it("rejects providers without transcription support", async () => {
    await expect(
      transcribe("anthropic:claude-sonnet-4", { data: new Uint8Array([1]) }),
    ).rejects.toThrow("does not support transcription");
  });
});

describe("deployment output budget", () => {
  it.each([
    ["8192", undefined, 8192],
    ["8192", 131072, 8192],
    ["8192", 1200, 1200],
    ["invalid", 1200, 1200],
    ["0", undefined, undefined],
    ["1.5", undefined, undefined],
  ])("applies cap %s to requested %s via process.env", async (cap, requested, expected) => {
    vi.stubEnv("ORGOPS_LLM_STUB", "0");
    vi.stubEnv("ORGOPS_LLM_MAX_OUTPUT_TOKENS", cap);
    try {
      await generate("openrouter:test/model", [{ role: "user", content: "test" }], {
        maxTokens: requested,
        env: { OPENROUTER_API_KEY: "test-only" },
      });
      expect(mocks.generateText.mock.calls.at(-1)?.[0].maxOutputTokens).toBe(expected);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads ORGOPS_LLM_MAX_OUTPUT_TOKENS from options.env overrides", async () => {
    vi.stubEnv("ORGOPS_LLM_STUB", "0");
    try {
      await generate("openrouter:test/model", [{ role: "user", content: "test" }], {
        maxTokens: 16000,
        env: {
          OPENROUTER_API_KEY: "test-only",
          ORGOPS_LLM_MAX_OUTPUT_TOKENS: "4096",
        },
      });
      expect(mocks.generateText.mock.calls.at(-1)?.[0].maxOutputTokens).toBe(4096);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
