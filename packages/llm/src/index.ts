import { asSchema, experimental_transcribe, generateText, stepCountIs, streamText } from "ai";
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createMistral } from "@ai-sdk/mistral";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { ImagePart, ModelMessage, TextPart } from "ai";
import {
  generateWithOpenAIRealtime,
  isOpenAIRealtimeModel,
  splitRealtimeInstructions,
} from "./openai-realtime";
import { generateWithBedrock } from "./bedrock";
import { claudeModelRejectsTemperature } from "./claude-models";

export { isOpenAIRealtimeModel } from "./openai-realtime";
export { parsePartialJson } from "ai";
export { signAwsV4Request, buildBedrockCanonicalUri, generateWithBedrock } from "./bedrock";
export { claudeModelRejectsTemperature } from "./claude-models";

export type LlmMessage = ModelMessage;

export type LlmTextPart = TextPart;
export type LlmImagePart = ImagePart;
export type LlmToolResultOutput =
  | { type: "text"; value: string; providerOptions?: unknown }
  | { type: "json"; value: unknown; providerOptions?: unknown }
  | { type: "execution-denied"; reason?: string; providerOptions?: unknown }
  | { type: "error-text"; value: string; providerOptions?: unknown }
  | { type: "error-json"; value: unknown; providerOptions?: unknown }
  | { type: "content"; value: Array<Record<string, unknown>> };
export type LlmToolContent = Array<{
  type: "tool-result";
  toolCallId: string;
  toolName: string;
  output: LlmToolResultOutput;
  providerOptions?: unknown;
}>;

export type LlmMessageContent = LlmMessage["content"];

export type LlmStyle = "DO" | "THINK";
export type OpenAICompatibleReasoningEffort = "minimal" | "low" | "medium" | "high";
export type GoogleThinkingLevel = "high" | "xhigh";

export type GenerateOptions = {
  temperature?: number;
  maxTokens?: number;
  /** Maximum tool-loop steps for AI SDK generateText. */
  maxSteps?: number;
  tools?: Record<string, LlmTool>;
  /**
   * DO = prefer tools/action (disables OpenAI reasoning effort).
   * THINK = prefer reasoning (may disable tools on OpenAI chat models that forbid tools+reasoning).
   */
  llmStyle?: LlmStyle;
  /** Per-agent reasoning effort for generic OpenAI-compatible endpoints. */
  openaiCompatibleReasoningEffort?: OpenAICompatibleReasoningEffort;
  abortSignal?: AbortSignal;
  /** Env vars for API keys etc.; overrides process.env when set. Used by the runner to inject scoped secrets. */
  env?: Record<string, string | undefined>;
  /** Optional hook called between model steps to append fresh messages. */
  pullMessages?: () => Promise<LlmMessage[] | undefined>;
  /**
   * Receives model output while it is generated. Only AI SDK providers stream; when set,
   * generate() uses streamText and returns the same result shape plus `timing`.
   * Bedrock and OpenAI realtime models ignore it.
   */
  onStream?: (part: GenerateStreamPart) => void;
};

export type GenerateStreamPart =
  | { type: "step-start"; step: number }
  | { type: "text-delta"; step: number; delta: string }
  /** A tool call's JSON arguments start streaming (providers that stream tool input). */
  | { type: "tool-input-start"; step: number; id: string; toolName: string }
  | { type: "tool-input-delta"; step: number; id: string; delta: string }
  | { type: "tool-call"; step: number; id?: string; toolName?: string }
  | { type: "step-finish"; step: number; finishReason?: string };

export type GenerateStepTiming = {
  step: number;
  /** Milliseconds from request start. */
  startedMs: number;
  firstChunkMs?: number;
  firstTextMs?: number;
  finishedMs?: number;
};

export type GenerateTiming = {
  /** Epoch milliseconds when the request was issued. */
  requestStartedAt: number;
  /** First streamed chunk of any kind (text, reasoning, tool input). */
  firstChunkMs?: number;
  /** First visible text delta. */
  firstTextMs?: number;
  totalMs: number;
  steps: GenerateStepTiming[];
};

