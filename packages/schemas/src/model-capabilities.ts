import { z } from "zod";

export const ModelCapabilitiesSchema = z
  .object({
    textInput: z.boolean().optional(),
    textOutput: z.boolean().optional(),
    imageInput: z.boolean().optional(),
    audioInput: z.boolean().optional(),
    audioOutput: z.boolean().optional(),
    realtimeAudioInput: z.boolean().optional(),
    realtimeAudioOutput: z.boolean().optional(),
    multiSpeakerRealtimeAudioInput: z.boolean().optional(),
    activeSpeakerRealtimeAudioInput: z.boolean().optional(),
    toolCalling: z.boolean().optional(),
    /** Whether this model can run regular queued CLASSIC turns outside a realtime voice session. */
    classicTurns: z.boolean().optional(),
    /** How native turns return their final output: a JSON event object, or plain text posted as the reply. */
    replyContract: z.enum(["json", "plain-text"]).optional(),
    /** Overrides model metadata when sizing prompt history. */
    contextWindowTokens: z.number().int().positive().optional(),
  })
  .passthrough();

export type ModelCapabilities = z.infer<typeof ModelCapabilitiesSchema>;
export type ReplyContract = NonNullable<ModelCapabilities["replyContract"]>;

export function normalizeModelCapabilities(input: unknown): ModelCapabilities {
  const parsed = ModelCapabilitiesSchema.safeParse(input);
  if (!parsed.success) return {};
  return Object.fromEntries(
    Object.entries(parsed.data).filter(
      ([key, value]) =>
        typeof value === "boolean" ||
        (key === "replyContract" && typeof value === "string") ||
        (key === "contextWindowTokens" && typeof value === "number"),
    ),
  ) as ModelCapabilities;
}

export function mergeModelCapabilities(
  base: ModelCapabilities,
  override: ModelCapabilities,
): ModelCapabilities {
  return {
    ...base,
    ...override,
  };
}

export function inferModelCapabilities(providerInput: string, modelNameInput: string): ModelCapabilities {
  const provider = providerInput.trim().toLowerCase();
  const modelName = modelNameInput.trim().toLowerCase();
  const capabilities: ModelCapabilities = {
    textInput: true,
    textOutput: true,
    toolCalling: true,
  };

  if (
    modelName.includes("gpt-4o") ||
    modelName.includes("gpt-4.1") ||
    modelName.includes("gpt-5") ||
    modelName.includes("claude-3") ||
    modelName.includes("claude-4") ||
    modelName.includes("claude-sonnet-4") ||
    modelName.includes("claude-opus-4") ||
    modelName.includes("claude-haiku-4") ||
    modelName.includes("claude-5") ||
    modelName.includes("nova-pro") ||
    modelName.includes("nova-lite") ||
    modelName.includes("nova-premier") ||
    modelName.includes("mistral") ||
    modelName.includes("pixtral") ||
    modelName.includes("gemini") ||
    (provider === "liquid" && (modelName.includes("vl") || modelName.includes("vision")))
  ) {
    capabilities.imageInput = true;
  }

  if (
    (provider === "bedrock" || provider === "aws-bedrock" || provider === "amazon-bedrock") &&
    (modelName.includes("claude-3") || modelName.includes("claude-4") || modelName.includes("claude-sonnet-4") || modelName.includes("claude-opus-4"))
  ) {
    capabilities.contextWindowTokens = 200_000;
  }

  if (provider === "openai" && modelName.includes("realtime")) {
    capabilities.audioInput = true;
    capabilities.audioOutput = true;
    capabilities.realtimeAudioInput = true;
    capabilities.realtimeAudioOutput = true;
    capabilities.activeSpeakerRealtimeAudioInput = true;
    capabilities.imageInput = true;
    capabilities.replyContract = "plain-text";
    capabilities.contextWindowTokens = 32_000;
  }

  if (provider === "mistral" && modelName.includes("voxtral")) {
    capabilities.audioInput = true;
    if (modelName.includes("tts")) {
      capabilities.audioOutput = true;
      capabilities.textInput = true;
    }
    if (modelName.includes("realtime") || modelName.includes("voice-agent")) {
      capabilities.realtimeAudioInput = true;
      capabilities.realtimeAudioOutput = true;
      capabilities.activeSpeakerRealtimeAudioInput = true;
      capabilities.audioOutput = true;
    }
  }

  if (
    (provider === "google" || provider === "gemini") &&
    (modelName === "gemini-4-neon" || modelName.startsWith("gemini-4-neon-"))
  ) {
    capabilities.contextWindowTokens = 1_000_000;
  }

  if (
    (provider === "google" || provider === "gemini") &&
    (modelName.includes("live") || modelName.includes("native-audio"))
  ) {
    capabilities.audioInput = true;
    capabilities.audioOutput = true;
    capabilities.realtimeAudioInput = true;
    capabilities.realtimeAudioOutput = true;
    capabilities.multiSpeakerRealtimeAudioInput = true;
    capabilities.imageInput = true;
    capabilities.replyContract = "plain-text";
    capabilities.classicTurns = false;
  }

  if (
    (provider === "liquid" || provider === "openai-compatible") &&
    (modelName.includes("audio") || modelName.includes("realtime") || modelName.includes("omni"))
  ) {
    capabilities.audioInput = true;
    capabilities.audioOutput = true;
    capabilities.realtimeAudioInput = true;
    capabilities.realtimeAudioOutput = true;
    capabilities.activeSpeakerRealtimeAudioInput = true;
    capabilities.replyContract = "plain-text";
  }

  return capabilities;
}

export function resolveReplyContract(
  modelId: string,
  capabilities?: ModelCapabilities,
): ReplyContract {
  if (capabilities?.replyContract) return capabilities.replyContract;
  const separator = modelId.indexOf(":");
  const provider = separator > 0 ? modelId.slice(0, separator) : "";
  const modelName = separator > 0 ? modelId.slice(separator + 1) : modelId;
  return inferModelCapabilities(provider, modelName).replyContract ?? "json";
}

export function resolveModelCapabilities(
  provider: string,
  modelName: string,
  defaults?: Record<string, unknown>,
): ModelCapabilities {
  return mergeModelCapabilities(
    inferModelCapabilities(provider, modelName),
    normalizeModelCapabilities(defaults?.capabilities),
  );
}

export type ModelCapabilityRecord = {
  id: string;
  provider: string;
  modelName: string;
  enabled: boolean;
  defaults?: Record<string, unknown>;
};

/**
 * Capabilities of configured model records, keyed by record id and by `provider:modelName`.
 * Agents name their model as `provider:modelName`, while records created through the models
 * API get a random id, so a lookup by id alone ignores their configured capabilities. An exact
 * id wins; among records for the same model, an enabled one wins over disabled ones.
 */
export function indexModelCapabilities(
  records: Iterable<ModelCapabilityRecord>,
): Map<string, ModelCapabilities> {
  const index = new Map<string, ModelCapabilities>();
  const byModel = new Map<string, { capabilities: ModelCapabilities; enabled: boolean }>();
  for (const record of records) {
    const capabilities = resolveModelCapabilities(record.provider, record.modelName, record.defaults);
    index.set(record.id, capabilities);
    const key = `${record.provider}:${record.modelName}`;
    const current = byModel.get(key);
    if (!current || (record.enabled && !current.enabled)) {
      byModel.set(key, { capabilities, enabled: record.enabled });
    }
  }
  for (const [key, { capabilities }] of byModel) {
    if (!index.has(key)) index.set(key, capabilities);
  }
  return index;
}
