import { createHash, createHmac } from "node:crypto";
import type { GenerateOptions, GenerateResult, LlmMessage, LlmTool, LlmUsage } from "./index";
import { claudeModelRejectsTemperature } from "./claude-models";

export type BedrockEnv = Record<string, string | undefined>;

export type AwsCredentials = {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
};

export type BedrockGenerateDeps = {
  toolJsonSchema: (tool: LlmTool) => Promise<Record<string, unknown>>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  /** Overrides the AWS default credential chain (used when no bearer token or static keys are set). */
  defaultCredentials?: () => Promise<AwsCredentials>;
};

let defaultChainProvider: (() => Promise<AwsCredentials>) | null = null;

/**
 * AWS default credential chain: env, shared config/SSO, web identity (EKS IRSA),
 * container credentials (ECS / EKS Pod Identity) and EC2 instance role. The provider
 * caches credentials and refreshes them shortly before they expire.
 */
async function resolveDefaultChainCredentials(): Promise<AwsCredentials> {
  if (!defaultChainProvider) {
    const { defaultProvider } = await import("@aws-sdk/credential-provider-node");
    defaultChainProvider = defaultProvider() as () => Promise<AwsCredentials>;
  }
  return defaultChainProvider();
}

const BEDROCK_TOOL_NAME_MAX = 64;

/** Bedrock only accepts tool names matching [a-zA-Z0-9_-]{1,64}; anything else fails the whole request. */
export function sanitizeBedrockToolName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, BEDROCK_TOOL_NAME_MAX);
  return cleaned || "tool";
}

export type BedrockToolNames = {
  /** Name sent to Bedrock for an OrgOps tool name (tool specs and replayed tool calls). */
  toWire: (name: string) => string;
  /** OrgOps tool name for a name Bedrock returned; unknown names pass through unchanged. */
  toOriginal: (wireName: string) => string;
};

/**
 * Maps the request's tool names to names Bedrock accepts and back, so a tool whose
 * name Bedrock would reject (e.g. a plugin's `forge.review`) is still offered and the
 * model's call still runs the original tool. Valid names keep their spelling; rewritten
 * names that collide get a numeric suffix.
 */
export function buildBedrockToolNames(names: string[]): BedrockToolNames {
  const toWire = new Map<string, string>();
  const toOriginal = new Map<string, string>();
  const isValid = (name: string) => sanitizeBedrockToolName(name) === name;
  const ordered = [...names.filter(isValid), ...names.filter((name) => !isValid(name))];
  for (const name of ordered) {
    const base = sanitizeBedrockToolName(name);
    let wire = base;
    for (let n = 2; toOriginal.has(wire); n++) {
      const suffix = `_${n}`;
      wire = `${base.slice(0, BEDROCK_TOOL_NAME_MAX - suffix.length)}${suffix}`;
    }
    toWire.set(name, wire);
    toOriginal.set(wire, name);
  }
  return {
    toWire: (name) => toWire.get(name) ?? sanitizeBedrockToolName(name),
    toOriginal: (wireName) => toOriginal.get(wireName) ?? wireName,
  };
}

type BedrockContentBlock =
  | { text: string }
  | { image: { format: "png" | "jpeg" | "gif" | "webp"; source: { bytes: string } } }
  | { toolUse: { toolUseId: string; name: string; input: Record<string, unknown> } }
  | {
      toolResult: {
        toolUseId: string;
        content: Array<{ text?: string; json?: unknown }>;
        status?: "success" | "error";
      };
    };

type BedrockMessage = {
  role: "user" | "assistant";
  content: BedrockContentBlock[];
};

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * AWS SigV4 canonical URI for non-S3 services (including `bedrock`):
 * each path segment must be URI-encoded again so already-encoded chars like `%3A`
 * become `%253A` in the canonical request.
 */
export function buildBedrockCanonicalUri(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  return pathname
    .split("/")
    .map((segment) => encodeRfc3986(segment))
    .join("/");
}

export function buildCanonicalQueryString(searchParams: URLSearchParams): string {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of searchParams.entries()) {
    entries.push([encodeRfc3986(key), encodeRfc3986(value)]);
  }
  entries.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

export function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

