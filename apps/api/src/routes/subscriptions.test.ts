import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateKeyPairSync, createSign, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@orgops/db";
import { createApp } from "../app";

type TestApp = ReturnType<typeof createApp>["app"];

const RUNNER_TOKEN = "test-subscriptions-runner-token";
let previousMasterKey: string | undefined;

function base64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function createSignedJwt(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  kid: string,
  payload: Record<string, unknown>,
): string {
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT", kid }));
  const body = base64Url(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  const sig = base64Url(signer.sign(privateKey));
  return `${signingInput}.${sig}`;
}

async function loginAsAdmin(app: TestApp): Promise<string> {
  const res = await app.request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  expect(res.status).toBe(200);
  const setCookie = res.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  return setCookie!.split(";")[0]!;
}

async function createAgent(app: TestApp, cookie: string, name: string, modelId = "openai:gpt-4o-mini") {
  const res = await app.request("http://localhost/api/agents", {
    method: "POST",
    headers: { "content-type": "application/json", cookie },
    body: JSON.stringify({
      name,
      modelId,
      workspacePath: `.orgops-data/workspaces/${name}`,
    }),
  });
  expect(res.status).toBe(201);
}

describe("provider subscriptions routes", () => {
  let dataDir = "";

  beforeEach(() => {
    previousMasterKey = process.env.ORGOPS_MASTER_KEY;
    process.env.ORGOPS_MASTER_KEY = randomBytes(32).toString("base64");
    dataDir = mkdtempSync(join(tmpdir(), "orgops-subs-api-"));
  });

  afterEach(() => {
    if (previousMasterKey === undefined) delete process.env.ORGOPS_MASTER_KEY;
    else process.env.ORGOPS_MASTER_KEY = previousMasterKey;
    if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  });

  it("completes OpenAI SIWC OAuth PKCE flow, verifies JWKS ID token, syncs models, and shares tokens across agents", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "key-1", use: "sig", alg: "RS256" };

    let capturedNonce = "";
    let refreshCallCount = 0;
    let revokeCalled = false;
    let currentSub = "user_openai_123";

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://auth.openai.com/.well-known/jwks.json") {
        return new Response(JSON.stringify({ keys: [jwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      if (url === "https://auth.openai.com/api/accounts/oauth/token") {
        const params = new URLSearchParams(String(init?.body ?? ""));
        const grantType = params.get("grant_type");
        expect(params.get("client_id")).toBe("app_orgops_dyn_1");

        if (grantType === "authorization_code") {
          expect(params.get("code_verifier")).toBeTruthy();
          const nowSec = Math.floor(Date.now() / 1000);
          const idToken = createSignedJwt(privateKey, "key-1", {
            iss: "https://auth.openai.com",
            aud: "app_orgops_dyn_1",
            sub: currentSub,
            email: "alice@example.com",
            nonce: capturedNonce,
            iat: nowSec,
            exp: nowSec + 3600,
          });
          return new Response(
            JSON.stringify({
              access_token: "siwc_access_initial",
              refresh_token: "siwc_refresh_1",
              id_token: idToken,
              expires_in: 3600,
              scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        if (grantType === "refresh_token") {
          refreshCallCount += 1;
          expect(params.get("refresh_token")).toBe("siwc_refresh_1");
          // Simulate slight network latency so concurrent refresh requests collide in the mutex.
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify({
              access_token: "siwc_access_rotated_2",
              refresh_token: "siwc_refresh_2",
              expires_in: 3600,
              scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }

      if (url === "https://api.openai.com/v1/models") {
        const auth = new Headers(init?.headers).get("authorization");
        expect(auth).toMatch(/^Bearer siwc_access_/);
        return new Response(
          JSON.stringify({
            data: [{ id: "gpt-6.1-sol" }, { id: "gpt-5.4" }, { id: "text-embedding-3-large" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (url === "https://auth.openai.com/api/accounts/oauth/revoke") {
        revokeCalled = true;
        return new Response("", { status: 200 });
      }

      throw new Error(`Unexpected upstream URL: ${url}`);
    };

    const { app } = createApp({
      db: openDb(":memory:"),
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: RUNNER_TOKEN,
      subscriptionFetch: mockFetch,
    });

    const cookie = await loginAsAdmin(app);
    await createAgent(app, cookie, "AgentAlpha", "openai-chatgpt:gpt-6.1-sol");
    await createAgent(app, cookie, "AgentBeta", "openai-chatgpt:gpt-6.1-sol");

    // 1. Start OpenAI SIWC flow
    const startRes = await app.request("http://127.0.0.1:8787/api/subscriptions/openai/start", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ scopeType: "public" }),
    });
    expect(startRes.status).toBe(200);
    const startBody = (await startRes.json()) as {
      authorizeUrl: string;
      mode: string;
      state: string;
      redirectUri: string;
    };
    expect(startBody.mode).toBe("loopback");
    const authUrl = new URL(startBody.authorizeUrl);
    expect(authUrl.origin).toBe("https://auth.openai.com");
    expect(authUrl.searchParams.get("client_id")).toBe("dynamic_agent_client");
    expect(authUrl.searchParams.get("agent_name_hint")).toBe("OrgOps");
    expect(authUrl.searchParams.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(authUrl.searchParams.get("resource")).toBe("https://api.openai.com/v1");
    expect(authUrl.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
    capturedNonce = authUrl.searchParams.get("nonce") ?? "";
    expect(capturedNonce).toBeTruthy();

    // 2. Complete via paste-URL endpoint (works for both remote and local fallback)
    const completeRes = await app.request("http://127.0.0.1:8787/api/subscriptions/openai/complete", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        callbackUrl: `${startBody.redirectUri}?code=test_auth_code_1&state=${encodeURIComponent(startBody.state)}&client_id=app_orgops_dyn_1`,
      }),
    });
    expect(completeRes.status).toBe(201);
    const completeBody = (await completeRes.json()) as {
      subscription: {
        id: string;
        provider: string;
        accountEmail: string;
        status: string;
        syncedModels: string[];
      };
      syncedModels: string[];
    };
    expect(completeBody.subscription.provider).toBe("openai_chatgpt");
    expect(completeBody.subscription.accountEmail).toBe("alice@example.com");
    expect(completeBody.subscription.status).toBe("ACTIVE");
    expect(completeBody.syncedModels).toContain("openai-chatgpt:gpt-6.1-sol");
    expect(completeBody.syncedModels).not.toContain("openai-chatgpt:text-embedding-3-large");

    // 3. List subscriptions never leaks tokens
    const listRes = await app.request("http://localhost/api/subscriptions", {
      headers: { cookie },
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("siwc_access_initial");
    expect(listText).not.toContain("siwc_refresh_1");

    // 4. Both AgentAlpha and AgentBeta receive the shared subscription access token via /api/secrets/env
    for (const agentName of ["AgentAlpha", "AgentBeta"]) {
      const envRes = await app.request("http://localhost/api/secrets/env", {
        headers: {
          "x-orgops-runner-token": RUNNER_TOKEN,
          "x-orgops-agent-name": agentName,
        },
      });
      expect(envRes.status).toBe(200);
      const envBody = (await envRes.json()) as Record<string, string>;
      expect(envBody.OPENAI_SUBSCRIPTION_ACCESS_TOKEN).toBe("siwc_access_initial");
      expect(envBody.OPENAI_SUBSCRIPTION_ID).toBe(completeBody.subscription.id);
      expect(envBody.OPENAI_SUBSCRIPTION_EXPIRES_AT).toBeTruthy();
    }

    // 5. Concurrent refresh mutex: 5 simultaneous runner refresh calls hit upstream exactly ONCE
    const subId = completeBody.subscription.id;
    const refreshResponses = await Promise.all(
      Array.from({ length: 5 }, () =>
        app.request(`http://localhost/api/subscriptions/${encodeURIComponent(subId)}/refresh`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-orgops-runner-token": RUNNER_TOKEN,
            "x-orgops-agent-name": "AgentAlpha",
          },
          body: JSON.stringify({ forceRefresh: true }),
        }),
      ),
    );
    expect(refreshCallCount).toBe(1);
    for (const r of refreshResponses) {
      expect(r.status).toBe(200);
      const body = (await r.json()) as { accessToken: string };
      expect(body.accessToken).toBe("siwc_access_rotated_2");
    }

    // Human cannot call runner-only refresh endpoint
    const forbiddenRefresh = await app.request(
      `http://localhost/api/subscriptions/${encodeURIComponent(subId)}/refresh`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-agent-name": "AgentAlpha",
          cookie,
        },
        body: "{}",
      },
    );
    expect([401, 403]).toContain(forbiddenRefresh.status);

    // 6. Reauth rejects a different OpenAI account (sub mismatch -> 409)
    const reauthStart = await app.request("http://127.0.0.1:8787/api/subscriptions/openai/start", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ subscriptionId: subId }),
    });
    expect(reauthStart.status).toBe(200);
    const reauthBody = (await reauthStart.json()) as { authorizeUrl: string; state: string; redirectUri: string };
    capturedNonce = new URL(reauthBody.authorizeUrl).searchParams.get("nonce") ?? "";
    currentSub = "user_different_999";
    const reauthComplete = await app.request("http://127.0.0.1:8787/api/subscriptions/openai/complete", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        callbackUrl: `${reauthBody.redirectUri}?code=test_code_2&state=${encodeURIComponent(reauthBody.state)}&client_id=app_orgops_dyn_1`,
      }),
    });
    expect(reauthComplete.status).toBe(409);

    // 7. Billing records $0 cost for openai-chatgpt:* subscription models
    const billingRes = await app.request("http://localhost/api/billing/usage", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orgops-runner-token": RUNNER_TOKEN },
      body: JSON.stringify({
        agentName: "AgentAlpha",
        modelId: "openai-chatgpt:gpt-6.1-sol",
        inputTokens: 1500,
        outputTokens: 500,
        metadata: { authMode: "subscription" },
      }),
    });
    expect(billingRes.status).toBe(201);
    const billingBody = (await billingRes.json()) as { costUsdMicros: number; priceFound: boolean };
    expect(billingBody.costUsdMicros).toBe(0);
    expect(billingBody.priceFound).toBe(true);

    // 8. Disconnect revokes OpenAI refresh token and deletes subscription
    const delRes = await app.request(`http://localhost/api/subscriptions/${encodeURIComponent(subId)}`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(delRes.status).toBe(200);
    expect(revokeCalled).toBe(true);
  });

  it("rejects OpenAI SIWC tokens missing chatgpt.tokens.use.direct scope", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid: "k-scope", use: "sig", alg: "RS256" };
    let capturedNonce = "";

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url === "https://auth.openai.com/.well-known/jwks.json") {
        return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
      }
      if (url === "https://auth.openai.com/api/accounts/oauth/token") {
        const nowSec = Math.floor(Date.now() / 1000);
        const idToken = createSignedJwt(privateKey, "k-scope", {
          iss: "https://auth.openai.com",
          aud: "app_orgops_scope_1",
          sub: "u1",
          nonce: capturedNonce,
          iat: nowSec,
          exp: nowSec + 3600,
        });
        return new Response(
          JSON.stringify({
            access_token: "siwc_no_direct",
            refresh_token: "siwc_ref",
            id_token: idToken,
            expires_in: 3600,
            scope: "openid profile email offline_access",
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const { app } = createApp({
      db: openDb(":memory:"),
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: RUNNER_TOKEN,
      subscriptionFetch: mockFetch,
    });

    const cookie = await loginAsAdmin(app);
    const startRes = await app.request("http://localhost:8787/api/subscriptions/openai/start", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ scopeType: "public" }),
    });
    const startBody = (await startRes.json()) as { authorizeUrl: string; state: string; redirectUri: string };
    capturedNonce = new URL(startBody.authorizeUrl).searchParams.get("nonce") ?? "";

    const completeRes = await app.request("http://localhost:8787/api/subscriptions/openai/complete", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        callbackUrl: `${startBody.redirectUri}?code=abc&state=${encodeURIComponent(startBody.state)}&client_id=app_orgops_scope_1`,
      }),
    });
    expect(completeRes.status).toBe(400);
    const errBody = (await completeRes.json()) as { error: string };
    expect(errBody.error).toMatch(/chatgpt\.tokens\.use\.direct|Use your ChatGPT plan/i);
  });

  it("connects Anthropic credits, Claude Code token with smart key-type hints, and Google gemini-4-neon with scope precedence", async () => {
    let googleRateLimited = false;

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url === "https://api.anthropic.com/v1/models") {
        const key = new Headers(init?.headers).get("x-api-key");
        if (key !== "sk-ant-api03-valid-credits-key") {
          return new Response(JSON.stringify({ error: { message: "invalid x-api-key" } }), { status: 401 });
        }
        return new Response(
          JSON.stringify({ data: [{ id: "claude-sonnet-5-5" }, { id: "claude-opus-5-5" }] }),
          { status: 200 },
        );
      }

      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon?")) {
        if (googleRateLimited) {
          return new Response(JSON.stringify({ error: { message: "paid tier required" } }), { status: 403 });
        }
        return new Response(JSON.stringify({ name: "models/gemini-4-neon" }), {
          status: 200,
        });
      }

      if (url.startsWith("https://generativelanguage.googleapis.com/v1beta/models?")) {
        return new Response(
          JSON.stringify({
            models: [{ name: "models/gemini-4-neon" }, { name: "models/gemini-2.5-flash" }],
          }),
          { status: 200 },
        );
      }

      throw new Error(`Unexpected upstream URL: ${url}`);
    };

    const { app } = createApp({
      db: openDb(":memory:"),
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken: RUNNER_TOKEN,
      subscriptionFetch: mockFetch,
    });

    const cookie = await loginAsAdmin(app);
    await createAgent(app, cookie, "Worker1", "google:gemini-4-neon");
    await createAgent(app, cookie, "Worker2", "anthropic:claude-sonnet-5-5");

    // Wrong Anthropic token type: pasting sk-ant-oat01 into anthropic_credits gives smart switch hint
    const wrongAnthropicRes = await app.request("http://localhost/api/subscriptions/connect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        provider: "anthropic_credits",
        token: "sk-ant-oat01-wrong-tab-token-1234567890",
        scopeType: "public",
      }),
    });
    expect(wrongAnthropicRes.status).toBe(400);
    const wrongAnthropicBody = (await wrongAnthropicRes.json()) as {
      code?: string;
      suggestedProvider?: string;
    };
    expect(wrongAnthropicBody.code).toBe("wrong_token_type");
    expect(wrongAnthropicBody.suggestedProvider).toBe("anthropic_claude_code");

    // Connect Anthropic monthly credits (public)
    const antCreditsRes = await app.request("http://localhost/api/subscriptions/connect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        provider: "anthropic_credits",
        token: "sk-ant-api03-valid-credits-key",
        scopeType: "public",
      }),
    });
    expect(antCreditsRes.status).toBe(201);
    const antCreditsBody = (await antCreditsRes.json()) as { syncedModels: string[] };
    expect(antCreditsBody.syncedModels).toContain("anthropic:claude-sonnet-5-5");

    // Connect Claude Code shared token (public)
    const claudeCodeRes = await app.request("http://localhost/api/subscriptions/connect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        provider: "anthropic_claude_code",
        token: "sk-ant-oat01-shared-claude-code-token-1234567890",
        scopeType: "public",
      }),
    });
    expect(claudeCodeRes.status).toBe(201);

    // Connect Google Gemini 4 Neon (public)
    const googleRes = await app.request("http://localhost/api/subscriptions/connect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        provider: "google_gemini_credits",
        token: "AIzaSyValidGemini4NeonCreditsKey12345",
        scopeType: "public",
      }),
    });
    expect(googleRes.status).toBe(201);
    const googleBody = (await googleRes.json()) as {
      subscription: { id: string; status: string };
      syncedModels: string[];
    };
    expect(googleBody.subscription.status).toBe("ACTIVE");
    expect(googleBody.syncedModels).toContain("google:gemini-4-neon");

    // Private Google key for Worker1 overrides public Google key
    const privateGoogleRes = await app.request("http://localhost/api/subscriptions/connect", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        provider: "google_gemini_credits",
        token: "AIzaSyWorker1PrivateOverrideKey999999",
        scopeType: "private",
        scopeId: "Worker1",
      }),
    });
    expect(privateGoogleRes.status).toBe(201);

    // Check /api/secrets/env resolution for Worker1 vs Worker2
    const env1Res = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": RUNNER_TOKEN,
        "x-orgops-agent-name": "Worker1",
      },
    });
    expect(env1Res.status).toBe(200);
    const env1 = (await env1Res.json()) as Record<string, string>;
    expect(env1.GOOGLE_API_KEY).toBe("AIzaSyWorker1PrivateOverrideKey999999");
    expect(env1.ANTHROPIC_API_KEY).toBe("sk-ant-api03-valid-credits-key");
    expect(env1.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-shared-claude-code-token-1234567890");

    const env2Res = await app.request("http://localhost/api/secrets/env", {
      headers: {
        "x-orgops-runner-token": RUNNER_TOKEN,
        "x-orgops-agent-name": "Worker2",
      },
    });
    expect(env2Res.status).toBe(200);
    const env2 = (await env2Res.json()) as Record<string, string>;
    expect(env2.GOOGLE_API_KEY).toBe("AIzaSyValidGemini4NeonCreditsKey12345");
    expect(env2.ANTHROPIC_API_KEY).toBe("sk-ant-api03-valid-credits-key");
    expect(env2.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-shared-claude-code-token-1234567890");

    // Verify /test endpoint and runner /report-error status updates
    googleRateLimited = true;
    const testRes = await app.request(
      `http://localhost/api/subscriptions/${encodeURIComponent(googleBody.subscription.id)}/test`,
      { method: "POST", headers: { cookie } },
    );
    expect(testRes.status).toBe(200);
    const testBody = (await testRes.json()) as { warning?: string };
    expect(testBody.warning).toMatch(/paid-tier|prepay|credits/i);

    const reportRes = await app.request(
      `http://localhost/api/subscriptions/${encodeURIComponent(googleBody.subscription.id)}/report-error`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "x-orgops-runner-token": RUNNER_TOKEN },
        body: JSON.stringify({ code: "rate_limited", message: "Quota exhausted" }),
      },
    );
    expect(reportRes.status).toBe(200);
    const listAfterRes = await app.request("http://localhost/api/subscriptions", {
      headers: { cookie },
    });
    const listAfter = (await listAfterRes.json()) as Array<{ id: string; status: string; lastError?: string }>;
    const updatedGoogle = listAfter.find((s) => s.id === googleBody.subscription.id);
    expect(updatedGoogle?.status).toBe("RATE_LIMITED");
    expect(updatedGoogle?.lastError).toBe("Quota exhausted");
  });
});
