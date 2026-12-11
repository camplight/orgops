import { Agent, setGlobalDispatcher } from "undici";

/**
 * Provider HTTP connection reuse.
 *
 * Node's fetch closes idle sockets after ~4 s when a server sends no `Keep-Alive`
 * hint, so a chat turn that starts a few seconds after the previous one pays a new
 * TCP + TLS handshake (~0.4 s) before the model sees the request. A longer idle
 * timeout keeps provider connections warm between turns, and a cheap warm-up request
 * opens the connection while the runner is still composing the prompt.
 */

export const DEFAULT_LLM_KEEPALIVE_MS = 30_000;
export const LLM_KEEPALIVE_MAX_MS = 600_000;
export const PROVIDER_WARMUP_TIMEOUT_MS = 3_000;
export const DEFAULT_PROVIDER_WARMUP_DEBOUNCE_MS = 10_000;
const MAX_WARMUP_BODY_BYTES = 64 * 1024;

export function resolveLlmKeepAliveMs(env: Record<string, string | undefined> = process.env): number {
  const parsed = Number(env.ORGOPS_LLM_KEEPALIVE_MS);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.min(LLM_KEEPALIVE_MAX_MS, Math.floor(parsed))
    : DEFAULT_LLM_KEEPALIVE_MS;
}

/** An undici dispatcher for `setGlobalDispatcher`; Node's built-in fetch then reuses its sockets. */
export function createProviderDispatcher(options: { keepAliveTimeoutMs?: number } = {}) {
  const keepAliveTimeout =
    options.keepAliveTimeoutMs !== undefined &&
    Number.isFinite(options.keepAliveTimeoutMs) &&
    options.keepAliveTimeoutMs > 0
      ? Math.min(LLM_KEEPALIVE_MAX_MS, Math.floor(options.keepAliveTimeoutMs))
      : DEFAULT_LLM_KEEPALIVE_MS;
  return new Agent({ keepAliveTimeout, keepAliveMaxTimeout: LLM_KEEPALIVE_MAX_MS });
}

/**
 * Installs the provider dispatcher as the process-wide fetch dispatcher. Call once at
 * process start; ORGOPS_LLM_KEEPALIVE_MS sets the idle keep-alive (default 30 s).
 */
export function installProviderDispatcher(env: Record<string, string | undefined> = process.env) {
  const dispatcher = createProviderDispatcher({ keepAliveTimeoutMs: resolveLlmKeepAliveMs(env) });
  setGlobalDispatcher(dispatcher);
  return dispatcher;
}

function normalizeProviderName(provider: string) {
  const normalized = provider.trim().toLowerCase();
  if (normalized === "claude") return "anthropic";
  if (normalized === "or") return "openrouter";
  if (normalized === "mistralai") return "mistral";
  if (normalized === "liquidai") return "liquid";
  if (normalized === "gemini") return "google";
  if (normalized === "openai_compatible") return "openai-compatible";
  return normalized;
}

/**
 * Base URL the AI SDK provider for `modelId` sends requests to, or null when the
 * model does not use a plain HTTPS provider (Bedrock, OpenAI realtime sockets).
 */
export function resolveProviderBaseUrl(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const separator = modelId.indexOf(":");
  if (separator <= 0) return null;
  const provider = normalizeProviderName(modelId.slice(0, separator));
  const modelName = modelId.slice(separator + 1).trim().toLowerCase();
  const pick = (value: string | undefined, fallback: string) => value?.trim() || fallback;
  switch (provider) {
    case "openai":
      // Realtime models use a WebSocket, not the HTTPS endpoint.
      if (modelName.includes("realtime")) return null;
      return pick(env.OPENAI_BASE_URL, "https://api.openai.com/v1");
    case "openrouter":
      return pick(env.OPENROUTER_BASE_URL, "https://openrouter.ai/api/v1");
    case "anthropic":
      return pick(env.ANTHROPIC_BASE_URL, "https://api.anthropic.com/v1");
    case "mistral":
      return "https://api.mistral.ai/v1";
    case "liquid":
      return pick(env.LIQUID_BASE_URL, "https://labs.liquid.ai/api/v1");
    case "google":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "openai-compatible":
      return env.OPENAI_COMPATIBLE_BASE_URL?.trim() || null;
    default:
      return null;
  }
}

type ProviderWarmerDeps = {
  fetch?: typeof fetch;
  now?: () => number;
  debounceMs?: number;
  timeoutMs?: number;
};

/** Reads at most `maxBytes` of a body, with or without a Content-Length, then cancels the rest. */
async function drainBounded(response: Response, maxBytes: number) {
  const reader = response.body?.getReader();
  if (!reader) return;
  let read = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      read += value?.byteLength ?? 0;
      if (read > maxBytes) {
        await reader.cancel();
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Opens (or refreshes) a pooled connection to a model's provider without sending
 * credentials. Uses GET rather than HEAD: undici closes the socket after every HEAD
 * response, so a HEAD would warm nothing. Errors and non-2xx answers are ignored;
 * only the connection matters. Calls are debounced per origin.
 */
export function createProviderWarmer(deps: ProviderWarmerDeps = {}) {
  const now = deps.now ?? Date.now;
  const debounceMs = deps.debounceMs ?? DEFAULT_PROVIDER_WARMUP_DEBOUNCE_MS;
  const timeoutMs = deps.timeoutMs ?? PROVIDER_WARMUP_TIMEOUT_MS;
  const lastWarmedAt = new Map<string, number>();

  return function warmProviderConnection(
    modelId: string,
    options: { env?: Record<string, string | undefined> } = {},
  ): Promise<void> {
    const env = { ...process.env, ...(options.env ?? {}) };
    if (env.ORGOPS_LLM_STUB === "1") return Promise.resolve();
    const baseUrl = resolveProviderBaseUrl(modelId, env);
    if (!baseUrl) return Promise.resolve();
    let url: URL;
    try {
      url = new URL(baseUrl);
    } catch {
      return Promise.resolve();
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return Promise.resolve();
    const at = now();
    const previous = lastWarmedAt.get(url.origin);
    if (previous !== undefined && at - previous < debounceMs) return Promise.resolve();
    lastWarmedAt.set(url.origin, at);
    const doFetch = deps.fetch ?? fetch;
    return (async () => {
      try {
        const response = await doFetch(url.toString(), {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        });
        // Drain a small body so the socket returns to the pool; give up on a large one.
        await drainBounded(response, MAX_WARMUP_BODY_BYTES);
      } catch {
        // Warm-up is best effort.
      }
    })();
  };
}

export const warmProviderConnection = createProviderWarmer();