export type LlmUsage = {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  [key: string]: unknown;
};

export type GenerateResult = {
  text: string;
  /** Assistant/tool history for a bounded, tool-free final summary. */
  responseMessages?: LlmMessage[];
  toolCalls?: unknown[];
  toolResults?: unknown[];
  finishReason?: string;
  /** Tokens of the whole call, every tool-loop step included (what the call cost). */
  usage?: LlmUsage;
  /**
   * Tokens of the final step alone, when the provider reports steps separately. Its input
   * tokens are the size of the context the model last saw.
   */
  lastStepUsage?: LlmUsage;
  providerMetadata?: unknown;
  /** Present when the call streamed (GenerateOptions.onStream). */
  timing?: GenerateTiming;
};

export type LlmTool = {
  description?: string;
  parameters?: unknown;
  inputSchema?: unknown;
  execute?: (args: any) => Promise<unknown> | unknown;
};

const PROVIDER_SECRET_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "LIQUID_API_KEY",
  "LIQUID_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_BASE_URL",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_BEDROCK_ENDPOINT",
] as const;

function normalizeToolsForSdk(tools?: Record<string, LlmTool>) {
  if (!tools) return undefined;
  return Object.fromEntries(
    Object.entries(tools).map(([name, tool]) => [
      name,
      {
        description: tool.description,
        // AI SDK v6 uses inputSchema; keep backwards compatibility with parameters.
        inputSchema: (tool as { inputSchema?: unknown }).inputSchema ?? tool.parameters,
        execute: tool.execute,
        // SDK response history is reused by correction/finalization calls. Its
        // JSON schema rejects nested undefined values from optional tool fields.
        toModelOutput: ({ output }: { output: unknown }) =>
          typeof output === "string"
            ? { type: "text" as const, value: output }
            : { type: "json" as const, value: JSON.parse(JSON.stringify(output) ?? "null") },
      },
    ])
  ) as Record<string, any>;
}

/** JSON Schema for a tool's parameters (zod or JSON schema), for wire protocols outside the AI SDK. */
export async function toolParametersJsonSchema(tool: LlmTool): Promise<Record<string, unknown>> {
  const parameters = tool.inputSchema ?? tool.parameters;
  if (!parameters) return { type: "object", properties: {} };
  const schema = await asSchema(parameters as any).jsonSchema;
  const { $schema: _ignored, ...rest } = schema as Record<string, unknown>;
  return rest;
}

export function isOpenAICompletionModel(modelName: string) {
  return /(codex|instruct)/i.test(modelName);
}

function openaiModelBaseName(modelName: string) {
  const normalized = modelName.trim().toLowerCase();
  return normalized.includes("/")
    ? normalized.slice(normalized.lastIndexOf("/") + 1)
    : normalized;
}

export function isOpenAIReasoningModel(modelName: string) {
  const normalized = modelName.trim().toLowerCase();
  const vendorQualifiedName = openaiModelBaseName(modelName);
  return (
    /^(gpt-5(\.|-|$)|gpt-6(\.|-|$)|o[1-9](\.|-|$))/i.test(normalized) ||
    /^(gpt-5(\.|-|$)|gpt-6(\.|-|$)|o[1-9](\.|-|$))/i.test(vendorQualifiedName)
  );
}

export function normalizeLlmStyle(value: unknown, fallback: LlmStyle = "DO"): LlmStyle {
  const normalized =
    typeof value === "string" && value.trim() ? value.trim().toUpperCase() : fallback;
  return normalized === "THINK" ? "THINK" : "DO";
}

/**
 * OpenAI Chat Completions rejects function tools when reasoning_effort is not `none`
 * for GPT-5.4+ / GPT-5.6 / GPT-6 families. Responses API is the long-term fix.
 */
