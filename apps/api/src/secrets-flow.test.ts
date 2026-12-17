import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app";

const tempDirs: string[] = [];

function createTestContext() {
  const dir = mkdtempSync(join(tmpdir(), "orgops-secrets-flow-"));
  tempDirs.push(dir);
  process.env.ORGOPS_MASTER_KEY = randomBytes(32).toString("base64");
  process.env.ORGOPS_RUNNER_TOKEN = "test-runner-token";
  process.env.ORGOPS_ADMIN_USER = "admin";
  process.env.ORGOPS_ADMIN_PASS = "admin";
  const instance = createApp({ dataDir: dir });
  return { ...instance, dir };
}

async function loginAsAdmin(app: ReturnType<typeof createApp>["app"]) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  expect(res.status).toBe(200);
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return cookie;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("secrets update, delegation, and secret.provided flow", () => {
  it("updates an existing secret value in place via PATCH /api/secrets/:id", async () => {
    const { app, db } = createTestContext();
    try {
      const cookie = await loginAsAdmin(app);
      const createRes = await app.request("/api/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "ROTATE_ME", scopeType: "public", value: "v1-secret" }),
      });
      expect(createRes.status).toBe(201);
      const created = (await createRes.json()) as { id: string };

      const patchRes = await app.request(`/api/secrets/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ value: "v2-rotated-secret" }),
      });
      expect(patchRes.status).toBe(200);

      const envRes = await app.request("/api/secrets/env", {
        headers: {
          "x-orgops-runner-token": "test-runner-token",
          "x-orgops-agent-name": "any-agent",
        },
      });
      expect(envRes.status).toBe(200);
      const env = (await envRes.json()) as Record<string, string>;
      expect(env.ROTATE_ME).toBe("v2-rotated-secret");
    } finally {
      db.close();
    }
  });

  it("saves delegated secret to targetAgent and emits secret.provided without leaking value", async () => {
    const { app, db } = createTestContext();
    try {
      const cookie = await loginAsAdmin(app);
      // Create two agents: system and assista-dev
      for (const name of ["system", "assista-dev"]) {
        const res = await app.request("/api/agents", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({
            name,
            modelId: "openai:gpt-4o-mini",
            workspacePath: `.orgops-data/workspaces/${name}`,
          }),
        });
        expect(res.status).toBe(201);
      }

      const chanRes = await app.request("/api/channels", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "setup-chat", agentNames: ["system"] }),
      });
      expect(chanRes.status).toBe(201);
      const channel = (await chanRes.json()) as { id: string };

      const saveRes = await app.request("/api/secrets", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          key: "EMAILOCTOPUS_API_KEY",
          value: "eo_super_secret_value_1234567890",
          targetAgent: "assista-dev",
          channelId: channel.id,
          notifyAgentName: "system",
        }),
      });
      expect(saveRes.status).toBe(201);

      // Verify assista-dev receives the secret, while system does NOT receive the plaintext value
      const assistaEnv = (await (
        await app.request("/api/secrets/env", {
          headers: {
            "x-orgops-runner-token": "test-runner-token",
            "x-orgops-agent-name": "assista-dev",
          },
        })
      ).json()) as Record<string, string>;
      expect(assistaEnv.EMAILOCTOPUS_API_KEY).toBe("eo_super_secret_value_1234567890");

      const systemEnv = (await (
        await app.request("/api/secrets/env", {
          headers: {
            "x-orgops-runner-token": "test-runner-token",
            "x-orgops-agent-name": "system",
          },
        })
      ).json()) as Record<string, string>;
      expect(systemEnv.EMAILOCTOPUS_API_KEY).toBeUndefined();

      // Verify secret.provided event was posted to channel targeting system, without the value
      const eventsRes = await app.request(`/api/events?channelId=${channel.id}`, {
        headers: { cookie },
      });
      expect(eventsRes.status).toBe(200);
      const eventsBody = (await eventsRes.json()) as
        | Array<{ type: string; payload: Record<string, unknown> }>
        | { events: Array<{ type: string; payload: Record<string, unknown> }> };
      const events = Array.isArray(eventsBody) ? eventsBody : eventsBody.events;
      const provided = events.find((event) => event.type === "secret.provided");
      expect(provided).toBeDefined();
      expect(provided?.payload).toMatchObject({
        name: "EMAILOCTOPUS_API_KEY",
        scopeType: "private",
        scopeId: "assista-dev",
        targetAgentName: "system",
        providedBy: "admin",
      });
      expect(JSON.stringify(provided)).not.toContain("eo_super_secret_value_1234567890");
    } finally {
      db.close();
    }
  });
});
