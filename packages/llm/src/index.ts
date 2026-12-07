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

export { isOpenAIRealtimeModel } from "./openai-realtime";
export { signAwsV4Request, buildBedrockCanonicalUri, generateWithBedrock } from "./bedrock";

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
  /** Optional runner hook to refresh a short-lived subscription access token mid-turn. */
  resolveSubscriptionToken?: (input: {
    provider: string;
    subscriptionId?: string;
    forceRefresh?: boolean;
  }) => Promise<{ accessToken: string; expiresAt?: number | null } | null>;
  /** Optional fetch override for subscription HTTP requests (used in tests). */
  subscriptionFetch?: typeof fetch;
};

export type SubscriptionUsageErrorCode =
  | "subscription_sharing_usage_limit_exceeded"
  | "subscription_sharing_user_not_eligible"
  | "subscription_sharing_usage_unavailable"
  | "subscription_auth_expired"
  | "subscription_missing";

export type SubscriptionUsageError = Error & {
  name: "SubscriptionUsageError";
  provider: string;
  code: SubscriptionUsageErrorCode;
  status?: number;
  subscriptionId?: string;
};

export function createSubscriptionUsageError(input: {
  message: string;
  provider: string;
  code: SubscriptionUsageErrorCode;
  status?: number;
  subscriptionId?: string;
}): SubscriptionUsageError {
  return Object.assign(new Error(input.message), {
    name: "SubscriptionUsageError" as const,
    provider: input.provider,
    code: input.code,
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.subscriptionId ? { subscriptionId: input.subscriptionId } : {}),
  });
}

export function isSubscriptionUsageError(error: unknown): error is SubscriptionUsageError {
  return (
    error instanceof Error &&
    (error as Partial<SubscriptionUsageError>).name === "SubscriptionUsageError" &&
    typeof (error as Partial<SubscriptionUsageError>).code === "string"
  );
}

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
  usage?: LlmUsage;
  providerMetadata?: unknown;
};

export type LlmTool = {
  description?: string;
  parameters?: unknown;
  inputSchema?: unknown;
  execute?: (args: any) => Promise<unknown> | unknown;
};

const PROVIDER_SECRET_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_SUBSCRIPTION_ACCESS_TOKEN",
  "OPENAI_SUBSCRIPTION_ID",
  "OPENAI_SUBSCRIPTION_EXPIRES_AT",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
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

const OPENAI_CHATGPT_UNSUPPORTED_FIELDS = [
  "background",
  "conversation",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "moderation",
  "multi_agent",
  "previous_response_id",
  "prompt",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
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
    normalized === "openai-chatgpt" ||
    normalized === "openai_chatgpt" ||
    normalized === "chatgpt"
  ) {
    return "openai-chatgpt";
  }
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

export function isSubscriptionProvider(modelId: string): boolean {
  const separator = modelId.indexOf(":");
  if (separator <= 0) return false;
  return normalizeProvider(modelId.slice(0, separator)) === "openai-chatgpt";
}

function sanitizeOpenAIChatGPTResponsesBody(rawBody: string): string {
  try {
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return rawBody;
    for (const field of OPENAI_CHATGPT_UNSUPPORTED_FIELDS) {
      delete parsed[field];
    }
    parsed.store = false;
    parsed.stream = true;
    if (Array.isArray(parsed.input)) {
      parsed.input = parsed.input.map((item) => {
        if (item && typeof item === "object" && (item as Record<string, unknown>).role === "system") {
          return { ...(item as Record<string, unknown>), role: "developer" };
        }
        return item;
      });
    }
    return JSON.stringify(parsed);
  } catch {
    return rawBody;
  }
}

function classifyOpenAISubscriptionError(
  status: number,
  bodyText: string,
  subscriptionId?: string,
): SubscriptionUsageError | null {
  let code = "";
  let message = "";
  try {
    const parsed = JSON.parse(bodyText) as { error?: { code?: unknown; message?: unknown; type?: unknown } };
    code = typeof parsed?.error?.code === "string" ? parsed.error.code : "";
    message = typeof parsed?.error?.message === "string" ? parsed.error.message : "";
  } catch {
    // Plain text error body.
  }
  if (code === "subscription_sharing_usage_limit_exceeded" || status === 429) {
    return createSubscriptionUsageError({
      provider: "openai_chatgpt",
      code: "subscription_sharing_usage_limit_exceeded",
      status,
      subscriptionId,
      message:
        message ||
        "ChatGPT subscription usage limit reached. Review app limits in ChatGPT Settings → Usage.",
    });
  }
  if (code === "subscription_sharing_user_not_eligible" || code === "subscription_sharing_usage_unavailable") {
    return createSubscriptionUsageError({
      provider: "openai_chatgpt",
      code,
      status,
      subscriptionId,
      message:
        message ||
        "This ChatGPT account or workspace is not eligible for plan usage. Check ChatGPT Settings → Usage.",
    });
  }
  if (status === 401) {
    return createSubscriptionUsageError({
      provider: "openai_chatgpt",
      code: "subscription_auth_expired",
      status,
      subscriptionId,
      message:
        message ||
        "ChatGPT subscription session expired. Reconnect OpenAI in Admin UI → Subscriptions.",
    });
  }
  return null;
}

