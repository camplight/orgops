import { z } from "zod";

export type SyncedPriceEntry = {
  provider: string;
  modelId: string;
  modelName: string;
  currency: string;
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  cachedInputPricePerMillion?: number | null;
  source: string;
  sourceUrl: string;
  effectiveAt: number;
};

export type PriceSyncResult = {
  syncedAt: number;
  syncedCount: number;
  sources: Array<{ name: string; count: number; error?: string }>;
};

const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

const customFeedSchema = z.object({
  prices: z.array(
    z.object({
      provider: z.string().trim().min(1).optional(),
      modelId: z.string().trim().min(1),
      modelName: z.string().trim().min(1).optional(),
      inputPricePerMillion: z.number().nonnegative(),
      outputPricePerMillion: z.number().nonnegative(),
      cachedInputPricePerMillion: z.number().nonnegative().nullable().optional(),
      source: z.string().trim().min(1).optional(),
      sourceUrl: z.string().trim().url().optional(),
    }),
  ),
});

function parsePerTokenToPerMillion(raw: unknown): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num * 1_000_000 * 1_000_000) / 1_000_000;
}

export async function fetchOpenRouterLivePrices(options?: {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  url?: string;
}): Promise<SyncedPriceEntry[]> {
  const fetchImpl = options?.fetchImpl ?? fetch;
  const url = options?.url ?? OPENROUTER_MODELS_URL;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options?.timeoutMs ?? 15_000);
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`OpenRouter models catalog returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as { data?: unknown };
    if (!Array.isArray(payload?.data)) return [];
    const now = Date.now();
    const entries: SyncedPriceEntry[] = [];
    for (const item of payload.data) {
      if (!item || typeof item !== "object") continue;
      const record = item as {
        id?: unknown;
        pricing?: {
          prompt?: unknown;
          completion?: unknown;
          input_cache_read?: unknown;
        };
      };
      const id = typeof record.id === "string" ? record.id.trim() : "";
      if (!id || !record.pricing) continue;
      const inputPerMillion = parsePerTokenToPerMillion(record.pricing.prompt);
      const outputPerMillion = parsePerTokenToPerMillion(record.pricing.completion);
      if (inputPerMillion === null || outputPerMillion === null) continue;
      const cachedPerMillion = parsePerTokenToPerMillion(record.pricing.input_cache_read);
      entries.push({
        provider: "openrouter",
        modelId: `openrouter:${id}`,
        modelName: id,
        currency: "USD",
        inputPricePerMillion: inputPerMillion,
        outputPricePerMillion: outputPerMillion,
        ...(cachedPerMillion !== null ? { cachedInputPricePerMillion: cachedPerMillion } : {}),
        source: "openrouter-api",
        sourceUrl: url,
        effectiveAt: now,
      });
    }
    return entries;
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchCustomFeedPrices(options: {
  url: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<SyncedPriceEntry[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
  try {
    const response = await fetchImpl(options.url, {
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Custom price feed returned HTTP ${response.status}`);
    }
    const parsed = customFeedSchema.parse(await response.json());
    const now = Date.now();
    return parsed.prices.map((item) => {
      const [rawProvider, ...rest] = item.modelId.split(":");
      const provider = (item.provider ?? rawProvider ?? "custom").trim().toLowerCase();
      const modelName = item.modelName ?? (rest.join(":").trim() || item.modelId);
      return {
        provider,
        modelId: item.modelId,
        modelName,
        currency: "USD",
        inputPricePerMillion: item.inputPricePerMillion,
        outputPricePerMillion: item.outputPricePerMillion,
        cachedInputPricePerMillion: item.cachedInputPricePerMillion ?? null,
        source: item.source ?? "price-feed",
        sourceUrl: item.sourceUrl ?? options.url,
        effectiveAt: now,
      };
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function collectLiveProviderPrices(options?: {
  fetchImpl?: typeof fetch;
  openRouterUrl?: string;
  customFeedUrl?: string;
  includeOpenRouter?: boolean;
}): Promise<{ entries: SyncedPriceEntry[]; sources: Array<{ name: string; count: number; error?: string }> }> {
  const entries: SyncedPriceEntry[] = [];
  const sources: Array<{ name: string; count: number; error?: string }> = [];

  if (options?.includeOpenRouter !== false) {
    try {
      const openRouterEntries = await fetchOpenRouterLivePrices({
        fetchImpl: options?.fetchImpl,
        url: options?.openRouterUrl,
      });
      entries.push(...openRouterEntries);
      sources.push({ name: "openrouter", count: openRouterEntries.length });
    } catch (error) {
      sources.push({
        name: "openrouter",
        count: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const customFeedUrl = options?.customFeedUrl?.trim();
  if (customFeedUrl) {
    try {
      const feedEntries = await fetchCustomFeedPrices({
        url: customFeedUrl,
        fetchImpl: options?.fetchImpl,
      });
      entries.push(...feedEntries);
      sources.push({ name: "custom-feed", count: feedEntries.length });
    } catch (error) {
      sources.push({
        name: "custom-feed",
        count: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { entries, sources };
}