export function signAwsV4Request(input: {
  method: string;
  url: string;
  body: string;
  region: string;
  service: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  contentType?: string;
  now?: Date;
}): Record<string, string> {
  const parsed = new URL(input.url);
  const { amzDate, dateStamp } = formatAmzDate(input.now ?? new Date());
  const payloadHash = sha256Hex(input.body);
  const headersToSign: Record<string, string> = {
    "content-type": input.contentType ?? "application/json",
    host: parsed.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };
  if (input.sessionToken) {
    headersToSign["x-amz-security-token"] = input.sessionToken;
  }

  const sortedHeaderKeys = Object.keys(headersToSign).sort();
  const canonicalHeaders = sortedHeaderKeys
    .map((key) => `${key}:${headersToSign[key].trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = sortedHeaderKeys.join(";");

  const canonicalRequest = [
    input.method.toUpperCase(),
    buildBedrockCanonicalUri(parsed.pathname),
    buildCanonicalQueryString(parsed.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${input.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, input.region);
  const kService = hmacSha256(kRegion, input.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const headers: Record<string, string> = {
    "Content-Type": input.contentType ?? "application/json",
    "X-Amz-Date": amzDate,
    "X-Amz-Content-Sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (input.sessionToken) {
    headers["X-Amz-Security-Token"] = input.sessionToken;
  }
  return headers;
}

function inferImageFormat(mediaType?: string): "png" | "jpeg" | "gif" | "webp" {
  const normalized = (mediaType ?? "").toLowerCase();
  if (normalized.includes("png")) return "png";
  if (normalized.includes("gif")) return "gif";
  if (normalized.includes("webp")) return "webp";
  return "jpeg";
}

function encodeImageToBase64(image: unknown, mediaType?: string): {
  format: "png" | "jpeg" | "gif" | "webp";
  bytes: string;
} | null {
  if (typeof image === "string") {
    const dataUrlMatch = /^data:image\/([a-z0-9+.-]+);base64,(.+)$/i.exec(image.trim());
    if (dataUrlMatch) {
      return {
        format: inferImageFormat(dataUrlMatch[1]),
        bytes: dataUrlMatch[2],
      };
    }
    if (!image.startsWith("http://") && !image.startsWith("https://")) {
      return {
        format: inferImageFormat(mediaType),
        bytes: image,
      };
    }
    return null;
  }
  if (image instanceof Uint8Array) {
    return {
      format: inferImageFormat(mediaType),
      bytes: Buffer.from(image).toString("base64"),
    };
  }
  if (image instanceof ArrayBuffer) {
    return {
      format: inferImageFormat(mediaType),
      bytes: Buffer.from(new Uint8Array(image)).toString("base64"),
    };
  }
  return null;
}

function toBedrockMessages(
  messages: LlmMessage[],
  toWireName: (name: string) => string = sanitizeBedrockToolName,
): {
  system: Array<{ text: string }>;
  bedrockMessages: BedrockMessage[];
} {
  const system: Array<{ text: string }> = [];
  const bedrockMessages: BedrockMessage[] = [];

  const pushMessage = (role: "user" | "assistant", blocks: BedrockContentBlock[]) => {
    if (blocks.length === 0) return;
    const prev = bedrockMessages[bedrockMessages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      bedrockMessages.push({ role, content: blocks });
    }
  };

  for (const message of messages) {
    if (message.role === "system") {
      const text =
        typeof message.content === "string"
          ? message.content.trim()
          : (message.content as Array<{ type?: string; text?: string }>)
              .filter((p) => p.type === "text" && typeof p.text === "string")
              .map((p) => p.text)
              .join("\n")
              .trim();
      if (text) system.push({ text });
      continue;
    }

    if (message.role === "user") {
      const blocks: BedrockContentBlock[] = [];
      if (typeof message.content === "string") {
        if (message.content) blocks.push({ text: message.content });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content as unknown as Array<Record<string, unknown>>) {
          if (part.type === "text" && typeof part.text === "string" && part.text) {
            blocks.push({ text: part.text });
          } else if (part.type === "image") {
            const encoded = encodeImageToBase64(part.image, part.mediaType as string | undefined);
            if (encoded) {
              blocks.push({
                image: {
                  format: encoded.format,
                  source: { bytes: encoded.bytes },
                },
              });
            }
          }
        }
      }
      pushMessage("user", blocks);
      continue;
    }

    if (message.role === "assistant") {
      const blocks: BedrockContentBlock[] = [];
      if (typeof message.content === "string") {
        if (message.content) blocks.push({ text: message.content });
      } else if (Array.isArray(message.content)) {
        for (const part of message.content as unknown as Array<Record<string, unknown>>) {
          if (part.type === "text" && typeof part.text === "string" && part.text) {
            blocks.push({ text: part.text });
          } else if (part.type === "tool-call") {
            const input =
              part.input && typeof part.input === "object" && !Array.isArray(part.input)
                ? (part.input as Record<string, unknown>)
                : part.args && typeof part.args === "object" && !Array.isArray(part.args)
                  ? (part.args as Record<string, unknown>)
                  : {};
            blocks.push({
              toolUse: {
                toolUseId: String(part.toolCallId ?? ""),
                name: toWireName(String(part.toolName ?? "")),
                input,
              },
            });
          }
        }
      }
      pushMessage("assistant", blocks);
      continue;
    }

    if (message.role === "tool") {
      const blocks: BedrockContentBlock[] = [];
      const contentArray = Array.isArray(message.content)
        ? (message.content as Array<Record<string, unknown>>)
        : [];
      for (const part of contentArray) {
        if (part.type !== "tool-result") continue;
        const output = part.output as Record<string, unknown> | undefined;
        let resultText = "";
        let isError = false;
        if (output && typeof output === "object") {
          if (output.type === "text" && typeof output.value === "string") {
            resultText = output.value;
          } else if (output.type === "json") {
            resultText = JSON.stringify(output.value);
          } else if (output.type === "error-text" && typeof output.value === "string") {
            resultText = output.value;
            isError = true;
          } else if (output.type === "error-json") {
            resultText = JSON.stringify(output.value);
            isError = true;
          } else {
            resultText = JSON.stringify(output);
          }
        } else {
          resultText = JSON.stringify(part.result ?? "");
        }
        blocks.push({
          toolResult: {
            toolUseId: String(part.toolCallId ?? ""),
            content: [{ text: resultText || "(empty)" }],
            status: isError ? "error" : "success",
          },
        });
      }
      pushMessage("user", blocks);
    }
  }

  if (bedrockMessages.length === 0 && system.length > 0) {
    bedrockMessages.push({
      role: "user",
      content: [{ text: system.map((s) => s.text).join("\n\n") }],
    });
    system.length = 0;
  }

  return { system, bedrockMessages };
}

function addUsage(acc: LlmUsage, raw: Record<string, unknown> | undefined): LlmUsage {
  if (!raw) return acc;
  const input = typeof raw.inputTokens === "number" ? raw.inputTokens : 0;
  const output = typeof raw.outputTokens === "number" ? raw.outputTokens : 0;
  const total = typeof raw.totalTokens === "number" ? raw.totalTokens : input + output;
  const cached = typeof raw.cacheReadInputTokens === "number" ? raw.cacheReadInputTokens : 0;
  return {
    inputTokens: (acc.inputTokens ?? 0) + input,
    outputTokens: (acc.outputTokens ?? 0) + output,
    totalTokens: (acc.totalTokens ?? 0) + total,
    ...(cached > 0 || (acc.cachedInputTokens ?? 0) > 0
      ? { cachedInputTokens: (acc.cachedInputTokens ?? 0) + cached }
      : {}),
  };
}

export async function generateWithBedrock(
  modelName: string,
  messages: LlmMessage[],
  options: GenerateOptions,
  env: BedrockEnv,
  deps: BedrockGenerateDeps,
): Promise<GenerateResult> {
  const region = (env.AWS_REGION || env.AWS_DEFAULT_REGION || "us-east-1").trim();
  const bearerToken = env.AWS_BEARER_TOKEN_BEDROCK?.trim();
  const accessKeyId = env.AWS_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY?.trim();
  const sessionToken = env.AWS_SESSION_TOKEN?.trim();

  const staticCredentials: AwsCredentials | null =
    accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey, sessionToken } : null;
  // Neither a bearer token nor static keys: fall back to the AWS default chain so pods
  // with an IAM role (EKS, ECS, EC2) work without long-lived keys.
  const resolveCredentials = async (): Promise<AwsCredentials> => {
    if (staticCredentials) return staticCredentials;
    try {
      return await (deps.defaultCredentials ?? resolveDefaultChainCredentials)();
    } catch (error) {
      throw new Error(
        "AWS Bedrock requires AWS_BEARER_TOKEN_BEDROCK, AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY, " +
          `or credentials from the AWS default chain (IAM role, web identity, profile): ${
            error instanceof Error ? error.message : String(error)
          }`,
      );
    }
  };

  const endpointBase = (
    env.AWS_BEDROCK_ENDPOINT?.trim() || `https://bedrock-runtime.${region}.amazonaws.com`
  ).replace(/\/+$/, "");
  const url = `${endpointBase}/model/${encodeURIComponent(modelName)}/converse`;
  const fetchImpl = deps.fetchImpl ?? fetch;

  const toolsRecord = options.tools ?? {};
  const toolEntries = Object.entries(toolsRecord);
  const toolNames = buildBedrockToolNames(toolEntries.map(([name]) => name));
  const { system, bedrockMessages } = toBedrockMessages(messages, toolNames.toWire);
  const toolConfig =
    toolEntries.length > 0
      ? {
          tools: await Promise.all(
            toolEntries.map(async ([name, tool]) => ({
              toolSpec: {
                name: toolNames.toWire(name),
                description: tool.description || name,
                inputSchema: {
                  json: await deps.toolJsonSchema(tool),
                },
              },
            })),
          ),
        }
      : undefined;

  const maxSteps =
    options.maxSteps !== undefined && Number.isFinite(options.maxSteps) && options.maxSteps > 0
      ? Math.floor(options.maxSteps)
      : 10;

  const allToolCalls: Array<{ toolCallId: string; toolName: string; input: Record<string, unknown> }> = [];
  const allToolResults: Array<{ toolCallId: string; toolName: string; output: unknown }> = [];
  const responseMessages: LlmMessage[] = [];
  let accumulatedUsage: LlmUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  let finalText = "";
  let finishReason = "stop";

  for (let step = 0; step < maxSteps; step++) {
    if (step > 0 && options.pullMessages) {
      const injected = await options.pullMessages();
      if (injected && injected.length > 0) {
        const converted = toBedrockMessages(injected, toolNames.toWire);
        for (const s of converted.system) system.push(s);
        for (const m of converted.bedrockMessages) {
          const prev = bedrockMessages[bedrockMessages.length - 1];
          if (prev && prev.role === m.role) {
            prev.content.push(...m.content);
          } else {
            bedrockMessages.push(m);
          }
        }
      }
    }

    const inferenceConfig: Record<string, unknown> = {};
    if (options.temperature !== undefined && !claudeModelRejectsTemperature(modelName)) {
      inferenceConfig.temperature = options.temperature;
    }
    if (options.maxTokens !== undefined) inferenceConfig.maxTokens = options.maxTokens;

    const payload: Record<string, unknown> = {
      messages: bedrockMessages,
      ...(system.length > 0 ? { system } : {}),
      ...(Object.keys(inferenceConfig).length > 0 ? { inferenceConfig } : {}),
      ...(toolConfig ? { toolConfig } : {}),
    };

    const bodyStr = JSON.stringify(payload);
    const headers: Record<string, string> = bearerToken
      ? {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearerToken}`,
        }
      : await (async () => {
          const credentials = await resolveCredentials();
          return signAwsV4Request({
            method: "POST",
            url,
            body: bodyStr,
            region,
            service: "bedrock",
            accessKeyId: credentials.accessKeyId,
            secretAccessKey: credentials.secretAccessKey,
            sessionToken: credentials.sessionToken,
            now: deps.now?.(),
          });
        })();

    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: bodyStr,
      signal: options.abortSignal,
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      throw new Error(
        `AWS Bedrock Converse failed (${response.status}): ${errText.slice(0, 600)}`,
      );
    }

    const data = (await response.json()) as {
      output?: { message?: { role?: string; content?: BedrockContentBlock[] } };
      stopReason?: string;
      usage?: Record<string, unknown>;
    };

    accumulatedUsage = addUsage(accumulatedUsage, data.usage);
    finishReason = data.stopReason ?? "end_turn";

    const assistantBlocks = data.output?.message?.content ?? [];
    // Replay the model's own tool calls with names Bedrock accepts; an invalid name
    // (e.g. a hallucinated "functions.shell") would otherwise fail every later step.
    bedrockMessages.push({
      role: "assistant",
      content: assistantBlocks.map((block) =>
        "toolUse" in block && block.toolUse
          ? { toolUse: { ...block.toolUse, name: sanitizeBedrockToolName(block.toolUse.name) } }
          : block,
      ),
    });

    const textParts: string[] = [];
    const stepToolUses: Array<{ toolUseId: string; name: string; input: Record<string, unknown> }> = [];
    const responseAssistantContent: Array<Record<string, unknown>> = [];

    for (const block of assistantBlocks) {
      if ("text" in block && typeof block.text === "string") {
        textParts.push(block.text);
        responseAssistantContent.push({ type: "text", text: block.text });
      } else if ("toolUse" in block && block.toolUse) {
        // Report and execute the call under the OrgOps tool name, not Bedrock's wire name.
        const toolName = toolNames.toOriginal(block.toolUse.name);
        stepToolUses.push({ ...block.toolUse, name: toolName });
        responseAssistantContent.push({
          type: "tool-call",
          toolCallId: block.toolUse.toolUseId,
          toolName,
          input: block.toolUse.input ?? {},
        });
      }
    }

    responseMessages.push({
      role: "assistant",
      content: responseAssistantContent as any,
    });

    finalText = textParts.join("\n").trim();

    if (stepToolUses.length === 0 || finishReason !== "tool_use") {
      break;
    }

    const toolResultBlocks: BedrockContentBlock[] = [];
    const responseToolContent: Array<Record<string, unknown>> = [];

    for (const call of stepToolUses) {
      allToolCalls.push({
        toolCallId: call.toolUseId,
        toolName: call.name,
        input: call.input ?? {},
      });
      const toolDef = toolsRecord[call.name];
      if (!toolDef || typeof toolDef.execute !== "function") {
        const errMsg = `Unknown tool: ${call.name}`;
        toolResultBlocks.push({
          toolResult: {
            toolUseId: call.toolUseId,
            content: [{ text: errMsg }],
            status: "error",
          },
        });
        responseToolContent.push({
          type: "tool-result",
          toolCallId: call.toolUseId,
          toolName: call.name,
          output: { type: "error-text", value: errMsg },
        });
        continue;
      }

      try {
        const result = await toolDef.execute(call.input ?? {});
        allToolResults.push({
          toolCallId: call.toolUseId,
          toolName: call.name,
          output: result,
        });
        const serialized = typeof result === "string" ? result : JSON.stringify(result);
        toolResultBlocks.push({
          toolResult: {
            toolUseId: call.toolUseId,
            content: [{ text: serialized || "(empty)" }],
            status: "success",
          },
        });
        responseToolContent.push({
          type: "tool-result",
          toolCallId: call.toolUseId,
          toolName: call.name,
          output:
            typeof result === "string"
              ? { type: "text", value: result }
              : { type: "json", value: result },
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        toolResultBlocks.push({
          toolResult: {
            toolUseId: call.toolUseId,
            content: [{ text: errMsg }],
            status: "error",
          },
        });
        responseToolContent.push({
          type: "tool-result",
          toolCallId: call.toolUseId,
          toolName: call.name,
          output: { type: "error-text", value: errMsg },
        });
      }
    }

    bedrockMessages.push({
      role: "user",
      content: toolResultBlocks,
    });
    responseMessages.push({
      role: "tool",
      content: responseToolContent as any,
    });
  }

  return {
    text: finalText,
    responseMessages,
    toolCalls: allToolCalls,
    toolResults: allToolResults,
    finishReason,
    usage: accumulatedUsage,
    providerMetadata: { bedrock: { region, modelName } },
  };
}
