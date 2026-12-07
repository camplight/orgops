import type { Hono } from "hono";
import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify as cryptoVerify,
} from "node:crypto";
import { Buffer } from "node:buffer";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { decryptSecret, encryptSecret, parseMasterKey } from "@orgops/crypto";
import { schema, type OrgOpsDrizzleDb } from "@orgops/db";
import { inferModelCapabilities } from "@orgops/schemas";
import { and, desc, eq, inArray } from "drizzle-orm";
import type { AccessControl, RequestUser } from "./access";

export type SubscriptionProvider =
  | "openai_chatgpt"
  | "anthropic_credits"
  | "anthropic_claude_code"
  | "google_gemini_credits";

export type SubscriptionAuthKind =
  | "oauth_siwc"
  | "api_key_credits"
  | "oauth_setup_token";

export type SubscriptionStatus =
  | "ACTIVE"
  | "NEEDS_REAUTH"
  | "RATE_LIMITED"
  | "ERROR";

export type SubscriptionScopeType = "public" | "team" | "human" | "private";

type SubscriptionRow = {
  id: string;
  provider: string;
  label: string;
  scope_type: string;
  scope_id: string | null;
  auth_kind: string;
  account_email: string | null;
  account_subject: string | null;
  client_id: string | null;
  ext_agent_host_id: string | null;
  granted_scopes_json: string;
  synced_models_json: string;
  expires_at: number | null;
  status: string;
  last_refreshed_at: number | null;
  last_verified_at: number | null;
  last_error: string | null;
  ciphertext_b64: string;
  created_by_human_id: string | null;
  created_at: number;
  updated_at: number;
};

type OpenAiSecretPayload = {
  accessToken: string;
  refreshToken: string;
  idToken?: string;
};

type TokenSecretPayload = {
  token: string;
};

type PendingOpenAiAuth = {
  id: string;
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  mode: "loopback" | "paste";
  clientId: string | null;
  subscriptionId: string | null;
  label: string;
  scopeType: SubscriptionScopeType;
  scopeId: string | null;
  extAgentHostId: string;
  createdByHumanId: string | null;
  createdByUsername: string;
  expiresAt: number;
};

type SubscriptionsDeps = {
  orm: OrgOpsDrizzleDb;
  dataDir: string;
  jsonResponse: (c: any, data: unknown, status?: number) => Response;
  requireAuth: (c: any, next: any) => Response | Promise<Response | void> | void;
  requireRunnerAuth: (c: any, next: any) => Response | Promise<Response | void> | void;
  insertEvent: (input: any) => any;
  access: AccessControl;
  subscriptionFetch?: typeof fetch;
};

export type ResolvedSubscriptionEnvEntry = {
  key: string;
  value: string;
  scopeRank: number;
  updatedAt: number;
};

const OPENAI_AUTH_ISSUER = "https://auth.openai.com";
const OPENAI_AUTHORIZE_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/authorize`;
const OPENAI_TOKEN_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/oauth/token`;
const OPENAI_REVOKE_URL = `${OPENAI_AUTH_ISSUER}/api/accounts/oauth/revoke`;
const OPENAI_JWKS_URL = `${OPENAI_AUTH_ISSUER}/.well-known/jwks.json`;
const OPENAI_API_RESOURCE = "https://api.openai.com/v1";
const OPENAI_SIWC_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const OPENAI_PLAN_SCOPE = "chatgpt.tokens.use.direct";
const OPENAI_DEFAULT_REMOTE_REDIRECT_URI = "http://127.0.0.1:1455/auth/callback";
const OPENAI_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const PENDING_AUTH_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_AUTH = 200;

const KNOWN_SCOPES = new Set<SubscriptionScopeType>([
  "public",
  "team",
  "human",
  "private",
]);
const SAFE_SCOPE_ID_PATTERN = /^[a-zA-Z0-9._ -]+$/;

const SCOPE_RANK: Record<string, number> = {
  package: 0,
  public: 1,
  app: 1,
  team: 2,
  human: 3,
  private: 4,
};

const DEFAULT_OPENAI_SUBSCRIPTION_MODELS = [
  "gpt-6.1-sol",
  "gpt-5.4",
  "gpt-5.2",
];

const DEFAULT_ANTHROPIC_MODELS = [
  "claude-sonnet-4-6",
  "claude-opus-4-6",
  "claude-haiku-4-5",
];

const DEFAULT_GOOGLE_MODELS = [
  "gemini-4-neon",
];

