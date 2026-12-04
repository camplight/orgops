import { createHmac, timingSafeEqual } from "node:crypto";

export type StripeCheckoutInput = {
  secretKey: string;
  mode: "payment" | "subscription";
  amountCents: number;
  currency: string;
  productName: string;
  productDescription?: string;
  customerEmail?: string;
  successUrl: string;
  cancelUrl: string;
  metadata?: Record<string, string>;
  fetchImpl?: typeof fetch;
  apiBaseUrl?: string;
};

export type StripeCheckoutResult = {
  sessionId: string;
  checkoutUrl: string;
};

/**
 * Creates a Stripe Checkout Session directly via Stripe's REST API (zero external SDK dependency).
 * Supports both prepaid credit wallet top-ups (`mode: "payment"`) for micropayments and monthly subscriptions.
 */
export async function createStripeCheckoutSession(
  input: StripeCheckoutInput,
): Promise<StripeCheckoutResult> {
  const secretKey = input.secretKey.trim();
  if (!secretKey) {
    throw new Error("STRIPE_SECRET_KEY is required to create a Stripe Checkout session.");
  }
  const amountCents = Math.max(50, Math.floor(input.amountCents));
  const currency = (input.currency || "usd").trim().toLowerCase();
  const baseUrl = (input.apiBaseUrl || "https://api.stripe.com").replace(/\/+$/, "");
  const fetchImpl = input.fetchImpl ?? fetch;

  const params = new URLSearchParams();
  params.set("mode", input.mode);
  params.set("success_url", input.successUrl);
  params.set("cancel_url", input.cancelUrl);
  params.set("line_items[0][quantity]", "1");
  params.set("line_items[0][price_data][currency]", currency);
  params.set("line_items[0][price_data][unit_amount]", String(amountCents));
  params.set("line_items[0][price_data][product_data][name]", input.productName);
  if (input.productDescription) {
    params.set(
      "line_items[0][price_data][product_data][description]",
      input.productDescription.slice(0, 400),
    );
  }
  if (input.mode === "subscription") {
    params.set("line_items[0][price_data][recurring][interval]", "month");
  }
  if (input.customerEmail?.trim()) {
    params.set("customer_email", input.customerEmail.trim());
  }
  if (input.metadata) {
    for (const [k, v] of Object.entries(input.metadata)) {
      if (v !== undefined && v !== null) {
        params.set(`metadata[${k}]`, String(v));
      }
    }
  }

  const res = await fetchImpl(`${baseUrl}/v1/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secretKey}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: params.toString(),
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Stripe Checkout creation failed (${res.status}): ${errText.slice(0, 400)}`);
  }

  const data = (await res.json()) as { id?: string; url?: string };
  if (!data.id || !data.url) {
    throw new Error("Stripe Checkout response was missing id or url.");
  }
  return { sessionId: data.id, checkoutUrl: data.url };
}

/**
 * Verifies a Stripe `Stripe-Signature` webhook header using HMAC-SHA256 + timing-safe comparison.
 */
export function verifyStripeWebhookSignature(
  rawBody: string,
  signatureHeader: string,
  webhookSecret: string,
  options: { toleranceSeconds?: number; nowMs?: number } = {},
): boolean {
  const secret = webhookSecret.trim();
  if (!secret || !signatureHeader) return false;
  const parts = signatureHeader.split(",").map((part) => part.trim());
  let timestamp = "";
  const v1Sigs: string[] = [];
  for (const part of parts) {
    const [k, v] = part.split("=");
    if (k === "t" && v) timestamp = v;
    if (k === "v1" && v) v1Sigs.push(v);
  }
  if (!timestamp || v1Sigs.length === 0) return false;
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) return false;

  const tolerance = options.toleranceSeconds ?? 300;
  const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - tsNum) > tolerance) return false;

  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`, "utf8")
    .digest("hex");
  const expectedBuf = Buffer.from(expected, "utf8");

  return v1Sigs.some((sig) => {
    const sigBuf = Buffer.from(sig, "utf8");
    return sigBuf.length === expectedBuf.length && timingSafeEqual(expectedBuf, sigBuf);
  });
}

export function signStripeWebhookForTest(rawBody: string, webhookSecret: string, timestampSec?: number): string {
  const ts = timestampSec ?? Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", webhookSecret).update(`${ts}.${rawBody}`, "utf8").digest("hex");
  return `t=${ts},v1=${sig}`;
}
