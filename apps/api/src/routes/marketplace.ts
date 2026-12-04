import type { Hono } from "hono";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { AGENT_VISIBILITY, schema, type OrgOpsDrizzleDb } from "@orgops/db";
import type { AccessControl, RequestUser } from "./access";
import { generateAgentInviteToken } from "../agent-invite-auth";
import {
  CURATED_MARKETPLACE_AGENTS,
  type MarketplaceCatalogItem,
  type MarketplacePricing,
} from "../marketplace-catalog";
import {
  createStripeCheckoutSession,
  verifyStripeWebhookSignature,
} from "../stripe-client";

type MarketplaceDeps = {
  orm: OrgOpsDrizzleDb;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  access: AccessControl;
  listSkills: () => Array<{ name: string; description: string; path: string }>;
  defaultAgentModel?: () => string;
  baseUrlFallback?: string;
  workspaceRoot?: string;
  publishDashboardRefresh?: (reason: string, details?: Record<string, unknown>) => void;
  fetchImpl?: typeof fetch;
  resolveStripeEnv?: () => Record<string, string | undefined>;
};

const REMOTE_CATALOG_CACHE_TTL_MS = 60 * 1000;
const remoteCatalogCache = new Map<
  string,
  { fetchedAt: number; items: MarketplaceCatalogItem[]; error?: string }
>();

function resolvePublicBaseUrl(c: any, fallback: string): string {
  const forwardedProto = c.req.header("x-forwarded-proto");
  const forwardedHost = c.req.header("x-forwarded-host");
  if (forwardedHost) {
    const host = forwardedHost.split(",")[0]?.trim();
    if (host) {
      const proto = forwardedProto?.trim() || "https";
      return `${proto}://${host.replace(/\/+$/, "")}`;
    }
  }
  try {
    const url = new URL(c.req.url);
    if (url.host) return `${url.protocol}//${url.host}`;
  } catch {
    // ignore
  }
  return fallback.replace(/\/+$/, "");
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s ?? "").trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map((s) => String(s ?? "").trim()).filter(Boolean);
      }
    } catch {
      return raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return [];
}

