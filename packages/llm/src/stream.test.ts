import { APICallError, jsonSchema, simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Provider-level shapes (LanguageModelV3*), kept local so the test needs no extra packages.
type LanguageModelV3Usage = {
  inputTokens: {
    total: number | undefined;
    noCache: number | undefined;
    cacheRead: number | undefined;
    cacheWrite: number | undefined;
  };
  outputTokens: { total: number | undefined; text: number | undefined; reasoning: number | undefined };
};
type LanguageModelV3Content =
  | { type: "text"; text: string }
  | { type: "tool-call"; toolCallId: string; toolName: string; input: string };
type LanguageModelV3StreamPart = { type: string; [key: string]: unknown };

// Real AI SDK (generateText/streamText); only the provider factory hands out a mock model.
const models = vi.hoisted(() => ({ current: null as unknown }));
vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: () => ({ chat: () => models.current, completion: () => models.current }),
}));

import { generate, type GenerateStreamPart } from "./index";

const env = { OPENAI_API_KEY: "test-key" };

function usage(input: number, output: number): LanguageModelV3Usage {
  return {
    inputTokens: { total: input, noCache: input, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: output, text: output, reasoning: undefined },
  };
}

type StepScript = {
  content: LanguageModelV3Content[];
  finishReason: "stop" | "tool-calls";
  usage: LanguageModelV3Usage;
};

const toolStep: StepScript = {
  content: [
    { type: "text", text: "Checking." },
    { type: "tool-call", toolCallId: "call-1", toolName: "lookup", input: '{"q":"weather"}' },
  ],
  finishReason: "tool-calls",
  usage: usage(10, 5),
};
const answerStep: StepScript = {
  content: [{ type: "text", text: '{"turnStatus":"WORK_FULLY_COMPLETE","payload":{"text":"Sunny."}}' }],
  finishReason: "stop",
  usage: usage(20, 7),
};

function streamParts(step: StepScript): LanguageModelV3StreamPart[] {
  const parts: LanguageModelV3StreamPart[] = [{ type: "stream-start", warnings: [] }];
  for (const [index, part] of step.content.entries()) {
    if (part.type === "text") {
      const id = `text-${index}`;
      parts.push({ type: "text-start", id });
      // Split into small chunks like a provider would.
      for (const chunk of part.text.match(/.{1,6}/gs) ?? []) {
        parts.push({ type: "text-delta", id, delta: chunk });
      }
      parts.push({ type: "text-end", id });
    } else if (part.type === "tool-call") {
      parts.push({ type: "tool-input-start", id: part.toolCallId, toolName: part.toolName });
      parts.push({ type: "tool-input-delta", id: part.toolCallId, delta: part.input });
      parts.push({ type: "tool-input-end", id: part.toolCallId });
      parts.push(part);
    }
  }
  parts.push({
    type: "finish",
    finishReason: { unified: step.finishReason, raw: step.finishReason },
    usage: step.usage,
    providerMetadata: { openai: { step: step.finishReason } },
  });
  return parts;
}

function scriptedModel(steps: StepScript[]) {
  let generateCall = 0;
  let streamCall = 0;
  return new MockLanguageModelV3({
    doGenerate: async () => {
      const step = steps[generateCall++]!;
      return {
        content: step.content as any,
        finishReason: { unified: step.finishReason, raw: step.finishReason },
        usage: step.usage,
        providerMetadata: { openai: { step: step.finishReason } },
        warnings: [],
      };
    },
    doStream: async () => ({
      stream: simulateReadableStream({ chunks: streamParts(steps[streamCall++]!) as any[] }),
    }),
  });
}

const tools = {
  lookup: {
    description: "Look something up",
    inputSchema: jsonSchema<{ q: string }>({
      type: "object",
      properties: { q: { type: "string" } },
      required: ["q"],
    }),
    execute: async ({ q }: { q: string }) => ({ answer: `${q}: sunny` }),
  },
};