export function openaiChatForbidsToolsWithReasoning(modelName: string) {
  const base = openaiModelBaseName(modelName);
  if (/^gpt-6(\.|-|$)/i.test(base)) return true;
  // GPT-5.4 and GPT-5.6+ reject tools + non-none reasoning on Chat Completions.
  // GPT-5.5 still allows the combination in practice.
  if (/^gpt-5\.4(\.|-|$)/i.test(base)) return true;
  if (/^gpt-5\.([6-9]|\d{2,})(\.|-|$)/i.test(base)) return true;
  return false;
}

export function resolveLlmStyleCallOptions(input: {
  provider: string;
  modelName: string;
  llmStyle?: LlmStyle;
  tools?: Record<string, LlmTool>;
}): {
  tools?: Record<string, LlmTool>;
  providerOptions?: { openai?: { reasoningEffort: "none" | "medium" } };
  toolsDisabledForReasoning: boolean;
} {
  const style = normalizeLlmStyle(input.llmStyle);
  const hasTools = Boolean(input.tools && Object.keys(input.tools).length > 0);
  const usesOpenAIChatSurface =
    input.provider === "openai" || input.provider === "openrouter";
  const isReasoning = usesOpenAIChatSurface && isOpenAIReasoningModel(input.modelName);
  if (!isReasoning) {
    return { tools: input.tools, toolsDisabledForReasoning: false };
  }

  if (style === "DO") {
    return {
      tools: input.tools,
      providerOptions: { openai: { reasoningEffort: "none" } },
      toolsDisabledForReasoning: false,
    };
  }

  const mustStripTools =
    hasTools && openaiChatForbidsToolsWithReasoning(input.modelName);
  return {
    tools: mustStripTools ? undefined : input.tools,
    providerOptions: { openai: { reasoningEffort: "medium" } },
    toolsDisabledForReasoning: mustStripTools,
  };
}

/** Gemini 4 Neon: Do uses the default `high` level; Think requests `xhigh`. */
export function resolveGoogleThinkingLevel(
  modelName: string,
  llmStyle?: LlmStyle,
): GoogleThinkingLevel | undefined {
  const normalized = modelName.trim().toLowerCase();
  if (normalized !== "gemini-4-neon" && !normalized.startsWith("gemini-4-neon-")) {
    return undefined;
  }
  return normalizeLlmStyle(llmStyle) === "THINK" ? "xhigh" : "high";
}

function googleApiKey(env: Record<string, string | undefined>) {
  return env.GOOGLE_API_KEY?.trim() || env.GEMINI_API_KEY?.trim();
}

function normalizeProvider(provider: string) {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "claude") return "anthropic";
  if (normalized === "or") return "openrouter";
  if (normalized === "mistralai") return "mistral";
  if (normalized === "liquidai") return "liquid";
  if (normalized === "gemini") return "google";
  if (normalized === "openai_compatible" || normalized === "openai-compatible") return "openai-compatible";
  if (
    normalized === "bedrock" ||
    normalized === "aws-bedrock" ||
    normalized === "aws_bedrock" ||
    normalized === "amazon-bedrock" ||
    normalized === "amazon_bedrock"
  ) {
    return "bedrock";
  }
  return normalized;
}

