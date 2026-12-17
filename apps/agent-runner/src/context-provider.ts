import { isIPv4 } from "node:net";
import { z } from "zod";

const totalBytes = 16_000;

function allowedUrl(value: string): boolean {
  if (!/^https?:\/\/[^/]/i.test(value) || /[\s\\?#]/.test(value) || value.split("/")[2].includes("@")) {
    return false;
  }
  try {
    const { protocol, hostname } = new URL(value);
    return protocol === "https:" || hostname === "localhost" || hostname === "[::1]" ||
      (isIPv4(hostname) && hostname.startsWith("127."));
  } catch {
    return false;
  }
}

const providerSchema = z.strictObject({
  agentName: z.string().min(1),
  url: z.string().refine(allowedUrl),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  timeoutMs: z.int().positive().default(1500),
  maxBytes: z.int().positive().default(totalBytes),
});

type Input = {
  agentName: string;
  channelId: string;
  includeHistory: boolean;
  injectionEnv: Record<string, string>;
};

async function readContext(response: Response, maxBytes: number): Promise<string | undefined> {
  // Allow JSON escaping (up to six bytes per ASCII character) plus envelope overhead.
  const limit = maxBytes * 6 + 1024;
  if (!response.body || Number(response.headers.get("content-length")) > limit) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      void reader.cancel().catch(() => {});
      return;
    }
    json += decoder.decode(value, { stream: true });
  }
  const context = JSON.parse(json + decoder.decode())?.context;
  if (typeof context === "string" && context.trim() && Buffer.byteLength(context) <= maxBytes) {
    return context;
  }
}

async function requestContext(provider: z.infer<typeof providerSchema>, input: Input) {
  const start = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.min(provider.timeoutMs, 5000));
  let status = "missing-token";
  try {
    const { agentName, channelId, includeHistory, injectionEnv } = input;
    if (!Object.hasOwn(injectionEnv, provider.tokenEnv)) return;
    const token = injectionEnv[provider.tokenEnv];
    if (!token?.trim()) return;
    const response = await fetch(provider.url, {
      method: "POST",
      redirect: "error",
      signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ agentName, channelId, includeHistory }),
    });
    status = `http-${response.status}`;
    if (!response.ok) return;
    const context = await readContext(response, Math.min(provider.maxBytes, totalBytes));
    if (!context) status = "invalid-response";
    return context;
  } catch {
    status = controller.signal.aborted ? "timeout" : "error";
    return;
  } finally {
    clearTimeout(timer);
    controller.abort();
    console.info("[context-provider]", { status, durationMs: Math.round(performance.now() - start) });
  }
}

export function providersForAgent(agentName: string) {
  const raw = process.env.ORGOPS_CONTEXT_PROVIDERS;
  if (!raw) return [];
  let providers: z.infer<typeof providerSchema>[];
  try {
    providers = z.array(providerSchema).parse(JSON.parse(raw));
  } catch {
    console.warn("[context-provider] invalid configuration");
    return [];
  }
  return providers.filter(p => p.agentName === agentName).slice(0, 3);
}

/** Returns untrusted provider text, in configuration order, without prompt framing. */
export async function loadProviderContext(input: Input, matching = providersForAgent(input.agentName)): Promise<string[]> {
  const results = await Promise.all(matching.map(p => requestContext(p, input)));
  let remaining = totalBytes;
  const contexts: string[] = [];
  for (const context of results) {
    if (!context) continue;
    const size = Buffer.byteLength(context);
    if (size > remaining) continue;
    remaining -= size;
    contexts.push(context);
  }
  return contexts;
}