function randomBase64Url(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

function sha256Base64Url(input: string): string {
  return createHash("sha256").update(input).digest("base64url");
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function parseScopeId(input: unknown): string | null {
  if (input === undefined || input === null) return null;
  const value = String(input).trim();
  return value ? value : null;
}

function normalizeScopeType(input: unknown): SubscriptionScopeType | null {
  const normalized = String(input ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (KNOWN_SCOPES.has(normalized as SubscriptionScopeType)) {
    return normalized as SubscriptionScopeType;
  }
  return null;
}

function isRunnerUser(user: RequestUser | undefined): boolean {
  return user?.username === "runner";
}

function isScopedRunner(user: RequestUser | undefined): boolean {
  return isRunnerUser(user) && user?.runnerScope?.mode === "SCOPED";
}

function isHumanUser(user: RequestUser | undefined): user is RequestUser & { username: string } {
  return Boolean(user?.username && user.username !== "runner");
}

function getOrCreateOpenAiHostId(dataDir: string): string {
  const filePath = join(dataDir, "openai-siwc-host-id");
  try {
    if (existsSync(filePath)) {
      const existing = readFileSync(filePath, "utf8").trim();
      if (existing) return existing;
    }
    mkdirSync(dataDir, { recursive: true });
    const hostId = `urn:uuid:${randomUUID()}`;
    writeFileSync(filePath, `${hostId}\n`, { mode: 0o600 });
    return hostId;
  } catch {
    return `urn:uuid:${randomUUID()}`;
  }
}

function decodeBase64UrlJson<T>(segment: string): T {
  const json = Buffer.from(segment, "base64url").toString("utf8");
  return JSON.parse(json) as T;
}

function verifyJwtSignatureWithJwk(input: {
  alg: string;
  signingInput: Buffer;
  signature: Buffer;
  jwk: Record<string, unknown>;
}): boolean {
  const publicKey = createPublicKey({
    key: input.jwk as any,
    format: "jwk",
  });
  const alg = input.alg.toUpperCase();
  if (alg === "RS256" || alg === "RS384" || alg === "RS512") {
    const hashAlg = alg === "RS256" ? "sha256" : alg === "RS384" ? "sha384" : "sha512";
    return cryptoVerify(hashAlg, input.signingInput, publicKey, input.signature);
  }
  if (alg === "ES256" || alg === "ES384" || alg === "ES512") {
    const hashAlg = alg === "ES256" ? "sha256" : alg === "ES384" ? "sha384" : "sha512";
    return cryptoVerify(
      hashAlg,
      input.signingInput,
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      input.signature,
    );
  }
  return false;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderLoopbackCallbackHtml(input: {
  ok: boolean;
  title: string;
  detail: string;
  payload?: Record<string, unknown>;
}): string {
  const messageJson = JSON.stringify({
    type: "orgops:subscription:openai-callback",
    ok: input.ok,
    detail: input.detail,
    ...(input.payload ? { subscription: input.payload } : {}),
  }).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapeHtml(input.title)} · OrgOps</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #020617; color: #e2e8f0; display: grid; place-items: center; min-height: 100vh; margin: 0; padding: 24px; }
    .card { max-width: 460px; width: 100%; background: #0f172a; border: 1px solid #1e293b; border-radius: 12px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 18px; color: ${input.ok ? "#34d399" : "#fb7185"}; }
    p { margin: 0; font-size: 14px; color: #cbd5e1; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(input.title)}</h1>
    <p>${escapeHtml(input.detail)}</p>
  </div>
  <script>
    try {
      if (window.opener) {
        window.opener.postMessage(${messageJson}, "*");
        setTimeout(() => window.close(), 1200);
      }
    } catch {}
  </script>
</body>
</html>`;
}

function serializeSubscription(row: SubscriptionRow) {
  return {
    id: row.id,
    provider: row.provider as SubscriptionProvider,
    label: row.label,
    scopeType: row.scope_type as SubscriptionScopeType,
    scopeId: row.scope_id,
    authKind: row.auth_kind as SubscriptionAuthKind,
    accountEmail: row.account_email,
    accountSubject: row.account_subject,
    clientId: row.client_id,
    grantedScopes: parseJsonStringArray(row.granted_scopes_json),
    syncedModels: parseJsonStringArray(row.synced_models_json),
    expiresAt: row.expires_at,
    status: row.status as SubscriptionStatus,
    lastRefreshedAt: row.last_refreshed_at,
    lastVerifiedAt: row.last_verified_at,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function registerSubscriptionRoutes(app: Hono<any>, deps: SubscriptionsDeps) {
  const { orm, dataDir, jsonResponse, requireAuth, requireRunnerAuth, insertEvent, access } = deps;
  const transport = deps.subscriptionFetch ?? fetch;

  const pendingAuth = new Map<string, PendingOpenAiAuth>();
  const refreshInFlight = new Map<string, Promise<{ accessToken: string; expiresAt: number | null }>>();
  let cachedJwks: { keys: Array<Record<string, unknown>>; fetchedAt: number } | null = null;

  function pruneExpiredPendingAuth() {
    const now = Date.now();
    for (const [key, entry] of pendingAuth) {
      if (entry.expiresAt <= now) pendingAuth.delete(key);
    }
  }

  function listHumanTeamIds(user: RequestUser | undefined): Set<string> {
    if (!isHumanUser(user)) return new Set();
    const rows = orm
      .select({ teamId: schema.teamMemberships.team_id })
      .from(schema.teamMemberships)
      .where(
        and(
          eq(schema.teamMemberships.member_type, "HUMAN"),
          eq(schema.teamMemberships.member_id, user.username),
        ),
      )
      .all();
    return new Set(rows.map((row) => row.teamId));
  }

  function listChannelTeamIdsFor(channelId: string | undefined): string[] {
    if (!channelId) return [];
    const rows = orm
      .select({ teamId: schema.channelSubscriptions.subscriber_id })
      .from(schema.channelSubscriptions)
      .where(
        and(
          eq(schema.channelSubscriptions.channel_id, channelId),
          eq(schema.channelSubscriptions.subscriber_type, "TEAM"),
        ),
      )
      .all();
    return rows.map((row) => row.teamId);
  }

  function canReadScope(
    user: RequestUser | undefined,
    scopeType: string,
    scopeId: string | null,
  ): boolean {
    if (isRunnerUser(user) && !isScopedRunner(user)) return true;
    if (!isHumanUser(user)) return false;
    if (scopeType === "public") return true;
    if (scopeType === "team") return Boolean(scopeId && listHumanTeamIds(user).has(scopeId));
    if (scopeType === "private") return Boolean(scopeId && access.canViewAgent(user, scopeId));
    if (scopeType === "human") return Boolean(scopeId && user.id && scopeId === user.id);
    return false;
  }

  function canWriteScope(
    user: RequestUser | undefined,
    scopeType: string,
    scopeId: string | null,
  ): boolean {
    if (isRunnerUser(user) && !isScopedRunner(user)) return true;
    if (!isHumanUser(user)) return false;
    if (scopeType === "public") return true;
    if (scopeType === "team") return Boolean(scopeId && listHumanTeamIds(user).has(scopeId));
    if (scopeType === "private") return Boolean(scopeId && access.canManageAgent(user, scopeId));
    if (scopeType === "human") return Boolean(scopeId && user.id && scopeId === user.id);
    return false;
  }

  function parseScopeFromBody(
    body: Record<string, unknown>,
    user: RequestUser | undefined,
  ):
    | { ok: true; scopeType: SubscriptionScopeType; scopeId: string | null }
    | { ok: false; error: string } {
    const provided = body.scopeType !== undefined && body.scopeType !== null && String(body.scopeType).trim() !== "";
    const normalized = provided ? normalizeScopeType(body.scopeType) : "public";
    if (!normalized) {
      return { ok: false, error: "Invalid scopeType. Use public, team, human, or private." };
    }
    let scopeId = parseScopeId(body.scopeId);
    if (normalized === "public") {
      scopeId = null;
    } else if (normalized === "human" && !scopeId && isHumanUser(user)) {
      scopeId = user.id ?? null;
    } else if (!scopeId) {
      return { ok: false, error: `scopeId is required for ${normalized} subscriptions.` };
    } else if (!SAFE_SCOPE_ID_PATTERN.test(scopeId)) {
      return { ok: false, error: "scopeId contains invalid characters." };
    }
    return { ok: true, scopeType: normalized, scopeId };
  }

  function getMasterKey(): Buffer {
    return Buffer.from(parseMasterKey(process.env.ORGOPS_MASTER_KEY ?? ""));
  }

  function encryptPayload(payload: unknown): string {
    return encryptSecret(getMasterKey(), JSON.stringify(payload));
  }

  function decryptPayload<T>(ciphertextB64: string): T | null {
    try {
      const text = decryptSecret(getMasterKey(), ciphertextB64);
      return JSON.parse(text) as T;
    } catch {
      return null;
    }
  }

  function upsertModelRows(provider: string, modelNames: string[]) {
    const now = Date.now();
    const synced: string[] = [];
    const seen = new Set<string>();
    for (const rawName of modelNames) {
      const modelName = rawName.trim();
      if (!modelName || seen.has(modelName)) continue;
      seen.add(modelName);
      const id = `${provider}:${modelName}`;
      const capabilities = inferModelCapabilities(provider, modelName);
      const existing = orm
        .select({ id: schema.models.id })
        .from(schema.models)
        .where(eq(schema.models.id, id))
        .get();
      if (existing) {
        orm
          .update(schema.models)
          .set({
            enabled: 1,
            defaults_json: JSON.stringify({ capabilities }),
          })
          .where(eq(schema.models.id, id))
          .run();
      } else {
        orm
          .insert(schema.models)
          .values({
            id,
            provider,
            model_name: modelName,
            enabled: 1,
            defaults_json: JSON.stringify({ capabilities }),
            created_at: now,
          })
          .run();
      }
      synced.push(id);
    }
    return synced;
  }

  async function fetchOpenAiJwks(forceReload = false): Promise<Array<Record<string, unknown>>> {
    if (!forceReload && cachedJwks && Date.now() - cachedJwks.fetchedAt < 60 * 60 * 1000) {
      return cachedJwks.keys;
    }
    const res = await transport(OPENAI_JWKS_URL, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      throw new Error(`Failed to fetch OpenAI JWKS (${res.status}).`);
    }
    const data = (await res.json()) as { keys?: Array<Record<string, unknown>> };
    const keys = Array.isArray(data?.keys) ? data.keys : [];
    cachedJwks = { keys, fetchedAt: Date.now() };
    return keys;
  }

  async function verifyOpenAiIdToken(input: {
    idToken: string;
    expectedAudience: string;
    expectedNonce: string;
  }): Promise<{ sub: string; email: string | null }> {
    const parts = input.idToken.split(".");
    if (parts.length !== 3) {
      throw new Error("Invalid OpenAI ID token format.");
    }
    const [headerPart, payloadPart, sigPart] = parts as [string, string, string];
    const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerPart);
    const payload = decodeBase64UrlJson<{
      iss?: string;
      aud?: string | string[];
      exp?: number;
      nonce?: string;
      sub?: string;
      email?: string;
    }>(payloadPart);

    if (!header.alg) throw new Error("OpenAI ID token missing alg header.");
    let keys = await fetchOpenAiJwks(false);
    let matchedKey = header.kid
      ? keys.find((k) => k.kid === header.kid)
      : keys.find((k) => !k.use || k.use === "sig");
    if (!matchedKey && header.kid) {
      keys = await fetchOpenAiJwks(true);
      matchedKey = keys.find((k) => k.kid === header.kid);
    }
    if (!matchedKey) {
      throw new Error("Unable to locate matching OpenAI signing key in JWKS.");
    }
    const signingInput = Buffer.from(`${headerPart}.${payloadPart}`, "utf8");
    const signature = Buffer.from(sigPart, "base64url");
    const validSig = verifyJwtSignatureWithJwk({
      alg: header.alg,
      signingInput,
      signature,
      jwk: matchedKey,
    });
    if (!validSig) {
      throw new Error("OpenAI ID token signature verification failed.");
    }
    if (payload.iss !== OPENAI_AUTH_ISSUER) {
      throw new Error(`Unexpected OpenAI ID token issuer: ${payload.iss ?? "missing"}.`);
    }
    const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!audiences.includes(input.expectedAudience)) {
      throw new Error("OpenAI ID token audience does not match issued client_id.");
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp < nowSec - 60) {
      throw new Error("OpenAI ID token has expired.");
    }
    if (payload.nonce !== input.expectedNonce) {
      throw new Error("OpenAI ID token nonce mismatch.");
    }
    if (!payload.sub || typeof payload.sub !== "string") {
      throw new Error("OpenAI ID token missing subject.");
    }
    return {
      sub: payload.sub,
      email: typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : null,
    };
  }

  async function syncOpenAiSubscriptionModels(accessToken: string): Promise<string[]> {
    try {
      const res = await transport(`${OPENAI_API_RESOURCE}/models`, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: "application/json",
        },
      });
      if (!res.ok) {
        return upsertModelRows("openai-chatgpt", DEFAULT_OPENAI_SUBSCRIPTION_MODELS);
      }
      const data = (await res.json()) as {
        models?: Array<{ slug?: string; id?: string; visibility?: string }>;
        data?: Array<{ id?: string; slug?: string; visibility?: string }>;
      };
      const items = Array.isArray(data?.models)
        ? data.models
        : Array.isArray(data?.data)
          ? data.data
          : [];
      const NON_CHAT_MODEL_PATTERN =
        /(embedding|whisper|^tts-|dall-e|moderation|transcribe|^gpt-image-)/i;
      const slugs = items
        .filter((item) => !item.visibility || item.visibility === "list")
        .map((item) => (typeof item.slug === "string" ? item.slug : typeof item.id === "string" ? item.id : ""))
        .filter((slug) => Boolean(slug) && !NON_CHAT_MODEL_PATTERN.test(slug));
      return upsertModelRows(
        "openai-chatgpt",
        slugs.length > 0 ? slugs : DEFAULT_OPENAI_SUBSCRIPTION_MODELS,
      );
    } catch {
      return upsertModelRows("openai-chatgpt", DEFAULT_OPENAI_SUBSCRIPTION_MODELS);
    }
  }

  async function completeOpenAiCallback(input: {
    code: string;
    state: string;
    returnedClientId?: string | null;
    error?: string | null;
    errorDescription?: string | null;
    expectedUsername?: string;
  }) {
    pruneExpiredPendingAuth();
    const pending = pendingAuth.get(input.state);
    if (!pending) {
      return {
        ok: false as const,
        status: 400,
        error: "Sign-in session expired or not found. Click 'Continue with ChatGPT' to start again.",
      };
    }
    if (input.expectedUsername && pending.createdByUsername !== input.expectedUsername) {
      return {
        ok: false as const,
        status: 403,
        error: "This sign-in session was started by a different user.",
      };
    }
    pendingAuth.delete(input.state);

    if (input.error) {
      const detail = input.errorDescription || input.error;
      return {
        ok: false as const,
        status: 400,
        error:
          input.error === "access_denied"
            ? "Sign-in was cancelled or ChatGPT plan permission was declined."
            : `OpenAI sign-in failed: ${detail}`,
      };
    }

    if (!input.code?.trim()) {
      return { ok: false as const, status: 400, error: "Callback URL is missing the authorization code." };
    }

    let issuedClientId = pending.clientId;
    const callbackClientId = input.returnedClientId?.trim() || null;
    if (issuedClientId) {
      if (callbackClientId && callbackClientId !== issuedClientId) {
        return {
          ok: false as const,
          status: 400,
          error: "Callback returned a different client_id than the existing registration.",
        };
      }
    } else {
      if (!callbackClientId || callbackClientId === "dynamic_agent_client") {
        return {
          ok: false as const,
          status: 400,
          error: "OpenAI callback did not return an issued client_id.",
        };
      }
      issuedClientId = callbackClientId;
    }

    const tokenRes = await transport(OPENAI_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: issuedClientId,
        code: input.code.trim(),
        code_verifier: pending.verifier,
        redirect_uri: pending.redirectUri,
        resource: OPENAI_API_RESOURCE,
      }),
    });

    if (!tokenRes.ok) {
      const text = await tokenRes.text().catch(() => "");
      return {
        ok: false as const,
        status: 502,
        error: `OpenAI token exchange failed (${tokenRes.status}): ${text.slice(0, 300)}`,
      };
    }

    const tokenData = (await tokenRes.json()) as {
      access_token?: string;
      refresh_token?: string;
      id_token?: string;
      expires_in?: number;
      scope?: string;
    };

    if (!tokenData.access_token || !tokenData.refresh_token || !tokenData.id_token) {
      return {
        ok: false as const,
        status: 502,
        error: "OpenAI token response is missing access_token, refresh_token, or id_token.",
      };
    }

    let identity: { sub: string; email: string | null };
    try {
      identity = await verifyOpenAiIdToken({
        idToken: tokenData.id_token,
        expectedAudience: issuedClientId,
        expectedNonce: pending.nonce,
      });
    } catch (error) {
      return {
        ok: false as const,
        status: 400,
        error: error instanceof Error ? error.message : "Failed to verify OpenAI ID token.",
      };
    }

    const grantedScopes = String(tokenData.scope ?? "")
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!grantedScopes.includes(OPENAI_PLAN_SCOPE)) {
      return {
        ok: false as const,
        status: 400,
        error:
          "You signed in with ChatGPT, but 'Use your ChatGPT plan' permission was not granted. Please reconnect and allow plan usage.",
      };
    }

    const now = Date.now();
    const expiresInSec =
      typeof tokenData.expires_in === "number" && Number.isFinite(tokenData.expires_in)
        ? tokenData.expires_in
        : 3600;
    const expiresAt = now + expiresInSec * 1000;
    const syncedModels = await syncOpenAiSubscriptionModels(tokenData.access_token);
    const ciphertext = encryptPayload({
      accessToken: tokenData.access_token,
      refreshToken: tokenData.refresh_token,
      idToken: tokenData.id_token,
    } satisfies OpenAiSecretPayload);

    let subscriptionId = pending.subscriptionId;
    if (subscriptionId) {
      const existing = orm
        .select()
        .from(schema.providerSubscriptions)
        .where(eq(schema.providerSubscriptions.id, subscriptionId))
        .get() as SubscriptionRow | undefined;
      if (existing) {
        if (existing.account_subject && existing.account_subject !== identity.sub) {
          return {
            ok: false as const,
            status: 409,
            error:
              "Re-authorization signed into a different ChatGPT account. Connect it as a separate subscription instead.",
          };
        }
        orm
          .update(schema.providerSubscriptions)
          .set({
            account_email: identity.email ?? existing.account_email,
            account_subject: identity.sub,
            client_id: issuedClientId,
            ext_agent_host_id: pending.extAgentHostId,
            granted_scopes_json: JSON.stringify(grantedScopes),
            synced_models_json: JSON.stringify(syncedModels),
            expires_at: expiresAt,
            status: "ACTIVE",
            last_refreshed_at: now,
            last_verified_at: now,
            last_error: null,
            ciphertext_b64: ciphertext,
            updated_at: now,
          })
          .where(eq(schema.providerSubscriptions.id, existing.id))
          .run();
        const updated = orm
          .select()
          .from(schema.providerSubscriptions)
          .where(eq(schema.providerSubscriptions.id, existing.id))
          .get() as SubscriptionRow;
        insertEvent({
          type: "audit.subscription.connected",
          payload: {
            subscriptionId: updated.id,
            provider: updated.provider,
            scopeType: updated.scope_type,
            scopeId: updated.scope_id,
            reauthorized: true,
          },
          source: "system",
        });
        return {
          ok: true as const,
          subscription: serializeSubscription(updated),
          syncedModels,
        };
      }
      subscriptionId = null;
    }

    const newId = randomUUID();
    const label =
      pending.label ||
      (identity.email ? `ChatGPT (${identity.email})` : "OpenAI ChatGPT Subscription");
    orm
      .insert(schema.providerSubscriptions)
      .values({
        id: newId,
        provider: "openai_chatgpt",
        label,
        scope_type: pending.scopeType,
        scope_id: pending.scopeId,
        auth_kind: "oauth_siwc",
        account_email: identity.email,
        account_subject: identity.sub,
        client_id: issuedClientId,
        ext_agent_host_id: pending.extAgentHostId,
        granted_scopes_json: JSON.stringify(grantedScopes),
        synced_models_json: JSON.stringify(syncedModels),
        expires_at: expiresAt,
        status: "ACTIVE",
        last_refreshed_at: now,
        last_verified_at: now,
        last_error: null,
        ciphertext_b64: ciphertext,
        created_by_human_id: pending.createdByHumanId,
        created_at: now,
        updated_at: now,
      })
      .run();
    const created = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(eq(schema.providerSubscriptions.id, newId))
      .get() as SubscriptionRow;
    insertEvent({
      type: "audit.subscription.connected",
      payload: {
        subscriptionId: created.id,
        provider: created.provider,
        scopeType: created.scope_type,
        scopeId: created.scope_id,
        syncedModelsCount: syncedModels.length,
      },
      source: "system",
    });
    return {
      ok: true as const,
      subscription: serializeSubscription(created),
      syncedModels,
    };
  }

  /**
   * Single-flight serialized OpenAI SIWC token refresh.
   * Ensures concurrent turns across multiple agents/runners never race rotating refresh tokens.
   */
  async function ensureFreshOpenAiAccessToken(
    subscriptionId: string,
    options?: { forceRefresh?: boolean },
  ): Promise<{ accessToken: string; expiresAt: number | null }> {
    const row = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(eq(schema.providerSubscriptions.id, subscriptionId))
      .get() as SubscriptionRow | undefined;
    if (!row || row.provider !== "openai_chatgpt") {
      throw new Error("OpenAI subscription not found.");
    }
    const secret = decryptPayload<OpenAiSecretPayload>(row.ciphertext_b64);
    if (!secret?.accessToken || !secret?.refreshToken || !row.client_id) {
      throw new Error("OpenAI subscription credentials are incomplete. Please reconnect.");
    }
    const now = Date.now();
    const isFresh =
      !options?.forceRefresh &&
      row.expires_at !== null &&
      row.expires_at > now + OPENAI_REFRESH_BUFFER_MS;
    if (isFresh) {
      return { accessToken: secret.accessToken, expiresAt: row.expires_at };
    }

    const existingPromise = refreshInFlight.get(subscriptionId);
    if (existingPromise) return existingPromise;

    const refreshPromise = (async () => {
      try {
        // Re-read row in case another refresh completed just before we entered.
        const latestRow = orm
          .select()
          .from(schema.providerSubscriptions)
          .where(eq(schema.providerSubscriptions.id, subscriptionId))
          .get() as SubscriptionRow | undefined;
        if (!latestRow || !latestRow.client_id) {
          throw new Error("OpenAI subscription not found.");
        }
        const latestSecret = decryptPayload<OpenAiSecretPayload>(latestRow.ciphertext_b64);
        if (!latestSecret?.refreshToken) {
          throw new Error("OpenAI refresh token missing.");
        }
        if (
          !options?.forceRefresh &&
          latestRow.expires_at !== null &&
          latestRow.expires_at > Date.now() + OPENAI_REFRESH_BUFFER_MS &&
          latestSecret.accessToken
        ) {
          return { accessToken: latestSecret.accessToken, expiresAt: latestRow.expires_at };
        }

        const res = await transport(OPENAI_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: latestRow.client_id,
            refresh_token: latestSecret.refreshToken,
            resource: OPENAI_API_RESOURCE,
          }),
        });
        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const needsReauth = res.status === 400 || res.status === 401;
          const errorMessage = `OpenAI token refresh failed (${res.status}): ${text.slice(0, 240)}`;
          orm
            .update(schema.providerSubscriptions)
            .set({
              status: needsReauth ? "NEEDS_REAUTH" : "ERROR",
              last_error: errorMessage,
              updated_at: Date.now(),
            })
            .where(eq(schema.providerSubscriptions.id, subscriptionId))
            .run();
          insertEvent({
            type: "audit.subscription.error",
            payload: {
              subscriptionId,
              provider: "openai_chatgpt",
              status: needsReauth ? "NEEDS_REAUTH" : "ERROR",
              error: errorMessage,
            },
            source: "system",
          });
          throw new Error(errorMessage);
        }

        const refreshed = (await res.json()) as {
          access_token?: string;
          refresh_token?: string;
          id_token?: string;
          expires_in?: number;
          scope?: string;
        };
        if (!refreshed.access_token) {
          throw new Error("OpenAI refresh response missing access_token.");
        }
        const refreshedAt = Date.now();
        const expiresInSec =
          typeof refreshed.expires_in === "number" && Number.isFinite(refreshed.expires_in)
            ? refreshed.expires_in
            : 3600;
        const expiresAt = refreshedAt + expiresInSec * 1000;
        const nextPayload: OpenAiSecretPayload = {
          accessToken: refreshed.access_token,
          refreshToken: refreshed.refresh_token || latestSecret.refreshToken,
          idToken: refreshed.id_token || latestSecret.idToken,
        };
        const nextScopes = refreshed.scope
          ? refreshed.scope.split(/\s+/).filter(Boolean)
          : parseJsonStringArray(latestRow.granted_scopes_json);

        orm
          .update(schema.providerSubscriptions)
          .set({
            ciphertext_b64: encryptPayload(nextPayload),
            granted_scopes_json: JSON.stringify(nextScopes),
            expires_at: expiresAt,
            status: "ACTIVE",
            last_refreshed_at: refreshedAt,
            last_error: null,
            updated_at: refreshedAt,
          })
          .where(eq(schema.providerSubscriptions.id, subscriptionId))
          .run();
        insertEvent({
          type: "audit.subscription.refreshed",
          payload: {
            subscriptionId,
            provider: "openai_chatgpt",
            expiresAt,
          },
          source: "system",
        });
        return { accessToken: nextPayload.accessToken, expiresAt };
      } finally {
        refreshInFlight.delete(subscriptionId);
      }
    })();

    refreshInFlight.set(subscriptionId, refreshPromise);
    return refreshPromise;
  }

  /**
   * Resolves all active subscription env entries visible to an agent in a channel,
   * using the same precedence as OrgOps secrets: private > human > team > public.
   */
  async function resolveAgentSubscriptionEnvEntries(input: {
    agentName: string;
    channelId?: string;
  }): Promise<ResolvedSubscriptionEnvEntry[]> {
    const agent = orm
      .select({
        ownerHumanId: schema.agents.owner_human_id,
        allowOwnerHumanSecrets: schema.agents.allow_owner_human_secrets,
      })
      .from(schema.agents)
      .where(eq(schema.agents.name, input.agentName))
      .get() as
      | { ownerHumanId: string | null; allowOwnerHumanSecrets: number | null }
      | undefined;

    const channelTeamIds = listChannelTeamIdsFor(input.channelId);
    const allRows = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(inArray(schema.providerSubscriptions.status, ["ACTIVE", "RATE_LIMITED"]))
      .orderBy(desc(schema.providerSubscriptions.updated_at))
      .all() as SubscriptionRow[];

    const matching = allRows.filter((row) => {
      if (row.scope_type === "public") return true;
      if (row.scope_type === "team") {
        return Boolean(row.scope_id && channelTeamIds.includes(row.scope_id));
      }
      if (row.scope_type === "human") {
        return Boolean(
          row.scope_id &&
            agent?.allowOwnerHumanSecrets &&
            row.scope_id === (agent.ownerHumanId ?? ""),
        );
      }
      if (row.scope_type === "private") {
        return row.scope_id === input.agentName;
      }
      return false;
    });

    // Pick the highest-precedence (and most recently updated) row per provider.
    const bestByProvider = new Map<string, SubscriptionRow>();
    for (const row of matching) {
      const prev = bestByProvider.get(row.provider);
      if (!prev) {
        bestByProvider.set(row.provider, row);
        continue;
      }
      const prevRank = SCOPE_RANK[prev.scope_type] ?? 0;
      const nextRank = SCOPE_RANK[row.scope_type] ?? 0;
      if (nextRank > prevRank || (nextRank === prevRank && row.updated_at > prev.updated_at)) {
        bestByProvider.set(row.provider, row);
      }
    }

    const entries: ResolvedSubscriptionEnvEntry[] = [];
    for (const [provider, row] of bestByProvider) {
      const rank = SCOPE_RANK[row.scope_type] ?? 1;
      if (provider === "openai_chatgpt") {
        try {
          const fresh = await ensureFreshOpenAiAccessToken(row.id);
          entries.push(
            { key: "OPENAI_SUBSCRIPTION_ACCESS_TOKEN", value: fresh.accessToken, scopeRank: rank, updatedAt: row.updated_at },
            { key: "OPENAI_SUBSCRIPTION_ID", value: row.id, scopeRank: rank, updatedAt: row.updated_at },
          );
          if (fresh.expiresAt) {
            entries.push({
              key: "OPENAI_SUBSCRIPTION_EXPIRES_AT",
              value: String(fresh.expiresAt),
              scopeRank: rank,
              updatedAt: row.updated_at,
            });
          }
        } catch {
          // Subscription needs reauth or refresh failed; turn will surface clear error if invoked.
        }
      } else if (provider === "anthropic_claude_code") {
        const secret = decryptPayload<TokenSecretPayload>(row.ciphertext_b64);
        if (secret?.token) {
          entries.push({
            key: "CLAUDE_CODE_OAUTH_TOKEN",
            value: secret.token,
            scopeRank: rank,
            updatedAt: row.updated_at,
          });
        }
      } else if (provider === "anthropic_credits") {
        const secret = decryptPayload<TokenSecretPayload>(row.ciphertext_b64);
        if (secret?.token) {
          entries.push({
            key: "ANTHROPIC_API_KEY",
            value: secret.token,
            scopeRank: rank,
            updatedAt: row.updated_at,
          });
        }
      } else if (provider === "google_gemini_credits") {
        const secret = decryptPayload<TokenSecretPayload>(row.ciphertext_b64);
        if (secret?.token) {
          entries.push({
            key: "GOOGLE_API_KEY",
            value: secret.token,
            scopeRank: rank,
            updatedAt: row.updated_at,
          });
        }
      }
    }
    return entries;
  }

  async function verifyAnthropicApiKey(token: string): Promise<{
    ok: boolean;
    models: string[];
    error?: string;
  }> {
    try {
      const res = await transport("https://api.anthropic.com/v1/models", {
        headers: {
          "x-api-key": token,
          "anthropic-version": "2023-06-01",
          Accept: "application/json",
        },
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            models: [],
            error:
              "Anthropic rejected this API key. Make sure you linked your Claude Max/Ultra/Team plan to a Console org and copied a standard Console API key.",
          };
        }
        return {
          ok: false,
          models: [],
          error: `Anthropic verification failed (${res.status}): ${text.slice(0, 200)}`,
        };
      }
      const data = (await res.json().catch(() => ({}))) as {
        data?: Array<{ id?: string }>;
      };
      const discovered = Array.isArray(data?.data)
        ? data.data.map((m) => (typeof m.id === "string" ? m.id : "")).filter(Boolean).slice(0, 12)
        : [];
      return {
        ok: true,
        models: discovered.length > 0 ? discovered : DEFAULT_ANTHROPIC_MODELS,
      };
    } catch (error) {
      return {
        ok: false,
        models: [],
        error: `Could not reach Anthropic API: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async function verifyGoogleGeminiCreditsKey(token: string): Promise<{
    ok: boolean;
    models: string[];
    warning?: string;
    error?: string;
  }> {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon?key=${encodeURIComponent(token)}`;
      const res = await transport(url, { headers: { Accept: "application/json" } });
      if (res.ok) {
        return { ok: true, models: DEFAULT_GOOGLE_MODELS };
      }
      const text = await res.text().catch(() => "");
      if (res.status === 400 || res.status === 401) {
        return {
          ok: false,
          models: [],
          error: "Google AI Studio rejected this API key. Check that you copied the full Gemini API key.",
        };
      }
      if (res.status === 403 || res.status === 404) {
        // Check if the key is valid generally (e.g. free tier before claiming credits/prepay).
        const listRes = await transport(
          `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(token)}`,
          { headers: { Accept: "application/json" } },
        ).catch(() => null);
        if (listRes?.ok) {
          return {
            ok: true,
            models: DEFAULT_GOOGLE_MODELS,
            warning:
              "API key is valid, but Gemini 4 Neon requires paid-tier billing (claim your monthly AI Pro/Ultra credits in AI Studio with the $5 one-time Prepay deposit).",
          };
        }
        return {
          ok: false,
          models: [],
          error: `Google API rejected this key (${res.status}): ${text.slice(0, 200)}`,
        };
      }
      return {
        ok: false,
        models: [],
        error: `Google verification failed (${res.status}): ${text.slice(0, 200)}`,
      };
    } catch (error) {
      return {
        ok: false,
        models: [],
        error: `Could not reach Google Gemini API: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  // --- Routes ---

  app.get("/api/subscriptions/guides", requireAuth, (c) => {
    const reqUrl = new URL(c.req.url);
    const forwardedHost = c.req.header("x-forwarded-host") || c.req.header("host") || reqUrl.host;
    const hostWithoutPort = forwardedHost.split(":")[0] ?? reqUrl.hostname;
    const originHeader = c.req.header("origin") ?? "";
    let originIsLoopback = isLoopbackHost(hostWithoutPort);
    if (originHeader) {
      try {
        originIsLoopback = isLoopbackHost(new URL(originHeader).hostname);
      } catch {
        // Keep host check.
      }
    }
    const apiPort = reqUrl.port || process.env.PORT || "8787";
    const localCallbackUrl = `http://127.0.0.1:${apiPort}/auth/callback`;
    const runners = orm.select().from(schema.runnerNodes).all() as Array<{ last_seen_at: number }>;
    const thresholdMs = Number(process.env.ORGOPS_RUNNER_ONLINE_THRESHOLD_MS) || 15_000;
    const now = Date.now();
    const onlineRunnersCount = runners.filter((r) => now - r.last_seen_at <= thresholdMs).length;

    return jsonResponse(c, {
      canUseLocalCallback: originIsLoopback,
      localCallbackUrl,
      remoteCallbackUrl: OPENAI_DEFAULT_REMOTE_REDIRECT_URI,
      onlineRunnersCount,
      providers: {
        openai_chatgpt: {
          name: "OpenAI (ChatGPT Subscription)",
          plans: "ChatGPT Go, Plus, Pro, Business",
          usageUrl: "https://chatgpt.com/#settings/Usage",
          modelPrefix: "openai-chatgpt:",
        },
        anthropic_credits: {
          name: "Anthropic (Max / Ultra / Team Monthly Credits)",
          plans: "Claude Max ($100/mo), Ultra ($200/mo), Team (up to $500/mo)",
          billingLinkUrl: "https://claude.ai/settings/billing",
          apiKeysUrl: "https://platform.claude.com/settings/keys",
          modelPrefix: "anthropic:",
        },
        anthropic_claude_code: {
          name: "Anthropic (Claude Code Wrapped Agents)",
          plans: "Claude Pro, Max, Ultra, Team, Enterprise",
          setupCommand: "claude setup-token",
          installCommand: "npm install -g @anthropic-ai/claude-code",
          usageUrl: "https://claude.ai/settings/usage",
        },
        google_gemini_credits: {
          name: "Google (AI Pro / Ultra · Gemini 4 Neon)",
          plans: "Google AI Pro ($10/mo), Ultra 5x ($40/mo), Ultra 20x ($100/mo)",
          claimCreditsUrl: "https://aistudio.google.com/docs/google-ai-plans",
          aiStudioUrl: "https://aistudio.google.com/",
          apiKeysUrl: "https://aistudio.google.com/apikey",
          billingUrl: "https://aistudio.google.com/billing",
          defaultModelId: "google:gemini-4-neon",
        },
      },
    });
  });

  app.get("/api/subscriptions", requireAuth, (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const rows = orm
      .select()
      .from(schema.providerSubscriptions)
      .orderBy(desc(schema.providerSubscriptions.updated_at))
      .all() as SubscriptionRow[];
    const visible = rows
      .filter((row) => canReadScope(user, row.scope_type, row.scope_id))
      .map(serializeSubscription);
    return jsonResponse(c, visible);
  });

  app.post("/api/subscriptions/openai/start", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!isHumanUser(user)) {
      return jsonResponse(c, { error: "Human session required to start ChatGPT sign-in." }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const reauthId = typeof body.subscriptionId === "string" ? body.subscriptionId.trim() : "";

    let existing: SubscriptionRow | undefined;
    if (reauthId) {
      existing = orm
        .select()
        .from(schema.providerSubscriptions)
        .where(eq(schema.providerSubscriptions.id, reauthId))
        .get() as SubscriptionRow | undefined;
      if (!existing || existing.provider !== "openai_chatgpt") {
        return jsonResponse(c, { error: "Subscription not found." }, 404);
      }
      if (!canWriteScope(user, existing.scope_type, existing.scope_id)) {
        return jsonResponse(c, { error: "Forbidden" }, 403);
      }
    }

    const scopeParsed = existing
      ? {
          ok: true as const,
          scopeType: existing.scope_type as SubscriptionScopeType,
          scopeId: existing.scope_id,
        }
      : parseScopeFromBody(body, user);
    if (!scopeParsed.ok) return jsonResponse(c, { error: scopeParsed.error }, 400);
    if (!canWriteScope(user, scopeParsed.scopeType, scopeParsed.scopeId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    pruneExpiredPendingAuth();
    if (pendingAuth.size >= MAX_PENDING_AUTH) {
      return jsonResponse(c, { error: "Too many pending sign-ins. Try again shortly." }, 429);
    }

    const reqUrl = new URL(c.req.url);
    const originHeader = c.req.header("origin") ?? "";
    let defaultMode: "loopback" | "paste" = isLoopbackHost(reqUrl.hostname) ? "loopback" : "paste";
    if (originHeader) {
      try {
        defaultMode = isLoopbackHost(new URL(originHeader).hostname) ? "loopback" : "paste";
      } catch {
        // Use reqUrl default.
      }
    }
    const requestedMode =
      body.mode === "loopback" || body.mode === "paste" ? body.mode : defaultMode;
    const apiPort = reqUrl.port || process.env.PORT || "8787";
    const redirectUri =
      requestedMode === "loopback"
        ? `http://127.0.0.1:${apiPort}/auth/callback`
        : OPENAI_DEFAULT_REMOTE_REDIRECT_URI;

    const extAgentHostId = existing?.ext_agent_host_id || getOrCreateOpenAiHostId(dataDir);
    const state = randomBase64Url(32);
    const nonce = randomBase64Url(32);
    const verifier = randomBase64Url(32);
    const challenge = sha256Base64Url(verifier);
    const pendingId = randomUUID();
    const expiresAt = Date.now() + PENDING_AUTH_TTL_MS;

    const existingSecret = existing
      ? decryptPayload<OpenAiSecretPayload>(existing.ciphertext_b64)
      : null;

    const params = new URLSearchParams({
      client_id: existing?.client_id || "dynamic_agent_client",
      ...(!existing?.client_id ? { agent_name_hint: "OrgOps" } : {}),
      ext_agent_host_id: extAgentHostId,
      response_type: "code",
      redirect_uri: redirectUri,
      scope: OPENAI_SIWC_SCOPES,
      resource: OPENAI_API_RESOURCE,
      state,
      nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
      ...(existingSecret?.idToken ? { id_token_hint: existingSecret.idToken } : {}),
      ...(existing?.account_email ? { login_hint: existing.account_email } : {}),
    });

    pendingAuth.set(state, {
      id: pendingId,
      state,
      nonce,
      verifier,
      redirectUri,
      mode: requestedMode,
      clientId: existing?.client_id ?? null,
      subscriptionId: existing?.id ?? null,
      label: typeof body.label === "string" ? body.label.trim() : existing?.label ?? "",
      scopeType: scopeParsed.scopeType,
      scopeId: scopeParsed.scopeId,
      extAgentHostId,
      createdByHumanId: user.id ?? null,
      createdByUsername: user.username,
      expiresAt,
    });

    return jsonResponse(c, {
      pendingId,
      state,
      mode: requestedMode,
      redirectUri,
      authorizeUrl: `${OPENAI_AUTHORIZE_URL}?${params.toString()}`,
      expiresAt,
    });
  });

  // Loopback OAuth callback for local OrgOps instances (OpenAI SIWC requires exact path /auth/callback).
  app.get("/auth/callback", async (c) => {
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    const returnedClientId = c.req.query("client_id") ?? null;
    const error = c.req.query("error") ?? null;
    const errorDescription = c.req.query("error_description") ?? null;

    const result = await completeOpenAiCallback({
      code,
      state,
      returnedClientId,
      error,
      errorDescription,
    });
    if (!result.ok) {
      return c.html(
        renderLoopbackCallbackHtml({
          ok: false,
          title: "ChatGPT sign-in could not be completed",
          detail: result.error,
        }),
        result.status as any,
      );
    }
    return c.html(
      renderLoopbackCallbackHtml({
        ok: true,
        title: "OpenAI ChatGPT subscription connected",
        detail: `Connected${result.subscription.accountEmail ? ` as ${result.subscription.accountEmail}` : ""} (${result.syncedModels.length} models synced). You can close this tab and return to OrgOps.`,
        payload: result.subscription,
      }),
      200,
    );
  });

  app.post("/api/subscriptions/openai/complete", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!isHumanUser(user)) {
      return jsonResponse(c, { error: "Human session required." }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    let code = typeof body.code === "string" ? body.code.trim() : "";
    let state = typeof body.state === "string" ? body.state.trim() : "";
    let returnedClientId =
      typeof body.clientId === "string" && body.clientId.trim() ? body.clientId.trim() : null;
    let error = typeof body.error === "string" ? body.error.trim() : null;
    let errorDescription =
      typeof body.errorDescription === "string" ? body.errorDescription.trim() : null;

    const rawUrl = typeof body.callbackUrl === "string" ? body.callbackUrl.trim() : "";
    if (rawUrl) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        return jsonResponse(
          c,
          { error: "Paste the complete redirect URL starting with http://127.0.0.1:.../auth/callback?..." },
          400,
        );
      }
      code = parsedUrl.searchParams.get("code") ?? code;
      state = parsedUrl.searchParams.get("state") ?? state;
      returnedClientId = parsedUrl.searchParams.get("client_id") ?? returnedClientId;
      error = parsedUrl.searchParams.get("error") ?? error;
      errorDescription = parsedUrl.searchParams.get("error_description") ?? errorDescription;
    }

    if (!state) {
      return jsonResponse(c, { error: "Missing OAuth state parameter in callback URL." }, 400);
    }

    const result = await completeOpenAiCallback({
      code,
      state,
      returnedClientId,
      error,
      errorDescription,
      expectedUsername: user.username,
    });
    if (!result.ok) {
      return jsonResponse(c, { error: result.error }, result.status);
    }
    return jsonResponse(
      c,
      { ok: true, subscription: result.subscription, syncedModels: result.syncedModels },
      201,
    );
  });

  app.post("/api/subscriptions/connect", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    if (!isHumanUser(user)) {
      return jsonResponse(c, { error: "Human session required." }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const provider = String(body.provider ?? "").trim();
    const token = typeof body.token === "string" ? body.token.trim() : "";
    const skipVerify = body.skipVerify === true;
    const rawLabel = typeof body.label === "string" ? body.label.trim() : "";

    if (!token) {
      return jsonResponse(c, { error: "Paste your token or API key before connecting." }, 400);
    }

    const scopeParsed = parseScopeFromBody(body, user);
    if (!scopeParsed.ok) return jsonResponse(c, { error: scopeParsed.error }, 400);
    if (!canWriteScope(user, scopeParsed.scopeType, scopeParsed.scopeId)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    const now = Date.now();
    let authKind: SubscriptionAuthKind;
    let syncedModels: string[] = [];
    let defaultLabel = "";
    let warning: string | undefined;

    if (provider === "anthropic_credits") {
      if (token.startsWith("sk-ant-oat") || token.startsWith("sk-ant-ort")) {
        return jsonResponse(
          c,
          {
            code: "wrong_token_type",
            suggestedProvider: "anthropic_claude_code",
            error:
              "This is a Claude Code OAuth setup token (sk-ant-oat...). Connect it under the Claude Code tab for wrapped Claude Code agents, or paste a Console API key (sk-ant-api...) for native agents.",
          },
          400,
        );
      }
      if (token.startsWith("sk-ant-admin")) {
        return jsonResponse(
          c,
          {
            code: "wrong_token_type",
            error:
              "Anthropic Admin keys (sk-ant-admin...) cannot invoke Claude models. Create a standard API key in platform.claude.com → API Keys.",
          },
          400,
        );
      }
      authKind = "api_key_credits";
      defaultLabel = "Anthropic Claude Credits";
      if (!skipVerify) {
        const verified = await verifyAnthropicApiKey(token);
        if (!verified.ok) {
          return jsonResponse(c, { error: verified.error }, 400);
        }
        syncedModels = upsertModelRows("anthropic", verified.models);
      } else {
        syncedModels = upsertModelRows("anthropic", DEFAULT_ANTHROPIC_MODELS);
      }
    } else if (provider === "anthropic_claude_code") {
      if (token.startsWith("sk-ant-api")) {
        return jsonResponse(
          c,
          {
            code: "wrong_token_type",
            suggestedProvider: "anthropic_credits",
            error:
              "This looks like an Anthropic Console API key (sk-ant-api...). Connect it under the Native Agents (Monthly API Credits) tab instead, or run `claude setup-token` for a Claude Code subscription token.",
          },
          400,
        );
      }
      if (!token.startsWith("sk-ant-oat") || token.length < 40) {
        return jsonResponse(
          c,
          {
            error:
              "Expected a Claude Code setup token starting with `sk-ant-oat01-...` generated by running `claude setup-token`.",
          },
          400,
        );
      }
      authKind = "oauth_setup_token";
      defaultLabel = "Claude Code Subscription";
      syncedModels = [];
    } else if (provider === "google_gemini_credits") {
      authKind = "api_key_credits";
      defaultLabel = "Google Gemini 4 Neon Credits";
      if (!skipVerify) {
        const verified = await verifyGoogleGeminiCreditsKey(token);
        if (!verified.ok) {
          return jsonResponse(c, { error: verified.error }, 400);
        }
        warning = verified.warning;
        syncedModels = upsertModelRows("google", verified.models);
      } else {
        syncedModels = upsertModelRows("google", DEFAULT_GOOGLE_MODELS);
      }
    } else {
      return jsonResponse(
        c,
        {
          error:
            "Unsupported provider. Use anthropic_credits, anthropic_claude_code, or google_gemini_credits (use /api/subscriptions/openai/start for OpenAI).",
        },
        400,
      );
    }

    const ciphertext = encryptPayload({ token } satisfies TokenSecretPayload);
    const label = rawLabel || defaultLabel;

    // Upsert if an existing subscription matches (provider, scopeType, scopeId).
    const existing = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(
        and(
          eq(schema.providerSubscriptions.provider, provider),
          eq(schema.providerSubscriptions.scope_type, scopeParsed.scopeType),
        ),
      )
      .all()
      .find((row) => (row.scope_id ?? null) === scopeParsed.scopeId) as SubscriptionRow | undefined;

    if (existing) {
      orm
        .update(schema.providerSubscriptions)
        .set({
          label,
          auth_kind: authKind,
          synced_models_json: JSON.stringify(syncedModels),
          status: "ACTIVE",
          last_verified_at: now,
          last_error: warning ?? null,
          ciphertext_b64: ciphertext,
          updated_at: now,
        })
        .where(eq(schema.providerSubscriptions.id, existing.id))
        .run();
      const updated = orm
        .select()
        .from(schema.providerSubscriptions)
        .where(eq(schema.providerSubscriptions.id, existing.id))
        .get() as SubscriptionRow;
      insertEvent({
        type: "audit.subscription.connected",
        payload: {
          subscriptionId: updated.id,
          provider,
          scopeType: updated.scope_type,
          scopeId: updated.scope_id,
          updated: true,
        },
        source: "system",
      });
      return jsonResponse(
        c,
        { ok: true, subscription: serializeSubscription(updated), syncedModels, ...(warning ? { warning } : {}) },
        200,
      );
    }

    const id = randomUUID();
    orm
      .insert(schema.providerSubscriptions)
      .values({
        id,
        provider,
        label,
        scope_type: scopeParsed.scopeType,
        scope_id: scopeParsed.scopeId,
        auth_kind: authKind,
        account_email: null,
        account_subject: null,
        client_id: null,
        ext_agent_host_id: null,
        granted_scopes_json: "[]",
        synced_models_json: JSON.stringify(syncedModels),
        expires_at: null,
        status: "ACTIVE",
        last_refreshed_at: null,
        last_verified_at: now,
        last_error: warning ?? null,
        ciphertext_b64: ciphertext,
        created_by_human_id: user.id ?? null,
        created_at: now,
        updated_at: now,
      })
      .run();
    const created = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(eq(schema.providerSubscriptions.id, id))
      .get() as SubscriptionRow;
    insertEvent({
      type: "audit.subscription.connected",
      payload: {
        subscriptionId: created.id,
        provider,
        scopeType: created.scope_type,
        scopeId: created.scope_id,
        updated: false,
      },
      source: "system",
    });
    return jsonResponse(
      c,
      { ok: true, subscription: serializeSubscription(created), syncedModels, ...(warning ? { warning } : {}) },
      201,
    );
  });

  app.post("/api/subscriptions/:id/test", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const id = c.req.param("id");
    const row = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(eq(schema.providerSubscriptions.id, id))
      .get() as SubscriptionRow | undefined;
    if (!row) return jsonResponse(c, { error: "Subscription not found." }, 404);
    if (!canReadScope(user, row.scope_type, row.scope_id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    const now = Date.now();
    if (row.provider === "openai_chatgpt") {
      try {
        const fresh = await ensureFreshOpenAiAccessToken(row.id, { forceRefresh: false });
        const syncedModels = await syncOpenAiSubscriptionModels(fresh.accessToken);
        orm
          .update(schema.providerSubscriptions)
          .set({
            status: "ACTIVE",
            synced_models_json: JSON.stringify(syncedModels),
            last_verified_at: now,
            last_error: null,
            updated_at: now,
          })
          .where(eq(schema.providerSubscriptions.id, row.id))
          .run();
        const updated = orm
          .select()
          .from(schema.providerSubscriptions)
          .where(eq(schema.providerSubscriptions.id, row.id))
          .get() as SubscriptionRow;
        return jsonResponse(c, { ok: true, subscription: serializeSubscription(updated), syncedModels });
      } catch (error) {
        return jsonResponse(
          c,
          { ok: false, error: error instanceof Error ? error.message : "Verification failed." },
          400,
        );
      }
    }

    const secret = decryptPayload<TokenSecretPayload>(row.ciphertext_b64);
    if (!secret?.token) {
      return jsonResponse(c, { ok: false, error: "Stored subscription credential could not be decrypted." }, 500);
    }

    if (row.provider === "anthropic_credits") {
      const verified = await verifyAnthropicApiKey(secret.token);
      if (!verified.ok) {
        orm
          .update(schema.providerSubscriptions)
          .set({ status: "ERROR", last_error: verified.error ?? "Verification failed", updated_at: now })
          .where(eq(schema.providerSubscriptions.id, row.id))
          .run();
        return jsonResponse(c, { ok: false, error: verified.error }, 400);
      }
      const syncedModels = upsertModelRows("anthropic", verified.models);
      orm
        .update(schema.providerSubscriptions)
        .set({
          status: "ACTIVE",
          synced_models_json: JSON.stringify(syncedModels),
          last_verified_at: now,
          last_error: null,
          updated_at: now,
        })
        .where(eq(schema.providerSubscriptions.id, row.id))
        .run();
      const updated = orm
        .select()
        .from(schema.providerSubscriptions)
        .where(eq(schema.providerSubscriptions.id, row.id))
        .get() as SubscriptionRow;
      return jsonResponse(c, { ok: true, subscription: serializeSubscription(updated), syncedModels });
    }

    if (row.provider === "google_gemini_credits") {
      const verified = await verifyGoogleGeminiCreditsKey(secret.token);
      if (!verified.ok) {
        orm
          .update(schema.providerSubscriptions)
          .set({ status: "ERROR", last_error: verified.error ?? "Verification failed", updated_at: now })
          .where(eq(schema.providerSubscriptions.id, row.id))
          .run();
        return jsonResponse(c, { ok: false, error: verified.error }, 400);
      }
      const syncedModels = upsertModelRows("google", verified.models);
      orm
        .update(schema.providerSubscriptions)
        .set({
          status: "ACTIVE",
          synced_models_json: JSON.stringify(syncedModels),
          last_verified_at: now,
          last_error: verified.warning ?? null,
          updated_at: now,
        })
        .where(eq(schema.providerSubscriptions.id, row.id))
        .run();
      const updated = orm
        .select()
        .from(schema.providerSubscriptions)
        .where(eq(schema.providerSubscriptions.id, row.id))
        .get() as SubscriptionRow;
      return jsonResponse(c, {
        ok: true,
        subscription: serializeSubscription(updated),
        syncedModels,
        ...(verified.warning ? { warning: verified.warning } : {}),
      });
    }

    if (row.provider === "anthropic_claude_code") {
      const validFormat = secret.token.startsWith("sk-ant-oat") && secret.token.length >= 40;
      orm
        .update(schema.providerSubscriptions)
        .set({
          status: validFormat ? "ACTIVE" : "ERROR",
          last_verified_at: now,
          last_error: validFormat ? null : "Stored token does not look like a Claude Code setup token.",
          updated_at: now,
        })
        .where(eq(schema.providerSubscriptions.id, row.id))
        .run();
      const updated = orm
        .select()
        .from(schema.providerSubscriptions)
        .where(eq(schema.providerSubscriptions.id, row.id))
        .get() as SubscriptionRow;
      return jsonResponse(
        c,
        { ok: validFormat, subscription: serializeSubscription(updated) },
        validFormat ? 200 : 400,
      );
    }

    return jsonResponse(c, { error: "Unsupported subscription provider." }, 400);
  });

  // Runner mid-turn refresh endpoint (returns short-lived accessToken only; never refresh_token).
  app.post("/api/subscriptions/:id/refresh", requireRunnerAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const id = c.req.param("id");
    const requestedAgent = (c.req.header("x-orgops-agent-name") ?? "").trim();
    if (!requestedAgent) {
      return jsonResponse(c, { error: "x-orgops-agent-name header is required." }, 400);
    }
    if (!access.canManageAgent(user, requestedAgent)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }
    const body = (await c.req.json().catch(() => ({}))) as { forceRefresh?: boolean };
    try {
      const fresh = await ensureFreshOpenAiAccessToken(id, {
        forceRefresh: body.forceRefresh === true,
      });
      return jsonResponse(c, fresh, 200);
    } catch (error) {
      return jsonResponse(
        c,
        { error: error instanceof Error ? error.message : "Failed to refresh subscription token." },
        502,
      );
    }
  });

  app.post("/api/subscriptions/:id/report-error", requireRunnerAuth, async (c) => {
    const id = c.req.param("id");
    const body = (await c.req.json().catch(() => ({}))) as {
      code?: string;
      message?: string;
    };
    const existing = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(eq(schema.providerSubscriptions.id, id))
      .get() as SubscriptionRow | undefined;
    if (!existing) return jsonResponse(c, { error: "Subscription not found." }, 404);
    const nextStatus: SubscriptionStatus =
      body.code === "subscription_sharing_usage_limit_exceeded" || body.code === "rate_limited"
        ? "RATE_LIMITED"
        : body.code === "subscription_auth_expired" ||
            body.code === "subscription_sharing_user_not_eligible"
          ? "NEEDS_REAUTH"
          : "ERROR";
    const now = Date.now();
    orm
      .update(schema.providerSubscriptions)
      .set({
        status: nextStatus,
        last_error: typeof body.message === "string" ? body.message.slice(0, 500) : existing.last_error,
        updated_at: now,
      })
      .where(eq(schema.providerSubscriptions.id, id))
      .run();
    insertEvent({
      type: "audit.subscription.error",
      payload: {
        subscriptionId: id,
        provider: existing.provider,
        status: nextStatus,
        code: body.code ?? "unknown",
        error: body.message ?? "",
      },
      source: "system",
    });
    return jsonResponse(c, { ok: true, status: nextStatus });
  });

  app.delete("/api/subscriptions/:id", requireAuth, async (c) => {
    const user = (c as any).get("user") as RequestUser | undefined;
    const id = c.req.param("id");
    const existing = orm
      .select()
      .from(schema.providerSubscriptions)
      .where(eq(schema.providerSubscriptions.id, id))
      .get() as SubscriptionRow | undefined;
    if (!existing) return jsonResponse(c, { error: "Subscription not found." }, 404);
    if (!canWriteScope(user, existing.scope_type, existing.scope_id)) {
      return jsonResponse(c, { error: "Forbidden" }, 403);
    }

    let remoteRevoked = false;
    if (existing.provider === "openai_chatgpt" && existing.client_id) {
      const secret = decryptPayload<OpenAiSecretPayload>(existing.ciphertext_b64);
      if (secret?.refreshToken) {
        try {
          const revokeRes = await transport(OPENAI_REVOKE_URL, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              token: secret.refreshToken,
              token_type_hint: "refresh_token",
              client_id: existing.client_id,
            }),
          });
          remoteRevoked = revokeRes.ok;
        } catch {
          remoteRevoked = false;
        }
      }
    }

    orm.delete(schema.providerSubscriptions).where(eq(schema.providerSubscriptions.id, id)).run();
    insertEvent({
      type: "audit.subscription.disconnected",
      payload: {
        subscriptionId: existing.id,
        provider: existing.provider,
        scopeType: existing.scope_type,
        scopeId: existing.scope_id,
        remoteRevoked,
      },
      source: "system",
      status: "DELIVERED",
    });
    return jsonResponse(c, { ok: true, remoteRevoked });
  });

  return {
    resolveAgentSubscriptionEnvEntries,
    ensureFreshOpenAiAccessToken,
  };
}