function textFromContent(content: LlmMessageContent): string {
  if (typeof content === "string") return content;
  return content
    .filter((part): part is LlmTextPart => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

function splitSystemMessages(messages: LlmMessage[]) {
  const systemBlocks: string[] = [];
  const nonSystemMessages: LlmMessage[] = [];
  for (const message of messages) {
    if (message.role === "system") {
      const text = typeof message.content === "string" ? message.content : textFromContent(message.content);
      if (!text) continue;
      // Keep leading system instructions in `system`, but preserve post-conversation system
      // events (e.g. process.output, process.exited, scheduled triggers) in chronological order
      // as user turns so providers like Google Gemini never see a request ending on `assistant`.
      if (nonSystemMessages.length === 0) {
        systemBlocks.push(text);
      } else {
        nonSystemMessages.push({ role: "user", content: text });
      }
      continue;
    }
    nonSystemMessages.push(message);
  }
  if (
    nonSystemMessages.length > 0 &&
    nonSystemMessages[nonSystemMessages.length - 1]?.role === "assistant"
  ) {
    nonSystemMessages.push({
      role: "user",
      content: "Continue based on the latest system context and channel state.",
    });
  }
  return {
    system: systemBlocks.length > 0 ? systemBlocks.join("\n\n") : undefined,
    messages: nonSystemMessages,
  };
}

function buildPromptArgs(splitMessages: ReturnType<typeof splitSystemMessages>) {
  if (splitMessages.messages.length > 0) {
    return {
      system: splitMessages.system,
      messages: splitMessages.messages as any,
    };
  }
  const prompt = splitMessages.system?.trim();
  if (!prompt) {
    throw new Error("LLM generate requires at least one non-empty message.");
  }
  return { prompt };
}

function readTokenCount(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return Math.max(0, Math.floor(value));
    }
  }
  return undefined;
}

function normalizeUsage(value: unknown): LlmUsage | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const usage: LlmUsage = { ...record };
  const inputTokens = readTokenCount(record, ["inputTokens", "promptTokens", "prompt_tokens"]);
  const outputTokens = readTokenCount(record, [
    "outputTokens",
    "completionTokens",
    "completion_tokens",
  ]);
  const totalTokens = readTokenCount(record, ["totalTokens", "total_tokens"]);
  const reasoningTokens = readTokenCount(record, ["reasoningTokens", "reasoning_tokens"]);
  const cachedInputTokens = readTokenCount(record, [
    "cachedInputTokens",
    "cachedPromptTokens",
    "cached_input_tokens",
    "cached_prompt_tokens",
  ]);
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens;
  if (cachedInputTokens !== undefined) usage.cachedInputTokens = cachedInputTokens;
  return usage;
}

function resolveProviderEnv(overrides?: Record<string, string | undefined>) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    ...(overrides ?? {}),
  };
  if (overrides) {
    for (const key of PROVIDER_SECRET_ENV_KEYS) {
      if (!(key in overrides)) delete env[key];
    }
  }
  return env;
}

export const STUB_TRANSCRIPTION_MODEL_ID = "stub:transcriber";

export type TranscribeOptions = {
  env?: Record<string, string | undefined>;
  abortSignal?: AbortSignal;
  language?: string;
};

export type TranscribeResult = {
  text: string;
  language?: string;
  durationInSeconds?: number;
};

/**
 * Picks the speech-to-text model used by the channel transcriber.
 * ORGOPS_TRANSCRIPTION_MODEL wins ("off" disables); otherwise the first provider with a key.
 */
export function resolveTranscriptionModelId(
  envInput?: Record<string, string | undefined>,
): string | null {
  const env = envInput ?? process.env;
  const explicit = String(env.ORGOPS_TRANSCRIPTION_MODEL ?? "").trim();
  if (explicit.toLowerCase() === "off") return null;
  if (explicit) return explicit;
  if (env.ORGOPS_LLM_STUB === "1") return STUB_TRANSCRIPTION_MODEL_ID;
  if (env.MISTRAL_API_KEY) return "mistral:voxtral-mini-latest";
  if (env.OPENAI_API_KEY) return "openai:gpt-4o-mini-transcribe";
  return null;
}

