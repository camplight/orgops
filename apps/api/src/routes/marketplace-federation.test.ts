import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app.js";
import { signStripeWebhookForTest } from "../stripe-client.js";

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function loginAsAdmin(app: ReturnType<typeof createApp>["app"]): Promise<string> {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0]!;
}

describe("Federated Paid Marketplace (remote catalogs + Stripe micropayments)", () => {
  const dirs: string[] = [];
  const databases: Array<{ close(): unknown }> = [];
  const prevMasterKey = process.env.ORGOPS_MASTER_KEY;
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    process.env.ORGOPS_MASTER_KEY = crypto.randomBytes(32).toString("base64");
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
    if (prevMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = prevMasterKey;
    // Windows cannot delete a database file that is still open.
    for (const db of databases.splice(0)) db.close();
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("publishes a priced agent on Seller, discovers it on Buyer, runs Stripe Checkout + webhook auto-redeem, and deducts per-turn micropayments", async () => {
    const sellerDir = tempDir("orgops-seller-");
    const buyerDir = tempDir("orgops-buyer-");
    dirs.push(sellerDir, buyerDir);

    const seller = createApp({
      dbPath: path.join(sellerDir, "seller.sqlite"),
      dataDir: sellerDir,
      runnerToken: "seller-runner-tok",
    });
    const buyer = createApp({
      dbPath: path.join(buyerDir, "buyer.sqlite"),
      dataDir: buyerDir,
      runnerToken: "buyer-runner-tok",
    });

    databases.push(seller.db, buyer.db);

    const sellerCookie = await loginAsAdmin(seller.app);
    const buyerCookie = await loginAsAdmin(buyer.app);

    const webhookSecret = "whsec_test_federated_marketplace_123";

    // Store Stripe credentials as encrypted PUBLIC OrgOps secrets on Seller (live secret resolution!)
    for (const [name, value] of [
      ["STRIPE_SECRET_KEY", "sk_test_live_secret_123"],
      ["STRIPE_WEBHOOK_SECRET", webhookSecret],
    ]) {
      const secretRes = await seller.app.request("/api/secrets", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: sellerCookie,
        },
        body: JSON.stringify({ name, value, scopeType: "PUBLIC" }),
      });
      expect(secretRes.status).toBe(201);
    }

    // Create an agent on Seller to monetize
    const createAgentRes = await seller.app.request("/api/agents", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sellerCookie,
      },
      body: JSON.stringify({
        name: "sec-auditor",
        mode: "CLASSIC",
        modelId: "openai:gpt-5.2",
        workspacePath: path.join(sellerDir, "ws-sec-auditor"),
        systemPrompt: "You perform thorough security reviews.",
        description: "Security review specialist",
        visibility: "PUBLIC",
      }),
    });
    expect(createAgentRes.status).toBe(201);

    // Publish sec-auditor at $0.05/turn (5 cents) with $5.00 min top-up
    const publishRes = await seller.app.request("/api/marketplace/listings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: sellerCookie,
      },
      body: JSON.stringify({
        agentName: "sec-auditor",
        title: "Security Auditor Pro",
        summary: "Deep security & threat reviews on demand.",
        category: "Security",
        tags: ["security", "audit"],
        pricingModel: "per_turn_credits",
        priceCentsPerTurn: 5,
        topUpMinCents: 500,
        published: true,
      }),
    });
    expect(publishRes.status).toBe(201);
    const publishedJson = (await publishRes.json()) as {
      listing: { id: string; agentName: string; pricing: { model: string; priceCentsPerTurn: number } };
    };
    expect(publishedJson.listing.pricing.model).toBe("per_turn_credits");
    expect(publishedJson.listing.pricing.priceCentsPerTurn).toBe(5);

    // Route cross-instance fetch calls in-process between Seller, Buyer, and mocked Stripe API
    const stripeSessionsCreated: Array<{ body: string; auth: string }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(urlStr);

      if (url.origin === "https://seller.orgops.test") {
        return seller.app.request(urlStr, init);
      }
      if (url.origin === "https://buyer.orgops.test") {
        return buyer.app.request(urlStr, init);
      }
      if (url.origin === "https://api.stripe.com" && url.pathname === "/v1/checkout/sessions") {
        const headers = new Headers(init?.headers);
        stripeSessionsCreated.push({
          body: String(init?.body ?? ""),
          auth: headers.get("authorization") ?? "",
        });
        return new Response(
          JSON.stringify({
            id: "cs_test_micro_001",
            url: "https://checkout.stripe.com/c/pay/cs_test_micro_001",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      throw new Error(`Unexpected external fetch in test: ${urlStr}`);
    }) as typeof fetch;

    // 1. Public catalog URL on Seller is accessible WITHOUT auth
    const pubCatalogRes = await seller.app.request(
      "https://seller.orgops.test/api/marketplace/public-catalog.json",
    );
    expect(pubCatalogRes.status).toBe(200);
    const pubCatalog = (await pubCatalogRes.json()) as {
      items: Array<{
        kind: string;
        listingId: string;
        hireEndpoint: string;
        pricing: { model: string; priceCentsPerTurn: number };
      }>;
    };
    expect(pubCatalog.items).toHaveLength(1);
    expect(pubCatalog.items[0]!.kind).toBe("remote-agent");
    expect(pubCatalog.items[0]!.hireEndpoint).toBe(
      "https://seller.orgops.test/api/marketplace/public/hire",
    );

    // 2. Buyer subscribes to Seller's catalog URL
    const addCatalogRes = await buyer.app.request(
      "https://buyer.orgops.test/api/marketplace/catalogs",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: buyerCookie,
        },
        body: JSON.stringify({
          name: "Seller Studio",
          url: "https://seller.orgops.test/api/marketplace/public-catalog.json",
        }),
      },
    );
    expect(addCatalogRes.status).toBe(201);

    // Buyer's GET /api/marketplace now includes Seller's remote agent
    const buyerMarketRes = await buyer.app.request("https://buyer.orgops.test/api/marketplace", {
      headers: { cookie: buyerCookie },
    });
    expect(buyerMarketRes.status).toBe(200);
    const buyerMarket = (await buyerMarketRes.json()) as {
      items: Array<{ kind: string; listingId?: string; hireEndpoint?: string; title: string }>;
      catalogs: Array<{ name: string; url: string }>;
    };
    expect(buyerMarket.catalogs).toHaveLength(1);
    const remoteItem = buyerMarket.items.find((i) => i.kind === "remote-agent");
    expect(remoteItem?.title).toBe("Security Auditor Pro");

    // Create a channel on Buyer to invite the remote agent into
    const chRes = await buyer.app.request("https://buyer.orgops.test/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: buyerCookie },
      body: JSON.stringify({ name: "security-reviews", visibility: "PUBLIC" }),
    });
    expect(chRes.status).toBe(201);
    const chJson = (await chRes.json()) as { id?: string; channel?: { id: string } };
    const channelId = chJson.id ?? chJson.channel!.id;

    // 3. Buyer initiates hire-remote -> Seller creates Stripe Checkout session (202 payment_required)
    const hireRes = await buyer.app.request(
      "https://buyer.orgops.test/api/marketplace/hire-remote",
      {
        method: "POST",
        headers: { "content-type": "application/json", cookie: buyerCookie },
        body: JSON.stringify({
          hireEndpoint: remoteItem!.hireEndpoint,
          listingId: remoteItem!.listingId,
          agentName: "hired-sec-auditor",
          channelId,
          buyerEmail: "buyer@acme.co",
          topUpCents: 500,
        }),
      },
    );
    if (hireRes.status !== 202) {
      throw new Error(`Expected 202 from hire-remote, got ${hireRes.status}: ${await hireRes.text()}`);
    }
    expect(hireRes.status).toBe(202);
    const hireJson = (await hireRes.json()) as {
      ok: boolean;
      status: string;
      checkoutUrl: string;
      hireId: string;
      agentName: string;
    };
    expect(hireJson.status).toBe("payment_required");
    expect(hireJson.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_test_micro_001");
    expect(stripeSessionsCreated).toHaveLength(1);
    expect(stripeSessionsCreated[0]!.auth).toBe("Bearer sk_test_live_secret_123");

    // 4. Signed Stripe webhook arrives at Seller -> credits wallet & auto-redeems Buyer's invite URL
    const webhookPayload = JSON.stringify({
      id: "evt_stripe_checkout_001",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_micro_001",
          mode: "payment",
          amount_total: 500,
          currency: "usd",
          customer: "cus_acme_001",
          customer_email: "buyer@acme.co",
          metadata: {
            orgopsHireId: hireJson.hireId,
            orgopsBuyerKey: "buyer@acme.co",
            orgopsListingId: remoteItem!.listingId,
          },
        },
      },
    });
    const sigHeader = signStripeWebhookForTest(webhookPayload, webhookSecret);
    const webhookRes = await seller.app.request(
      "https://seller.orgops.test/api/marketplace/public/stripe-webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": sigHeader,
        },
        body: webhookPayload,
      },
    );
    expect(webhookRes.status).toBe(200);
    const webhookJson = (await webhookRes.json()) as {
      received: boolean;
      creditedMicros: number;
      hireActivated: boolean;
    };
    expect(webhookJson.received).toBe(true);
    expect(webhookJson.creditedMicros).toBe(5_000_000);
    expect(webhookJson.hireActivated).toBe(true);

    // Replay of the exact same Stripe webhook must be idempotent (no double-credit!)
    const replayRes = await seller.app.request(
      "https://seller.orgops.test/api/marketplace/public/stripe-webhook",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "stripe-signature": sigHeader,
        },
        body: webhookPayload,
      },
    );
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as { creditedMicros: number };
    expect(replayJson.creditedMicros).toBe(0);

    // Verify Buyer now has the redeemed WRAPPED remote agent subscribed to #security-reviews!
    const buyerAgentsRes = await buyer.app.request("https://buyer.orgops.test/api/agents", {
      headers: { cookie: buyerCookie },
    });
    const buyerAgents = (await buyerAgentsRes.json()) as Array<{ name: string; mode: string }>;
    expect(buyerAgents.some((a) => a.name === "hired-sec-auditor" && a.mode === "WRAPPED")).toBe(
      true,
    );

    // 5. Verify Seller wallet balance is exactly $5.00 (5_000_000 micros) and per-turn charges work
    const walletsRes = await seller.app.request("/api/marketplace/wallets", {
      headers: { cookie: sellerCookie },
    });
    const walletsJson = (await walletsRes.json()) as Array<{
      id: string;
      buyerKey: string;
      balanceMicros: number;
    }>;
    expect(walletsJson).toHaveLength(1);
    expect(walletsJson[0]!.balanceMicros).toBe(5_000_000);

    // Deduct 1 turn ($0.05 = 50_000 micros)
    const charge1 = await seller.app.request("/api/marketplace/wallets/charge", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "seller-runner-tok",
      },
      body: JSON.stringify({
        buyerKey: walletsJson[0]!.buyerKey,
        amountMicros: 50_000,
        description: "Turn #1 security review",
      }),
    });
    expect(charge1.status).toBe(200);
    const charge1Json = (await charge1.json()) as { balanceMicros: number };
    expect(charge1Json.balanceMicros).toBe(4_950_000);

    // Attempting to overdraw returns HTTP 402 Payment Required
    const overdraw = await seller.app.request("/api/marketplace/wallets/charge", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-orgops-runner-token": "seller-runner-tok",
      },
      body: JSON.stringify({
        buyerKey: walletsJson[0]!.buyerKey,
        amountMicros: 9_000_000,
      }),
    });
    expect(overdraw.status).toBe(402);
  });
});