export function createOpenAISubscriptionFetch(input: {
  initialAccessToken: string;
  initialExpiresAt?: number | null;
  subscriptionId?: string;
  resolveSubscriptionToken?: GenerateOptions["resolveSubscriptionToken"];
  baseFetch?: typeof fetch;
}): typeof fetch {
  let currentToken = input.initialAccessToken;
  let currentExpiresAt = input.initialExpiresAt ?? null;
  const transport = input.baseFetch ?? fetch;

  const maybeRefreshToken = async (forceRefresh: boolean) => {
    if (!input.resolveSubscriptionToken) return false;
    const isStale =
      forceRefresh ||
      !currentToken ||
      (currentExpiresAt !== null && Date.now() >= currentExpiresAt - 60_000);
    if (!isStale) return false;
    const refreshed = await input.resolveSubscriptionToken({
      provider: "openai_chatgpt",
      subscriptionId: input.subscriptionId,
      forceRefresh,
    });
    if (refreshed?.accessToken) {
      currentToken = refreshed.accessToken;
      currentExpiresAt = refreshed.expiresAt ?? null;
      return true;
    }
    return false;
  };

  return (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    await maybeRefreshToken(false);
    const buildInit = (token: string): RequestInit => {
      const headers = new Headers(init?.headers ?? {});
      headers.set("Authorization", `Bearer ${token}`);
      const nextInit: RequestInit = { ...init, headers };
      if (typeof init?.body === "string") {
        nextInit.body = sanitizeOpenAIChatGPTResponsesBody(init.body);
      }
      return nextInit;
    };

    let response = await transport(url, buildInit(currentToken));
    if (response.status === 401 && input.resolveSubscriptionToken) {
      const refreshed = await maybeRefreshToken(true);
      if (refreshed) {
        response = await transport(url, buildInit(currentToken));
      }
    }
    if (!response.ok) {
      const bodyText = await response.clone().text().catch(() => "");
      const classified = classifyOpenAISubscriptionError(
        response.status,
        bodyText,
        input.subscriptionId,
      );
      if (classified) throw classified;
    }
    return response;
  }) as typeof fetch;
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

  if (provider === "openai-chatgpt") {
    const subscriptionId = env.OPENAI_SUBSCRIPTION_ID?.trim() || undefined;
    const rawExpires = Number(env.OPENAI_SUBSCRIPTION_EXPIRES_AT);
    const initialExpiresAt = Number.isFinite(rawExpires) && rawExpires > 0 ? rawExpires : null;
    let initialAccessToken = env.OPENAI_SUBSCRIPTION_ACCESS_TOKEN?.trim() || "";
    if (!initialAccessToken && options.resolveSubscriptionToken) {
      const resolved = await options.resolveSubscriptionToken({
        provider: "openai_chatgpt",
        subscriptionId,
        forceRefresh: false,
      });
      initialAccessToken = resolved?.accessToken?.trim() ?? "";
    }
    if (!initialAccessToken) {
      throw createSubscriptionUsageError({
        provider: "openai_chatgpt",
        code: "subscription_missing",
        subscriptionId,
        message:
          "OpenAI ChatGPT subscription is not connected for this agent. Connect it in Admin UI → Subscriptions.",
      });
    }
    const subscriptionFetch = createOpenAISubscriptionFetch({
      initialAccessToken,
      initialExpiresAt,
      subscriptionId,
      resolveSubscriptionToken: options.resolveSubscriptionToken,
      baseFetch: options.subscriptionFetch,
    });
    const openai = createOpenAI({
      apiKey: initialAccessToken,
      baseURL: env.OPENAI_CHATGPT_BASE_URL?.trim() || "https://api.openai.com/v1",
      fetch: subscriptionFetch,
    });
    const responsesModel = openai.responses(modelName);
    const splitMessages = splitSystemMessages(messages);
    const promptArgs =
      splitMessages.messages.length > 0
        ? { messages: splitMessages.messages as any }
        : (() => {
            const prompt = splitMessages.system?.trim();
            if (!prompt) {
              throw new Error("LLM generate requires at least one non-empty message.");
            }
            return { prompt };
          })();
    const style = normalizeLlmStyle(options.llmStyle);
    const streamResult = streamText({
      model: responsesModel,
      ...promptArgs,
      maxRetries: 0,
      ...(options.maxSteps !== undefined && Number.isFinite(options.maxSteps) && options.maxSteps > 0
        ? { stopWhen: stepCountIs(Math.floor(options.maxSteps)) }
        : {}),
      tools: normalizeToolsForSdk(options.tools),
      providerOptions: {
        openai: {
          store: false,
          ...(splitMessages.system && splitMessages.messages.length > 0
            ? { instructions: splitMessages.system }
            : {}),
          ...(style === "THINK" && isOpenAIReasoningModel(modelName)
            ? { reasoningEffort: "medium" }
            : {}),
        },
      },
      abortSignal: options.abortSignal,
    });
    const [text, response, toolCalls, toolResults, finishReason, usage, providerMetadata] =
      await Promise.all([
        streamResult.text,
        streamResult.response,
        streamResult.toolCalls,
        streamResult.toolResults,
        streamResult.finishReason,
        streamResult.usage,
        streamResult.providerMetadata,
      ]);
    return {
      text,
      responseMessages: response?.messages,
      toolCalls: toolCalls as unknown[],
      toolResults: toolResults as unknown[],
      finishReason,
      usage: normalizeUsage(usage),
      providerMetadata,
    };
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
    );

  const result = await generateText({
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
  });
  return {
    text: result.text,
    responseMessages: result.response?.messages,
    toolCalls: (result as { toolCalls?: unknown[] }).toolCalls,
    toolResults: (result as { toolResults?: unknown[] }).toolResults,
    finishReason: (result as { finishReason?: string }).finishReason,
    usage: normalizeUsage((result as { usage?: unknown }).usage),
    providerMetadata: (result as { providerMetadata?: unknown }).providerMetadata,
  };
}