export async function transcribe(
  modelId: string,
  audio: { data: Uint8Array },
  options: TranscribeOptions = {},
): Promise<TranscribeResult> {
  const env = resolveProviderEnv(options.env);
  if (modelId === STUB_TRANSCRIPTION_MODEL_ID || env.ORGOPS_LLM_STUB === "1") {
    const seconds = Math.max(1, Math.round(audio.data.byteLength / 16000));
    return { text: `Stub transcript of ${seconds}s voice input.` };
  }
  const separator = modelId.indexOf(":");
  const rawProvider = separator > 0 ? modelId.slice(0, separator) : "";
  const modelName = separator > 0 ? modelId.slice(separator + 1) : "";
  if (!rawProvider || !modelName) {
    throw new Error(`Invalid transcription modelId: ${modelId}. Expected "provider:model".`);
  }
  const provider = normalizeProvider(rawProvider);
  let model: any;
  if (provider === "openai") {
    model = createOpenAI({ apiKey: env.OPENAI_API_KEY }).transcription(modelName);
  } else if (provider === "mistral") {
    model = createMistral({ apiKey: env.MISTRAL_API_KEY }).transcription(modelName);
  } else {
    throw new Error(`Provider ${rawProvider} does not support transcription in OrgOps.`);
  }
  const language = options.language?.trim();
  const result = await experimental_transcribe({
    model,
    audio: audio.data,
    abortSignal: options.abortSignal,
    ...(language ? { providerOptions: { [provider]: { language } } } : {}),
  });
  return {
    text: result.text.trim(),
    ...(result.language ? { language: result.language } : {}),
    ...(typeof result.durationInSeconds === "number"
      ? { durationInSeconds: result.durationInSeconds }
      : {}),
  };
}