describe("generate streaming path", () => {
  beforeEach(() => {
    models.current = null;
  });

  it("returns the same result as generateText, plus timing", async () => {
    models.current = scriptedModel([toolStep, answerStep]);
    const plain = await generate("openai:gpt-4o-mini", [{ role: "user", content: "weather?" }], {
      env,
      tools,
      maxSteps: 5,
    });

    models.current = scriptedModel([toolStep, answerStep]);
    const parts: GenerateStreamPart[] = [];
    const streamed = await generate("openai:gpt-4o-mini", [{ role: "user", content: "weather?" }], {
      env,
      tools,
      maxSteps: 5,
      onStream: (part) => parts.push(part),
    });

    const { timing, ...streamedResult } = streamed;
    expect(plain.timing).toBeUndefined();
    expect(streamedResult).toEqual(plain);
    expect(streamed.text).toBe(answerStep.content[0]!.type === "text" ? answerStep.content[0].text : "");
    // Usage counts every step of the tool loop; the final step's own usage is kept apart.
    expect(streamed.usage).toMatchObject({ inputTokens: 30, outputTokens: 12, totalTokens: 42 });
    expect(streamed.lastStepUsage).toMatchObject({ inputTokens: 20, outputTokens: 7, totalTokens: 27 });
    expect(streamed.responseMessages?.length).toBe(plain.responseMessages?.length);

    expect(parts.filter((part) => part.type === "step-start")).toEqual([
      { type: "step-start", step: 0 },
      { type: "step-start", step: 1 },
    ]);
    expect(parts).toContainEqual({ type: "tool-input-start", step: 0, id: "call-1", toolName: "lookup" });
    expect(parts).toContainEqual({ type: "tool-input-delta", step: 0, id: "call-1", delta: '{"q":"weather"}' });
    expect(parts).toContainEqual({ type: "tool-call", step: 0, id: "call-1", toolName: "lookup" });
    expect(parts).toContainEqual({ type: "step-finish", step: 0, finishReason: "tool-calls" });
    expect(parts.at(-1)).toEqual({ type: "step-finish", step: 1, finishReason: "stop" });
    const finalText = parts
      .filter((part): part is Extract<GenerateStreamPart, { type: "text-delta" }> => part.type === "text-delta" && part.step === 1)
      .map((part) => part.delta)
      .join("");
    expect(finalText).toBe(streamed.text);

    expect(timing).toBeDefined();
    expect(timing!.requestStartedAt).toBeGreaterThan(0);
    expect(timing!.firstChunkMs).toBeGreaterThanOrEqual(0);
    expect(timing!.firstTextMs).toBeGreaterThanOrEqual(timing!.firstChunkMs!);
    expect(timing!.totalMs).toBeGreaterThanOrEqual(timing!.firstTextMs!);
    expect(timing!.steps.map((step) => step.step)).toEqual([0, 1]);
    expect(timing!.steps[1]!.firstTextMs).toBeGreaterThanOrEqual(timing!.steps[1]!.startedMs);
  });

  it("rethrows the original provider error object", async () => {
    const providerError = new APICallError({
      message: "This model does not support image input",
      url: "https://api.openai.com/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 400,
      isRetryable: false,
    });
    const failing = () =>
      new MockLanguageModelV3({
        doGenerate: async () => {
          throw providerError;
        },
        doStream: async () => {
          throw providerError;
        },
      });

    models.current = failing();
    const plainError = await generate("openai:gpt-4o-mini", [{ role: "user", content: "hi" }], { env }).catch(
      (error: unknown) => error,
    );
    models.current = failing();
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const streamedError = await generate("openai:gpt-4o-mini", [{ role: "user", content: "hi" }], {
      env,
      onStream: () => {},
    }).catch((error: unknown) => error);
    expect(streamedError).toBe(providerError);
    expect(plainError).toBe(providerError);
    // The default streamText onError (console.error) is replaced.
    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("stops at a mid-stream error without running later steps", async () => {
    const streamError = new Error("overloaded");
    const execute = vi.fn(async () => ({ ok: true }));
    let calls = 0;
    models.current = new MockLanguageModelV3({
      doStream: async () => {
        calls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start", warnings: [] },
              { type: "text-start", id: "t" },
              { type: "text-delta", id: "t", delta: "Partial" },
              { type: "error", error: streamError },
            ] satisfies LanguageModelV3StreamPart[] as any[],
          }),
        };
      },
    });
    await expect(
      generate("openai:gpt-4o-mini", [{ role: "user", content: "hi" }], {
        env,
        tools: { lookup: { ...tools.lookup, execute } },
        maxSteps: 5,
        onStream: () => {},
      }),
    ).rejects.toBe(streamError);
    expect(calls).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rethrows the abort reason when the caller aborts", async () => {
    const controller = new AbortController();
    const reason = new Error("stopped by participant");
    models.current = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "Hel" },
            { type: "text-delta", id: "t", delta: "lo" },
            { type: "text-end", id: "t" },
            { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage(1, 1) },
          ] satisfies LanguageModelV3StreamPart[] as any[],
          chunkDelayInMs: 20,
        }),
      }),
    });
    await expect(
      generate("openai:gpt-4o-mini", [{ role: "user", content: "hi" }], {
        env,
        abortSignal: controller.signal,
        onStream: (part) => {
          if (part.type === "text-delta") controller.abort(reason);
        },
      }),
    ).rejects.toBe(reason);
  });

  it("keeps streaming when a listener throws", async () => {
    models.current = scriptedModel([answerStep]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = await generate("openai:gpt-4o-mini", [{ role: "user", content: "hi" }], {
      env,
      onStream: () => {
        throw new Error("listener bug");
      },
    });
    expect(result.text).toContain("Sunny.");
    warn.mockRestore();
  });
});


describe("tool response history reuse", () => {
  it.each([false, true])("keeps optional tool fields JSON-safe for correction calls (stream=%s)", async (stream) => {
    models.current = scriptedModel([toolStep, answerStep, answerStep]);
    const output = { eventTypes: [{ type: "example", payloadExample: undefined }], values: [undefined, 1], ok: true };
    const result = await generate("openai:test", [{ role: "user", content: "Check the registry" }], {
      env,
      maxSteps: 2,
      ...(stream ? { onStream: () => {} } : {}),
      tools: { lookup: { ...tools.lookup, execute: async () => output } },
    });
    const toolMessage = result.responseMessages?.find((message) => message.role === "tool");
    expect(toolMessage?.content).toEqual(expect.arrayContaining([expect.objectContaining({
      type: "tool-result",
      output: { type: "json", value: { eventTypes: [{ type: "example" }], values: [null, 1], ok: true } },
    })]));
    expect(Object.hasOwn(output.eventTypes[0]!, "payloadExample")).toBe(true);
    expect(output.values[0]).toBeUndefined();
    // Real SDK prompt validation runs again, as it does on a runner correction.
    models.current = scriptedModel([answerStep]);
    const correction = await generate("openai:test", [
      { role: "user", content: "Check the registry" },
      ...result.responseMessages!,
      { role: "user", content: "Finish with a status" },
    ], { env });
    expect(correction.text).toContain("WORK_FULLY_COMPLETE");
  });
});