function normalizePricingModel(raw: unknown): MarketplacePricing["model"] {
  const value = String(raw ?? "").trim().toLowerCase();
  if (value === "per_turn_credits" || value === "per-turn" || value === "credits") {
    return "per_turn_credits";
  }
  if (value === "subscription" || value === "monthly") return "subscription";
  return "free";
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

const NON_CHAT_MODEL_RE = /(realtime|audio|whisper|tts|embed|dall-e|moderation|sora|imagen|veo|transcribe|live)/i;

function listAvailableChatModels(orm: OrgOpsDrizzleDb): string[] {
  const rows = orm
    .select({ id: schema.models.id })
    .from(schema.models)
    .where(eq(schema.models.enabled, 1))
    .all() as Array<{ id: string }>;
  return rows.map((r) => r.id).filter((id) => !NON_CHAT_MODEL_RE.test(id));
}

function resolveDefaultModelId(orm: OrgOpsDrizzleDb): string {
  const envDefault = (process.env.ORGOPS_SYSTEM_AGENT_MODEL ?? "").trim();
  if (envDefault && envDefault.includes(":")) return envDefault;
  const runningClassic = orm
    .select({ modelId: schema.agents.model_id })
    .from(schema.agents)
    .where(and(eq(schema.agents.mode, "CLASSIC"), eq(schema.agents.runtime_state, "RUNNING")))
    .orderBy(desc(schema.agents.updated_at))
    .all() as Array<{ modelId: string }>;
  for (const row of runningClassic) {
    if (row.modelId && row.modelId.includes(":") && !NON_CHAT_MODEL_RE.test(row.modelId)) {
      return row.modelId;
    }
  }
  const chatModels = listAvailableChatModels(orm);
  if (chatModels.length > 0) return chatModels[0]!;
  return "openai:gpt-5.2";
}

function resolveDefaultRunnerId(orm: OrgOpsDrizzleDb): string | null {
  const rows = orm
    .select({ id: schema.runnerNodes.id, metadataJson: schema.runnerNodes.metadata_json })
    .from(schema.runnerNodes)
    .orderBy(desc(schema.runnerNodes.last_seen_at))
    .all() as Array<{ id: string; metadataJson: string | null }>;
  for (const row of rows) {
    try {
      const meta = row.metadataJson ? (JSON.parse(row.metadataJson) as Record<string, unknown>) : {};
      if (String(meta.runnerScopeMode ?? meta.scopeMode ?? "").toUpperCase() === "SCOPED") {
        continue;
      }
    } catch {
      // ignore malformed metadata
    }
    return row.id;
  }
  return rows[0]?.id ?? null;
}

export function registerMarketplaceRoutes(app: Hono<any>, deps: MarketplaceDeps) {
  const {
    orm,
    jsonResponse,
    access,
    listSkills,
    baseUrlFallback = "http://127.0.0.1:8787",
    workspaceRoot,
    publishDashboardRefresh,
    fetchImpl = (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
    resolveStripeEnv,
  } = deps;

  function stripeEnv() {
    return {
      ...(resolveStripeEnv ? resolveStripeEnv() : {}),
      ...process.env,
    };
  }

  async function fetchCatalogFromUrl(
    url: string,
    meta: { catalogId?: string; catalogName?: string } = {},
    options: { force?: boolean } = {},
  ): Promise<{ items: MarketplaceCatalogItem[]; error?: string }> {
    const now = Date.now();
    const cached = remoteCatalogCache.get(url);
    if (!options.force && cached && now - cached.fetchedAt < REMOTE_CATALOG_CACHE_TTL_MS) {
      return { items: cached.items, error: cached.error };
    }
    try {
      const res = await fetchImpl(url, { headers: { accept: "application/json" } });
      if (!res.ok) {
        const err = `Remote catalog returned HTTP ${res.status}`;
        remoteCatalogCache.set(url, { fetchedAt: now, items: cached?.items ?? [], error: err });
        return { items: cached?.items ?? [], error: err };
      }
      const data = (await res.json()) as {
        instanceUrl?: string;
        hireEndpoint?: string;
        items?: unknown[];
      } | unknown[];
      const rawItems = Array.isArray(data)
        ? data
        : Array.isArray(data?.items)
          ? data.items
          : [];
      const fallbackHireEndpoint =
        !Array.isArray(data) && typeof data?.hireEndpoint === "string"
          ? data.hireEndpoint
          : undefined;
      const fallbackInstanceUrl =
        !Array.isArray(data) && typeof data?.instanceUrl === "string"
          ? data.instanceUrl
          : undefined;

      const items: MarketplaceCatalogItem[] = [];
      for (const entry of rawItems) {
        if (!entry || typeof entry !== "object") continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec.id !== "string" || !rec.id.trim()) continue;
        const kind =
          rec.kind === "remote-agent" || rec.kind === "skill" || rec.kind === "agent"
            ? rec.kind
            : rec.hireEndpoint || fallbackHireEndpoint
              ? "remote-agent"
              : "agent";
        items.push({
          ...(rec as unknown as MarketplaceCatalogItem),
          id: meta.catalogId ? `${meta.catalogId}:${rec.id}` : rec.id,
          listingId: typeof rec.listingId === "string" ? rec.listingId : String(rec.id),
          kind,
          source: "remote-catalog",
          catalogId: meta.catalogId,
          catalogName: meta.catalogName,
          catalogUrl: url,
          hireEndpoint:
            typeof rec.hireEndpoint === "string" ? rec.hireEndpoint : fallbackHireEndpoint,
          sellerInstanceUrl:
            typeof rec.sellerInstanceUrl === "string"
              ? rec.sellerInstanceUrl
              : fallbackInstanceUrl,
        });
      }
      remoteCatalogCache.set(url, { fetchedAt: now, items });
      return { items };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      remoteCatalogCache.set(url, { fetchedAt: now, items: cached?.items ?? [], error: msg });
      return { items: cached?.items ?? [], error: msg };
    }
  }

  async function buildCatalog(): Promise<MarketplaceCatalogItem[]> {
    const installedSkills = listSkills();
    const skillItems: MarketplaceCatalogItem[] = installedSkills.map((skill) => ({
      id: `skill:${skill.name}`,
      kind: "skill",
      name: skill.name,
      title: skill.name
        .split(/[-_]+/)
        .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
        .join(" "),
      summary: skill.description || `OrgOps skill "${skill.name}"`,
      category: "Skills",
      tags: ["skill", skill.name],
      author: "OrgOps Skills",
      icon: "SK",
      source: "local-skill",
      skillName: skill.name,
    }));

    const remoteItems: MarketplaceCatalogItem[] = [];
    const envUrl = (process.env.ORGOPS_MARKETPLACE_CATALOG_URL ?? "").trim();
    if (envUrl && isValidHttpUrl(envUrl)) {
      const loaded = await fetchCatalogFromUrl(envUrl, { catalogName: "Configured Remote" });
      remoteItems.push(...loaded.items);
    }

    const dbCatalogs = orm
      .select()
      .from(schema.marketplaceCatalogs)
      .where(eq(schema.marketplaceCatalogs.enabled, 1))
      .all() as Array<{ id: string; name: string; url: string }>;

    for (const cat of dbCatalogs) {
      const loaded = await fetchCatalogFromUrl(cat.url, {
        catalogId: cat.id,
        catalogName: cat.name,
      });
      orm
        .update(schema.marketplaceCatalogs)
        .set({
          last_synced_at: Date.now(),
          last_error: loaded.error ?? null,
        })
        .where(eq(schema.marketplaceCatalogs.id, cat.id))
        .run();
      remoteItems.push(...loaded.items);
    }

    const byId = new Map<string, MarketplaceCatalogItem>();
    for (const item of [...remoteItems, ...CURATED_MARKETPLACE_AGENTS, ...skillItems]) {
      byId.set(item.id, item);
    }
    return [...byId.values()];
  }

  function formatListingApi(row: any, baseUrl: string) {
    const pricing: MarketplacePricing = {
      model: normalizePricingModel(row.pricing_model),
      priceCentsPerTurn: Number(row.price_cents_per_turn ?? 0),
      monthlyPriceCents: Number(row.monthly_price_cents ?? 0),
      topUpMinCents: Math.max(50, Number(row.top_up_min_cents ?? 500)),
      currency: String(row.currency ?? "usd").toLowerCase(),
    };
    return {
      id: row.id,
      listingId: row.id,
      agentName: row.agent_name,
      title: row.title,
      summary: row.summary,
      category: row.category,
      tags: parseJsonStringArray(row.tags_json),
      pricing,
      published: Boolean(row.published),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      publicCatalogUrl: `${baseUrl}/api/marketplace/public-catalog.json`,
      hireEndpoint: `${baseUrl}/api/marketplace/public/hire`,
    };
  }

  function ensureWallet(buyerKey: string, buyerEmail?: string, currency = "usd") {
    const existing = orm
      .select()
      .from(schema.marketplaceWallets)
      .where(eq(schema.marketplaceWallets.buyer_key, buyerKey))
      .get() as any;
    if (existing) return existing;
    const now = Date.now();
    const id = randomUUID();
    orm
      .insert(schema.marketplaceWallets)
      .values({
        id,
        buyer_key: buyerKey,
        buyer_email: buyerEmail ?? null,
        stripe_customer_id: null,
        balance_micros: 0,
        currency: currency.toLowerCase(),
        created_at: now,
        updated_at: now,
      })
      .run();
    return orm
      .select()
      .from(schema.marketplaceWallets)
      .where(eq(schema.marketplaceWallets.id, id))
      .get() as any;
  }

  async function redeemBuyerInvite(inviteUrl: string): Promise<{ ok: boolean; runnerId?: string; error?: string }> {
    const redeemUrl = inviteUrl.endsWith("/redeem")
      ? inviteUrl
      : `${inviteUrl.replace(/\/+$/, "")}/redeem`;
    try {
      const res = await fetchImpl(redeemUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({}),
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        return { ok: false, error: `Buyer invite redeem failed (${res.status}): ${txt.slice(0, 300)}` };
      }
      const data = (await res.json().catch(() => ({}))) as { runner?: { runnerId?: string } };
      return { ok: true, runnerId: data.runner?.runnerId };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  // ---------------------------------------------------------------------------
  // PUBLIC DISTRIBUTABLE CATALOG URL (CORS-enabled, no auth required)
  // ---------------------------------------------------------------------------
  app.get("/api/marketplace/public-catalog.json", (c) => {
    const baseUrl = resolvePublicBaseUrl(c, baseUrlFallback);
    const rows = orm
      .select()
      .from(schema.marketplaceListings)
      .where(eq(schema.marketplaceListings.published, 1))
      .orderBy(desc(schema.marketplaceListings.updated_at))
      .all() as any[];

    const items: MarketplaceCatalogItem[] = rows.map((row) => {
      const formatted = formatListingApi(row, baseUrl);
      return {
        id: `remote:${row.id}`,
        listingId: row.id,
        kind: "remote-agent",
        name: row.agent_name,
        title: row.title,
        summary: row.summary,
        category: row.category || "Community",
        tags: formatted.tags,
        author: new URL(baseUrl).host,
        icon: "RA",
        source: "remote-catalog",
        sellerInstanceUrl: baseUrl,
        hireEndpoint: `${baseUrl}/api/marketplace/public/hire`,
        pricing: formatted.pricing,
      };
    });

    const payload = {
      catalogVersion: 1,
      instanceUrl: baseUrl,
      catalogUrl: `${baseUrl}/api/marketplace/public-catalog.json`,
      hireEndpoint: `${baseUrl}/api/marketplace/public/hire`,
      items,
    };

    return new Response(JSON.stringify(payload, null, 2), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "access-control-allow-origin": "*",
        "cache-control": "public, max-age=30",
      },
    });
  });

  // ---------------------------------------------------------------------------
  // SELLER PUBLIC HIRE ENDPOINT (called by remote buyer instances)
  // ---------------------------------------------------------------------------
  app.post("/api/marketplace/public/hire", async (c) => {
    const baseUrl = resolvePublicBaseUrl(c, baseUrlFallback);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const listingId = typeof body.listingId === "string" ? body.listingId.trim() : "";
    const inviteUrl = typeof body.inviteUrl === "string" ? body.inviteUrl.trim() : "";
    const buyerEmail =
      typeof body.buyerEmail === "string" && body.buyerEmail.trim()
        ? body.buyerEmail.trim().toLowerCase()
        : undefined;
    const buyerInstanceUrl =
      typeof body.buyerInstanceUrl === "string" && body.buyerInstanceUrl.trim()
        ? body.buyerInstanceUrl.trim()
        : undefined;

    if (!listingId) return jsonResponse(c, { error: "listingId is required" }, 400);
    if (!inviteUrl || !isValidHttpUrl(inviteUrl)) {
      return jsonResponse(c, { error: "Valid http(s) inviteUrl is required" }, 400);
    }

    const listing = orm
      .select()
      .from(schema.marketplaceListings)
      .where(eq(schema.marketplaceListings.id, listingId))
      .get() as any;
    if (!listing || !listing.published) {
      return jsonResponse(c, { error: "Published listing not found" }, 404);
    }

    const pricingModel = normalizePricingModel(listing.pricing_model);
    const priceCentsPerTurn = Number(listing.price_cents_per_turn ?? 0);
    const monthlyPriceCents = Number(listing.monthly_price_cents ?? 0);
    const topUpMinCents = Math.max(50, Number(listing.top_up_min_cents ?? 500));
    const currency = String(listing.currency ?? "usd").toLowerCase();
    const buyerKey = buyerEmail || buyerInstanceUrl || `anon:${randomUUID()}`;
    const wallet = ensureWallet(buyerKey, buyerEmail, currency);
    const now = Date.now();
    const hireId = randomUUID();

    const canActivateImmediately =
      pricingModel === "free" ||
      (pricingModel === "per_turn_credits" &&
        Number(wallet.balance_micros ?? 0) >= Math.max(1, priceCentsPerTurn) * 10_000);

    if (canActivateImmediately) {
      const redeemed = await redeemBuyerInvite(inviteUrl);
      if (!redeemed.ok) {
        return jsonResponse(c, { error: redeemed.error ?? "Failed to redeem invite" }, 502);
      }
      orm
        .insert(schema.marketplaceHires)
        .values({
          id: hireId,
          listing_id: listing.id,
          agent_name: listing.agent_name,
          buyer_key: buyerKey,
          buyer_email: buyerEmail ?? null,
          buyer_instance_url: buyerInstanceUrl ?? null,
          invite_url: inviteUrl,
          status: "ACTIVE",
          stripe_checkout_session_id: null,
          redeemed_runner_id: redeemed.runnerId ?? null,
          created_at: now,
          updated_at: now,
        })
        .run();

      return jsonResponse(
        c,
        {
          ok: true,
          status: "active",
          hireId,
          agentName: listing.agent_name,
          redeemed: true,
          runnerId: redeemed.runnerId,
          balanceMicros: Number(wallet.balance_micros ?? 0),
        },
        201,
      );
    }

    // Paid listing & insufficient prepaid credits -> create Stripe Checkout session
    const env = stripeEnv();
    const stripeKey = (env.STRIPE_SECRET_KEY ?? "").trim();
    if (!stripeKey) {
      return jsonResponse(
        c,
        {
          error:
            "Seller instance has a paid listing but STRIPE_SECRET_KEY is not configured on the seller instance.",
        },
        503,
      );
    }

    const requestedTopUpCents = Number(body.topUpCents ?? topUpMinCents);
    const amountCents =
      pricingModel === "subscription"
        ? Math.max(50, monthlyPriceCents)
        : Math.max(topUpMinCents, Number.isFinite(requestedTopUpCents) ? Math.floor(requestedTopUpCents) : topUpMinCents);

    const successUrl =
      typeof body.successUrl === "string" && isValidHttpUrl(body.successUrl)
        ? body.successUrl
        : `${buyerInstanceUrl || baseUrl}/?marketplace_checkout=success&hireId=${encodeURIComponent(hireId)}`;
    const cancelUrl =
      typeof body.cancelUrl === "string" && isValidHttpUrl(body.cancelUrl)
        ? body.cancelUrl
        : `${buyerInstanceUrl || baseUrl}/?marketplace_checkout=cancelled&hireId=${encodeURIComponent(hireId)}`;

    const checkout = await createStripeCheckoutSession({
      secretKey: stripeKey,
      mode: pricingModel === "subscription" ? "subscription" : "payment",
      amountCents,
      currency,
      productName:
        pricingModel === "subscription"
          ? `${listing.title} (OrgOps Agent Subscription)`
          : `${listing.title} — Prepaid Micropayment Credits`,
      productDescription:
        pricingModel === "subscription"
          ? listing.summary
          : `Prepaid credit top-up ($${(amountCents / 100).toFixed(2)}) for ${listing.title} ($${(priceCentsPerTurn / 100).toFixed(2)}/turn).`,
      customerEmail: buyerEmail,
      successUrl,
      cancelUrl,
      metadata: {
        orgopsHireId: hireId,
        orgopsListingId: listing.id,
        orgopsBuyerKey: buyerKey,
        orgopsPricingModel: pricingModel,
        orgopsCreditCents: String(amountCents),
      },
      fetchImpl,
      apiBaseUrl: env.STRIPE_API_BASE_URL,
    });

    orm
      .insert(schema.marketplaceHires)
      .values({
        id: hireId,
        listing_id: listing.id,
        agent_name: listing.agent_name,
        buyer_key: buyerKey,
        buyer_email: buyerEmail ?? null,
        buyer_instance_url: buyerInstanceUrl ?? null,
        invite_url: inviteUrl,
        status: "PENDING_PAYMENT",
        stripe_checkout_session_id: checkout.sessionId,
        redeemed_runner_id: null,
        created_at: now,
        updated_at: now,
      })
      .run();

    return jsonResponse(
      c,
      {
        ok: true,
        status: "payment_required",
        hireId,
        agentName: listing.agent_name,
        checkoutUrl: checkout.checkoutUrl,
        stripeSessionId: checkout.sessionId,
        amountCents,
        currency,
      },
      202,
    );
  });

  // ---------------------------------------------------------------------------
  // STRIPE WEBHOOK (credits buyer wallet & automatically redeems pending hire)
  // ---------------------------------------------------------------------------
  app.post("/api/marketplace/public/stripe-webhook", async (c) => {
    const rawBody = await c.req.text();
    const sigHeader = c.req.header("stripe-signature") ?? "";
    const env = stripeEnv();
    const webhookSecret = (env.STRIPE_WEBHOOK_SECRET ?? "").trim();
    if (!webhookSecret) {
      return jsonResponse(c, { error: "STRIPE_WEBHOOK_SECRET is not configured" }, 503);
    }
    if (!verifyStripeWebhookSignature(rawBody, sigHeader, webhookSecret)) {
      return jsonResponse(c, { error: "Invalid Stripe signature" }, 400);
    }

    let event: Record<string, unknown>;
    try {
      event = JSON.parse(rawBody) as Record<string, unknown>;
    } catch {
      return jsonResponse(c, { error: "Invalid JSON payload" }, 400);
    }

    if (event.type !== "checkout.session.completed") {
      return jsonResponse(c, { received: true, ignored: true });
    }

    const obj = ((event.data as any)?.object ?? {}) as Record<string, unknown>;
    const sessionId = typeof obj.id === "string" ? obj.id : "";
    const metadata = (obj.metadata && typeof obj.metadata === "object"
      ? obj.metadata
      : {}) as Record<string, unknown>;
    const hireId = typeof metadata.orgopsHireId === "string" ? metadata.orgopsHireId : "";
    const buyerKey =
      typeof metadata.orgopsBuyerKey === "string"
        ? metadata.orgopsBuyerKey
        : typeof obj.customer_email === "string"
          ? obj.customer_email.toLowerCase()
          : "";
    const amountTotalCents =
      typeof obj.amount_total === "number"
        ? Math.max(0, Math.floor(obj.amount_total))
        : Math.max(0, Number(metadata.orgopsCreditCents ?? 0));
    const currency = typeof obj.currency === "string" ? obj.currency.toLowerCase() : "usd";

    if (!sessionId || !buyerKey) {
      return jsonResponse(c, { received: true, skipped: "missing sessionId or buyerKey" });
    }

    // Idempotency check on stripe_session_id
    const existingLedger = orm
      .select({ id: schema.marketplaceLedger.id })
      .from(schema.marketplaceLedger)
      .where(eq(schema.marketplaceLedger.stripe_session_id, sessionId))
      .get();

    const wallet = ensureWallet(
      buyerKey,
      typeof obj.customer_email === "string" ? obj.customer_email : undefined,
      currency,
    );
    const creditMicros = amountTotalCents * 10_000;
    const now = Date.now();

    if (!existingLedger && creditMicros > 0) {
      const nextBalance = Number(wallet.balance_micros ?? 0) + creditMicros;
      orm
        .update(schema.marketplaceWallets)
        .set({
          balance_micros: nextBalance,
          stripe_customer_id:
            typeof obj.customer === "string" ? obj.customer : wallet.stripe_customer_id,
          updated_at: now,
        })
        .where(eq(schema.marketplaceWallets.id, wallet.id))
        .run();

      orm
        .insert(schema.marketplaceLedger)
        .values({
          id: randomUUID(),
          wallet_id: wallet.id,
          kind: "TOPUP",
          amount_micros: creditMicros,
          stripe_session_id: sessionId,
          listing_id: typeof metadata.orgopsListingId === "string" ? metadata.orgopsListingId : null,
          agent_name: null,
          channel_id: null,
          note: `Stripe Checkout (${sessionId})`,
          created_at: now,
        })
        .run();
    }

    let hireActivated = false;
    const hire = (hireId
      ? orm.select().from(schema.marketplaceHires).where(eq(schema.marketplaceHires.id, hireId)).get()
      : orm
          .select()
          .from(schema.marketplaceHires)
          .where(eq(schema.marketplaceHires.stripe_checkout_session_id, sessionId))
          .get()) as any;

    if (hire && hire.status !== "ACTIVE") {
      const redeemed = await redeemBuyerInvite(hire.invite_url);
      orm
        .update(schema.marketplaceHires)
        .set({
          status: redeemed.ok ? "ACTIVE" : "REDEEM_FAILED",
          redeemed_runner_id: redeemed.runnerId ?? null,
          updated_at: Date.now(),
        })
        .where(eq(schema.marketplaceHires.id, hire.id))
        .run();
      hireActivated = redeemed.ok;
    }

    return jsonResponse(c, {
      received: true,
      creditedMicros: existingLedger ? 0 : creditMicros,
      hireActivated,
    });
  });

  // ---------------------------------------------------------------------------
  // AUTHENTICATED MARKETPLACE BROWSE, CATALOGS, LISTINGS, HIRE & WALLETS
  // ---------------------------------------------------------------------------
  app.get("/api/marketplace", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const baseUrl = resolvePublicBaseUrl(c, baseUrlFallback);

    const q = (c.req.query("q") ?? "").trim().toLowerCase();
    const category = (c.req.query("category") ?? "").trim().toLowerCase();
    const kind = (c.req.query("kind") ?? "").trim().toLowerCase();

    const allItems = await buildCatalog();
    const categories = [...new Set(allItems.map((item) => item.category))].sort();

    const filtered = allItems.filter((item) => {
      if (kind && (kind === "agent" || kind === "skill" || kind === "remote-agent") && item.kind !== kind) {
        return false;
      }
      if (category && category !== "all" && item.category.toLowerCase() !== category) return false;
      if (q) {
        const haystack = [
          item.name,
          item.title,
          item.summary,
          item.category,
          item.author,
          item.catalogName ?? "",
          ...item.tags,
        ]
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    const visibleAgents = orm
      .select({
        name: schema.agents.name,
        mode: schema.agents.mode,
        description: schema.agents.description,
        visibility: schema.agents.visibility,
        enabled_skills_json: schema.agents.enabled_skills_json,
      })
      .from(schema.agents)
      .all()
      .filter((row: any) => access.canViewAgent(user, row.name))
      .map((row: any) => ({
        name: row.name,
        mode: row.mode,
        description: row.description,
        visibility: row.visibility,
        canManage: access.canManageAgent(user, row.name),
        enabledSkills: parseJsonStringArray(row.enabled_skills_json),
      }));

    const catalogs = orm
      .select()
      .from(schema.marketplaceCatalogs)
      .orderBy(desc(schema.marketplaceCatalogs.created_at))
      .all()
      .map((row: any) => ({
        id: row.id,
        name: row.name,
        url: row.url,
        enabled: Boolean(row.enabled),
        createdAt: row.created_at,
        lastSyncedAt: row.last_synced_at,
        lastError: row.last_error,
      }));

    const listings = orm
      .select()
      .from(schema.marketplaceListings)
      .orderBy(desc(schema.marketplaceListings.updated_at))
      .all()
      .filter((row: any) => access.canManageAgent(user, row.agent_name))
      .map((row: any) => formatListingApi(row, baseUrl));

    return jsonResponse(c, {
      items: filtered,
      categories,
      installedAgents: visibleAgents,
      catalogs,
      myListings: listings,
      publicCatalogUrl: `${baseUrl}/api/marketplace/public-catalog.json`,
      defaultModelId: deps.defaultAgentModel?.() ?? resolveDefaultModelId(orm),
      availableModels: listAvailableChatModels(orm),
    });
  });

  // Remote catalog subscriptions CRUD
  app.get("/api/marketplace/catalogs", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const rows = orm
      .select()
      .from(schema.marketplaceCatalogs)
      .orderBy(desc(schema.marketplaceCatalogs.created_at))
      .all() as any[];
    return jsonResponse(
      c,
      rows.map((row) => ({
        id: row.id,
        name: row.name,
        url: row.url,
        enabled: Boolean(row.enabled),
        createdAt: row.created_at,
        lastSyncedAt: row.last_synced_at,
        lastError: row.last_error,
      })),
    );
  });

  app.post("/api/marketplace/catalogs", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const rawUrl = typeof body.url === "string" ? body.url.trim() : "";
    if (!rawUrl || !isValidHttpUrl(rawUrl)) {
      return jsonResponse(c, { error: "A valid http(s) catalog URL is required" }, 400);
    }
    const name =
      typeof body.name === "string" && body.name.trim()
        ? body.name.trim()
        : new URL(rawUrl).host;
    const existing = orm
      .select({ id: schema.marketplaceCatalogs.id })
      .from(schema.marketplaceCatalogs)
      .where(eq(schema.marketplaceCatalogs.url, rawUrl))
      .get();
    if (existing) {
      return jsonResponse(c, { error: "This catalog URL is already added" }, 409);
    }

    const preview = await fetchCatalogFromUrl(rawUrl, { catalogName: name }, { force: true });
    const id = randomUUID();
    const now = Date.now();
    orm
      .insert(schema.marketplaceCatalogs)
      .values({
        id,
        name,
        url: rawUrl,
        enabled: 1,
        created_by_human_id: user.id && user.username !== "runner" ? user.id : null,
        created_at: now,
        last_synced_at: now,
        last_error: preview.error ?? null,
      })
      .run();

    return jsonResponse(
      c,
      {
        ok: true,
        catalog: {
          id,
          name,
          url: rawUrl,
          enabled: true,
          createdAt: now,
          lastSyncedAt: now,
          lastError: preview.error ?? null,
          itemCount: preview.items.length,
        },
      },
      201,
    );
  });

  app.delete("/api/marketplace/catalogs/:id", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.marketplaceCatalogs)
      .where(eq(schema.marketplaceCatalogs.id, id))
      .get() as any;
    if (!row) return jsonResponse(c, { error: "Catalog not found" }, 404);
    orm.delete(schema.marketplaceCatalogs).where(eq(schema.marketplaceCatalogs.id, id)).run();
    remoteCatalogCache.delete(row.url);
    return jsonResponse(c, { ok: true, deletedId: id });
  });

  // Publish / price your own agents on your distributable public catalog
  app.get("/api/marketplace/listings", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const baseUrl = resolvePublicBaseUrl(c, baseUrlFallback);
    const rows = orm
      .select()
      .from(schema.marketplaceListings)
      .orderBy(desc(schema.marketplaceListings.updated_at))
      .all()
      .filter((row: any) => access.canManageAgent(user, row.agent_name));
    return jsonResponse(c, {
      publicCatalogUrl: `${baseUrl}/api/marketplace/public-catalog.json`,
      listings: rows.map((row: any) => formatListingApi(row, baseUrl)),
    });
  });

  app.post("/api/marketplace/listings", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const baseUrl = resolvePublicBaseUrl(c, baseUrlFallback);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const agentName = typeof body.agentName === "string" ? body.agentName.trim() : "";
    if (!agentName) return jsonResponse(c, { error: "agentName is required" }, 400);
    if (!access.canManageAgent(user, agentName)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const agentRow = orm
      .select()
      .from(schema.agents)
      .where(eq(schema.agents.name, agentName))
      .get() as any;
    if (!agentRow) return jsonResponse(c, { error: `Agent "${agentName}" not found` }, 404);

    const title =
      typeof body.title === "string" && body.title.trim() ? body.title.trim() : agentName;
    const summary =
      typeof body.summary === "string"
        ? body.summary.trim()
        : String(agentRow.description ?? "");
    const category =
      typeof body.category === "string" && body.category.trim()
        ? body.category.trim()
        : "Community";
    const tags = parseJsonStringArray(body.tags);
    const pricingModel = normalizePricingModel(body.pricingModel);
    const priceCentsPerTurn = Math.max(0, Math.floor(Number(body.priceCentsPerTurn ?? 0) || 0));
    const monthlyPriceCents = Math.max(0, Math.floor(Number(body.monthlyPriceCents ?? 0) || 0));
    const topUpMinCents = Math.max(50, Math.floor(Number(body.topUpMinCents ?? 500) || 500));
    const currency =
      typeof body.currency === "string" && body.currency.trim()
        ? body.currency.trim().toLowerCase()
        : "usd";
    const published = body.published === false ? 0 : 1;
    const now = Date.now();

    const existing = orm
      .select()
      .from(schema.marketplaceListings)
      .where(eq(schema.marketplaceListings.agent_name, agentName))
      .get() as any;

    if (existing) {
      orm
        .update(schema.marketplaceListings)
        .set({
          title,
          summary,
          category,
          tags_json: JSON.stringify(tags),
          pricing_model: pricingModel,
          price_cents_per_turn: priceCentsPerTurn,
          monthly_price_cents: monthlyPriceCents,
          top_up_min_cents: topUpMinCents,
          currency,
          published,
          updated_at: now,
        })
        .where(eq(schema.marketplaceListings.id, existing.id))
        .run();
      const updated = orm
        .select()
        .from(schema.marketplaceListings)
        .where(eq(schema.marketplaceListings.id, existing.id))
        .get();
      return jsonResponse(c, { ok: true, listing: formatListingApi(updated, baseUrl) });
    }

    const id = randomUUID();
    orm
      .insert(schema.marketplaceListings)
      .values({
        id,
        agent_name: agentName,
        title,
        summary,
        category,
        tags_json: JSON.stringify(tags),
        pricing_model: pricingModel,
        price_cents_per_turn: priceCentsPerTurn,
        monthly_price_cents: monthlyPriceCents,
        top_up_min_cents: topUpMinCents,
        currency,
        published,
        created_by_human_id: user.id && user.username !== "runner" ? user.id : null,
        created_at: now,
        updated_at: now,
      })
      .run();
    const created = orm
      .select()
      .from(schema.marketplaceListings)
      .where(eq(schema.marketplaceListings.id, id))
      .get();
    return jsonResponse(c, { ok: true, listing: formatListingApi(created, baseUrl) }, 201);
  });

  app.delete("/api/marketplace/listings/:agentName", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const agentName = decodeURIComponent(c.req.param("agentName"));
    if (!access.canManageAgent(user, agentName)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    orm
      .delete(schema.marketplaceListings)
      .where(eq(schema.marketplaceListings.agent_name, agentName))
      .run();
    return jsonResponse(c, { ok: true, agentName });
  });

  // ---------------------------------------------------------------------------
  // BUYER-SIDE CROSS-INSTANCE HIRE (creates scoped invite -> calls seller hireEndpoint)
  // ---------------------------------------------------------------------------
  app.post("/api/marketplace/hire-remote", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const buyerBaseUrl = resolvePublicBaseUrl(c, baseUrlFallback);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const hireEndpoint = typeof body.hireEndpoint === "string" ? body.hireEndpoint.trim() : "";
    const listingId = typeof body.listingId === "string" ? body.listingId.trim() : "";
    const remoteAgentNameRaw = typeof body.agentName === "string" ? body.agentName.trim() : "";
    const channelId = typeof body.channelId === "string" ? body.channelId.trim() : "";
    const buyerEmail =
      typeof body.buyerEmail === "string" && body.buyerEmail.trim()
        ? body.buyerEmail.trim()
        : undefined;
    const topUpCents =
      body.topUpCents !== undefined && Number.isFinite(Number(body.topUpCents))
        ? Math.floor(Number(body.topUpCents))
        : undefined;

    if (!hireEndpoint || !isValidHttpUrl(hireEndpoint)) {
      return jsonResponse(c, { error: "Valid hireEndpoint URL is required" }, 400);
    }
    if (!listingId) return jsonResponse(c, { error: "listingId is required" }, 400);
    const localAgentName = (remoteAgentNameRaw || `remote-${listingId.slice(0, 8)}`).replace(
      /[^a-zA-Z0-9._-]/g,
      "-",
    );
    if (channelId && !access.canManageChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden channel access" }, 403);
    }

    // Create a SCOPED agent invite on this (buyer's) OrgOps instance
    const generated = generateAgentInviteToken();
    const inviteId = randomUUID();
    const now = Date.now();
    const channelIds = channelId ? [channelId] : [];
    orm
      .insert(schema.agentInvites)
      .values({
        id: inviteId,
        name: `marketplace:${localAgentName}`,
        agent_name: localAgentName,
        agent_visibility: AGENT_VISIBILITY.PUBLIC,
        token_hash: generated.hash,
        token_prefix: generated.prefix,
        channel_ids_json: JSON.stringify(channelIds),
        enabled_skills_json: JSON.stringify(["coordination"]),
        allow_channel_expansion: channelIds.length === 0 ? 1 : 0,
        runner_scope_mode: "SCOPED",
        wrapped_config_json: JSON.stringify({}),
        max_uses: 1,
        use_count: 0,
        created_by_type: "HUMAN",
        created_by_id: user.username,
        created_by_human_id: user.id && user.username !== "runner" ? user.id : null,
        owner_human_id: null,
        created_at: now,
        expires_at: now + 7 * 24 * 60 * 60 * 1000,
        revoked_at: null,
        last_redeemed_at: null,
      })
      .run();

    const inviteUrl = `${buyerBaseUrl}/api/agent-invites/public/${encodeURIComponent(generated.token)}`;

    let sellerRes: Response;
    try {
      sellerRes = await fetchImpl(hireEndpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          listingId,
          inviteUrl,
          buyerEmail,
          buyerInstanceUrl: buyerBaseUrl,
          ...(topUpCents ? { topUpCents } : {}),
        }),
      });
    } catch (err) {
      return jsonResponse(
        c,
        { error: `Failed to reach remote marketplace seller: ${err instanceof Error ? err.message : String(err)}` },
        502,
      );
    }

    const sellerData = (await sellerRes.json().catch(() => ({}))) as Record<string, unknown>;
    if (!sellerRes.ok) {
      return jsonResponse(
        c,
        { error: String(sellerData.error ?? `Seller rejected hire (${sellerRes.status})`) },
        sellerRes.status >= 400 && sellerRes.status < 600 ? (sellerRes.status as any) : 502,
      );
    }

    return jsonResponse(
      c,
      {
        ok: true,
        inviteId,
        inviteUrl,
        agentName: localAgentName,
        ...sellerData,
      },
      sellerData.status === "payment_required" ? 202 : 201,
    );
  });

  // ---------------------------------------------------------------------------
  // SELLER WALLETS & PER-TURN MICROPAYMENT DEDUCTION
  // ---------------------------------------------------------------------------
  app.get("/api/marketplace/wallets", (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const wallets = orm
      .select()
      .from(schema.marketplaceWallets)
      .orderBy(desc(schema.marketplaceWallets.updated_at))
      .all() as any[];
    return jsonResponse(
      c,
      wallets.map((w) => ({
        id: w.id,
        buyerKey: w.buyer_key,
        buyerEmail: w.buyer_email,
        balanceMicros: Number(w.balance_micros ?? 0),
        balanceUsd: Number(w.balance_micros ?? 0) / 1_000_000,
        currency: w.currency,
        updatedAt: w.updated_at,
      })),
    );
  });

  app.post("/api/marketplace/wallets/charge", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const buyerKey = typeof body.buyerKey === "string" ? body.buyerKey.trim().toLowerCase() : "";
    const agentName = typeof body.agentName === "string" ? body.agentName.trim() : "";
    const channelId = typeof body.channelId === "string" ? body.channelId.trim() : null;
    const explicitMicros = Number(body.amountMicros);

    if (!buyerKey) return jsonResponse(c, { error: "buyerKey is required" }, 400);
    const wallet = orm
      .select()
      .from(schema.marketplaceWallets)
      .where(eq(schema.marketplaceWallets.buyer_key, buyerKey))
      .get() as any;
    if (!wallet) return jsonResponse(c, { error: "Buyer wallet not found" }, 404);

    let chargeMicros = Number.isFinite(explicitMicros) && explicitMicros > 0 ? Math.floor(explicitMicros) : 0;
    let listingId: string | null = null;
    if (chargeMicros === 0 && agentName) {
      const listing = orm
        .select()
        .from(schema.marketplaceListings)
        .where(eq(schema.marketplaceListings.agent_name, agentName))
        .get() as any;
      if (listing) {
        listingId = listing.id;
        chargeMicros = Math.max(0, Number(listing.price_cents_per_turn ?? 0) * 10_000);
      }
    }
    if (chargeMicros <= 0) {
      return jsonResponse(c, { error: "Positive amountMicros or priced agentName is required" }, 400);
    }
    const currentBalance = Number(wallet.balance_micros ?? 0);
    if (currentBalance < chargeMicros) {
      return jsonResponse(
        c,
        {
          error: "Insufficient prepaid credits for micropayment turn charge",
          balanceMicros: currentBalance,
          requiredMicros: chargeMicros,
        },
        402,
      );
    }

    const nextBalance = currentBalance - chargeMicros;
    const now = Date.now();
    orm
      .update(schema.marketplaceWallets)
      .set({ balance_micros: nextBalance, updated_at: now })
      .where(eq(schema.marketplaceWallets.id, wallet.id))
      .run();
    orm
      .insert(schema.marketplaceLedger)
      .values({
        id: randomUUID(),
        wallet_id: wallet.id,
        kind: "TURN_CHARGE",
        amount_micros: -chargeMicros,
        stripe_session_id: null,
        listing_id: listingId,
        agent_name: agentName || null,
        channel_id: channelId,
        note: typeof body.note === "string" ? body.note : "Per-turn micropayment",
        created_at: now,
      })
      .run();

    return jsonResponse(c, {
      ok: true,
      chargedMicros: chargeMicros,
      balanceMicros: nextBalance,
    });
  });

  // ---------------------------------------------------------------------------
  // LOCAL TEMPLATE & SKILL INSTALL
  // ---------------------------------------------------------------------------
  app.post("/api/marketplace/install", async (c) => {
    const user = c.get("user") as RequestUser | undefined;
    if (!user) return jsonResponse(c, { error: "Unauthorized" }, 401);

    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const itemId = typeof body.itemId === "string" ? body.itemId.trim() : "";
    if (!itemId) return jsonResponse(c, { error: "itemId is required" }, 400);

    const catalog = await buildCatalog();
    const item = catalog.find((entry) => entry.id === itemId);
    if (!item) return jsonResponse(c, { error: `Marketplace item "${itemId}" not found` }, 404);

    if (item.kind === "remote-agent") {
      return jsonResponse(
        c,
        { error: "Remote marketplace agents must be hired via POST /api/marketplace/hire-remote" },
        400,
      );
    }

    if (item.kind === "skill") {
      const targetAgentName = typeof body.agentName === "string" ? body.agentName.trim() : "";
      if (!targetAgentName) {
        return jsonResponse(c, { error: "agentName is required to install a skill" }, 400);
      }
      if (!access.canManageAgent(user, targetAgentName)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
      const agentRow = orm
        .select()
        .from(schema.agents)
        .where(eq(schema.agents.name, targetAgentName))
        .get() as any;
      if (!agentRow) {
        return jsonResponse(c, { error: `Agent "${targetAgentName}" not found` }, 404);
      }
      const currentSkills = parseJsonStringArray(agentRow.enabled_skills_json);
      const skillName = item.skillName ?? item.name;
      const nextSkills = [...new Set([...currentSkills, skillName])];
      orm
        .update(schema.agents)
        .set({
          enabled_skills_json: JSON.stringify(nextSkills),
          updated_at: Date.now(),
        })
        .where(eq(schema.agents.name, targetAgentName))
        .run();

      return jsonResponse(c, {
        ok: true,
        kind: "skill",
        skillName,
        agentName: targetAgentName,
        enabledSkills: nextSkills,
      });
    }

    const tpl = item.agentTemplate;
    if (!tpl) {
      return jsonResponse(c, { error: "Catalog item is missing agentTemplate" }, 400);
    }

    const agentName = (
      typeof body.agentName === "string" && body.agentName.trim()
        ? body.agentName.trim()
        : tpl.suggestedName
    ).replace(/[^a-zA-Z0-9._-]/g, "-");

    if (!/^[a-zA-Z0-9._-]{1,80}$/.test(agentName)) {
      return jsonResponse(
        c,
        { error: "agentName must match ^[a-zA-Z0-9._-]{1,80}$" },
        400,
      );
    }

    const existing = orm
      .select({ name: schema.agents.name })
      .from(schema.agents)
      .where(eq(schema.agents.name, agentName))
      .get();
    if (existing) {
      return jsonResponse(
        c,
        { error: `Agent "${agentName}" already exists. Choose a different name.` },
        409,
      );
    }

    const channelId =
      typeof body.channelId === "string" && body.channelId.trim() ? body.channelId.trim() : null;
    if (channelId && !access.canManageChannel(user, channelId)) {
      return jsonResponse(c, { error: "Forbidden channel access" }, 403);
    }

    const visibility =
      body.visibility === AGENT_VISIBILITY.PRIVATE
        ? AGENT_VISIBILITY.PRIVATE
        : AGENT_VISIBILITY.PUBLIC;
    const ownerHumanId =
      visibility === AGENT_VISIBILITY.PRIVATE && user.id && user.username !== "runner"
        ? user.id
        : null;

    const installedSkillNames = new Set(listSkills().map((s) => s.name));
    const enabledSkills = tpl.enabledSkills.filter((s) => installedSkillNames.has(s));

    const modelId =
      typeof body.modelId === "string" && body.modelId.trim()
        ? body.modelId.trim()
        : tpl.mode === "WRAPPED"
          ? tpl.recommendedModelId ?? "wrapped:none"
          : tpl.recommendedModelId ?? resolveDefaultModelId(orm);

    const assignedRunnerId =
      typeof body.assignedRunnerId === "string" && body.assignedRunnerId.trim()
        ? body.assignedRunnerId.trim()
        : resolveDefaultRunnerId(orm);
    const workspacePath = workspaceRoot
      ? resolve(workspaceRoot, agentName)
      : resolve(".orgops-data/workspaces", agentName);

    const now = Date.now();
    const id = randomUUID();
    orm
      .insert(schema.agents)
      .values({
        id,
        name: agentName,
        icon: item.icon ?? null,
        description: item.summary,
        model_id: modelId,
        soul_contents: tpl.soulContents,
        workspace_path: workspacePath,
        allow_outside_workspace: 0,
        llm_call_timeout_ms: null,
        classic_max_model_steps: null,
        context_session_gap_ms: null,
        emit_audit_events: 1,
        memory_context_mode: tpl.mode === "WRAPPED" ? "OFF" : "PER_CHANNEL_CROSS_CHANNEL",
        mode: tpl.mode,
        visibility,
        owner_human_id: ownerHumanId,
        desired_state: tpl.mode === "WRAPPED" ? "STOPPED" : "RUNNING",
        runtime_state: "STOPPED",
        assigned_runner_id: assignedRunnerId,
        last_heartbeat_at: null,
        created_at: now,
        updated_at: now,
        enabled_skills_json: JSON.stringify(enabledSkills),
        always_preloaded_skills_json: "[]",
        wrapped_config_json: JSON.stringify(tpl.wrappedConfig ?? {}),
        tool_policy_json: JSON.stringify(tpl.toolPolicy ?? {}),
      })
      .run();

    if (channelId) {
      orm
        .insert(schema.channelSubscriptions)
        .values({
          channel_id: channelId,
          subscriber_type: "AGENT",
          subscriber_id: agentName,
        })
        .onConflictDoNothing()
        .run();
    }

    publishDashboardRefresh?.("agent.created", { agentName });

    return jsonResponse(
      c,
      {
        ok: true,
        kind: "agent",
        agent: {
          id,
          name: agentName,
          mode: tpl.mode,
          modelId,
          visibility,
          assignedRunnerId,
          enabledSkills,
          toolPolicy: tpl.toolPolicy ?? {},
        },
        subscribedChannelId: channelId,
      },
      201,
    );
  });
}