export async function generate(
  modelId: string,
  messages: LlmMessage[],
  options: GenerateOptions = {},
): Promise<GenerateResult> {
  const env = resolveProviderEnv(options.env);
  if (env.ORGOPS_LLM_STUB === "1") {
    return { text: "LLM stub response.", toolCalls: [], toolResults: [] };
  }

  const separator = modelId.indexOf(":");
  const rawProvider = separator > 0 ? modelId.slice(0, separator) : "";
  const modelName = separator > 0 ? modelId.slice(separator + 1) : "";
  if (!rawProvider || !modelName) {
    throw new Error(`Invalid modelId format: ${modelId}. Expected "provider:model".`);
  }
  const provider = normalizeProvider(rawProvider);

  if (provider === "bedrock") {
    const result = await generateWithBedrock(modelName, messages, options, env, {
      toolJsonSchema: toolParametersJsonSchema,
    });
    return { ...result, usage: normalizeUsage(result.usage) };
  }

  if (provider === "openai" && isOpenAIRealtimeModel(modelName)) {
    const splitRealtime = splitRealtimeInstructions(messages);
    const result = await generateWithOpenAIRealtime(
      modelName,
      splitRealtime.instructions,
      splitRealtime.messages,
      { ...options, apiKey: env.OPENAI_API_KEY ?? "" },
      { toolJsonSchema: toolParametersJsonSchema },
    );
    return { ...result, usage: normalizeUsage(result.usage) };
  }

  let model: any;
  if (provider === "openai") {
    const openai = createOpenAI({ apiKey: env.OPENAI_API_KEY });
    const useCompletionModel = isOpenAICompletionModel(modelName);
    if (
      useCompletionModel &&
      options.tools &&
      Object.keys(options.tools).length > 0
    ) {
      throw new Error(
        `OpenAI completion model "${modelName}" does not support tools in this runtime. Use a chat model (e.g. gpt-4o-mini) when passing tools.`,
      );
    }
    model = useCompletionModel ? openai.completion(modelName) : openai.chat(modelName);
  } else if (provider === "openrouter") {
    const openrouter = createOpenAI({
      apiKey: env.OPENROUTER_API_KEY,
      baseURL: env.OPENROUTER_BASE_URL || "https://openrouter.ai/api/v1",
      headers: {
        ...(env.OPENROUTER_HTTP_REFERER ? { "HTTP-Referer": env.OPENROUTER_HTTP_REFERER } : {}),
        ...(env.OPENROUTER_APP_TITLE ? { "X-Title": env.OPENROUTER_APP_TITLE } : {}),
      },
    });
    model = openrouter.chat(modelName);
  } else if (provider === "anthropic") {
    const anthropic = createAnthropic({ apiKey: env.ANTHROPIC_API_KEY });
    model = anthropic(modelName);
  } else if (provider === "mistral") {
    const mistral = createMistral({ apiKey: env.MISTRAL_API_KEY });
    model = mistral(modelName);
  } else if (provider === "liquid") {
    const liquid = createOpenAI({
      apiKey: env.LIQUID_API_KEY,
      baseURL: env.LIQUID_BASE_URL || "https://labs.liquid.ai/api/v1",
    });
    model = liquid.chat(modelName);
  } else if (provider === "google") {
    const google = createGoogleGenerativeAI({ apiKey: googleApiKey(env) });
    model = google(modelName);
  } else if (provider === "openai-compatible") {
    const baseURL = env.OPENAI_COMPATIBLE_BASE_URL?.trim();
    if (!baseURL) {
      throw new Error("OPENAI_COMPATIBLE_BASE_URL is required for openai-compatible models.");
    }
    const compatible = createOpenAI({
      apiKey: env.OPENAI_COMPATIBLE_API_KEY,
      baseURL,
    });
    model = compatible.chat(modelName);
  } else {
    throw new Error(`Unsupported provider: ${rawProvider}`);
  }
  const compatibleReasoningEffort =
    provider === "openai-compatible" ? options.openaiCompatibleReasoningEffort : undefined;
  const googleThinkingLevel =
    provider === "google" ? resolveGoogleThinkingLevel(modelName, options.llmStyle) : undefined;

  const styleCall = resolveLlmStyleCallOptions({
    provider,
    modelName,
    llmStyle: options.llmStyle,
    tools: options.tools,
  });
  const promptMessages =
    styleCall.toolsDisabledForReasoning
      ? [
          ...messages,
          {
            role: "system" as const,
            content: [
              "This turn is in THINK style: host tools are disabled because this model cannot combine tools with reasoning on Chat Completions.",
              "Reason carefully, then return exactly one final JSON event object (or plain text when the channel expects it).",
            ].join(" "),
          },
        ]
      : messages;
  const splitMessages = splitSystemMessages(promptMessages);
  const shouldSendTemperature =
    options.temperature !== undefined &&
    !(
      (provider === "openai" || provider === "openrouter") &&
      isOpenAIReasoningModel(modelName)
    ) &&
    !claudeModelRejectsTemperature(modelName);

  const callArgs = {
    model,
    ...buildPromptArgs(splitMessages),
    ...(shouldSendTemperature ? { temperature: options.temperature } : {}),
    maxOutputTokens: options.maxTokens,
    ...(options.maxSteps !== undefined && Number.isFinite(options.maxSteps) && options.maxSteps > 0
      ? { stopWhen: stepCountIs(Math.floor(options.maxSteps)) }
      : {}),
    tools: normalizeToolsForSdk(styleCall.tools),
    ...(styleCall.providerOptions
      ? { providerOptions: styleCall.providerOptions }
      : googleThinkingLevel
        ? {
            providerOptions: {
              google: { thinkingConfig: { thinkingLevel: googleThinkingLevel } },
            },
          }
        : compatibleReasoningEffort
          ? { providerOptions: { openai: { reasoningEffort: compatibleReasoningEffort } } }
          : {}),
    abortSignal: options.abortSignal,
  } as Parameters<typeof generateText>[0];
  if (options.onStream) {
    return streamGenerate(callArgs, options.onStream, options.abortSignal);
  }
  const result = await generateText(callArgs);
  return toGenerateResult(result, result.totalUsage);
}

type SdkStepLike = {
  text: string;
  response?: { messages?: unknown };
  toolCalls?: unknown[];
  toolResults?: unknown[];
  finishReason?: string;
  usage?: unknown;
  providerMetadata?: unknown;
};

// generateText's result getters all read its final step, so the same mapping serves the
// streamText final step: both paths report identical text, history and usage. `usage` is
// the total over all steps; the final step's own usage is kept as `lastStepUsage`.
function toGenerateResult(result: SdkStepLike, totalUsage: unknown): GenerateResult {
  const lastStepUsage = normalizeUsage(result.usage);
  return {
    text: result.text,
    responseMessages: result.response?.messages as LlmMessage[] | undefined,
    toolCalls: result.toolCalls,
    toolResults: result.toolResults,
    finishReason: result.finishReason,
    usage: normalizeUsage(totalUsage) ?? lastStepUsage,
    ...(lastStepUsage ? { lastStepUsage } : {}),
    providerMetadata: result.providerMetadata,
  };
}

async function streamGenerate(
  callArgs: Parameters<typeof generateText>[0],
  onStream: (part: GenerateStreamPart) => void,
  abortSignal?: AbortSignal,
): Promise<GenerateResult> {
  const requestStartedAt = Date.now();
  const startedAt = performance.now();
  const elapsed = () => Math.round(performance.now() - startedAt);
  // generateText throws on the first provider error; streamText reports errors as
  // stream parts instead. Keep the first one, stop the stream (no further steps or tool
  // calls), and rethrow the original object so callers' error checks still match.
  const stopOnError = new AbortController();
  let streamError: { error: unknown } | null = null;
  const recordError = (error: unknown) => {
    if (streamError) return;
    streamError = { error };
    stopOnError.abort();
  };
  const timing: GenerateTiming = { requestStartedAt, totalMs: 0, steps: [] };
  let currentStep: GenerateStepTiming | null = null;
  const markChunk = (text: boolean) => {
    const at = elapsed();
    timing.firstChunkMs ??= at;
    if (currentStep) currentStep.firstChunkMs ??= at;
    if (!text) return;
    timing.firstTextMs ??= at;
    if (currentStep) currentStep.firstTextMs ??= at;
  };
  const emit = (part: GenerateStreamPart) => {
    try {
      onStream(part);
    } catch (error) {
      console.warn("llm.stream.listener_failed", error);
    }
  };

  const result = streamText({
    ...callArgs,
    abortSignal: abortSignal ? AbortSignal.any([abortSignal, stopOnError.signal]) : stopOnError.signal,
    onError: ({ error }) => recordError(error),
  } as Parameters<typeof streamText>[0]);

  let stepIndex = -1;
  try {
    for await (const part of result.fullStream) {
      if (streamError) break;
      switch (part.type) {
        case "start-step":
          stepIndex += 1;
          currentStep = { step: stepIndex, startedMs: elapsed() };
          timing.steps.push(currentStep);
          emit({ type: "step-start", step: stepIndex });
          break;
        case "text-delta":
          markChunk(true);
          if (part.text) emit({ type: "text-delta", step: stepIndex, delta: part.text });
          break;
        case "reasoning-delta":
          markChunk(false);
          break;
        case "tool-input-start":
          markChunk(false);
          emit({ type: "tool-input-start", step: stepIndex, id: part.id, toolName: part.toolName });
          break;
        case "tool-input-delta":
          markChunk(false);
          if (part.delta) emit({ type: "tool-input-delta", step: stepIndex, id: part.id, delta: part.delta });
          break;
        case "tool-call":
          markChunk(false);
          emit({ type: "tool-call", step: stepIndex, id: part.toolCallId, toolName: part.toolName });
          break;
        case "finish-step":
          if (currentStep) currentStep.finishedMs = elapsed();
          emit({ type: "step-finish", step: stepIndex, finishReason: part.finishReason });
          break;
        case "error":
          recordError(part.error);
          break;
        default:
          break;
      }
    }
  } catch (error) {
    recordError(error);
  }
  if (abortSignal?.aborted) throw abortSignal.reason;
  if (streamError) throw (streamError as { error: unknown }).error;
  const steps = await result.steps;
  const finalStep = steps[steps.length - 1];
  if (!finalStep) throw new Error("LLM stream finished without a step.");
  const totalUsage = await result.totalUsage;
  timing.totalMs = elapsed();
  return { ...toGenerateResult(finalStep as unknown as SdkStepLike, totalUsage), timing };
}
