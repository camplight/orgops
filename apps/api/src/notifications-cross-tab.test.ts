import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app";

const tempDirs: string[] = [];

function createTestContext() {
  const dir = mkdtempSync(join(tmpdir(), "orgops-notif-crosstab-"));
  tempDirs.push(dir);
  process.env.ORGOPS_MASTER_KEY = randomBytes(32).toString("base64");
  process.env.ORGOPS_RUNNER_TOKEN = "test-runner-token";
  process.env.ORGOPS_ADMIN_USER = "admin";
  process.env.ORGOPS_ADMIN_PASS = "admin";
  return createApp({ dataDir: dir });
}

async function loginAsAdmin(app: ReturnType<typeof createApp>["app"]) {
  const res = await app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  expect(res.status).toBe(200);
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("cross-tab notification read synchronization", () => {
  it("publishes notifications.read on human topic when channel notifications are marked read", async () => {
    const { app, bus, db } = createTestContext();
    try {
      const cookie = await loginAsAdmin(app);
      const agentRes = await app.request("/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name: "helper",
          modelId: "openai:gpt-4o-mini",
          workspacePath: ".orgops-data/workspaces/helper",
        }),
      });
      expect(agentRes.status).toBe(201);

      const chanRes = await app.request("/api/channels", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "dm-helper", kind: "GROUP" }),
      });
      expect(chanRes.status).toBe(201);
      const channel = (await chanRes.json()) as { id: string };
      await app.request(`/api/channels/${channel.id}/subscribe`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": "test-runner-token",
        },
        body: JSON.stringify({ subscriberType: "HUMAN", subscriberId: "admin" }),
      });

      const published: Array<Record<string, unknown>> = [];
      const unsubscribe = bus.subscribe("human:admin", (msg) => {
        published.push(msg as Record<string, unknown>);
      });

      try {
        const agentMsg = await app.request("/api/events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-orgops-runner-token": "test-runner-token",
          },
          body: JSON.stringify({
            type: "message.created",
            channelId: channel.id,
            source: "agent:helper",
            payload: { text: "@admin Hello from helper!" },
          }),
        });
        expect(agentMsg.status).toBe(201);

        const before = (await (
          await app.request("/api/notifications?status=unread", { headers: { cookie } })
        ).json()) as { unreadCount: number };
        expect(before.unreadCount).toBe(1);

        const readRes = await app.request("/api/notifications/read-all", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ channelId: channel.id }),
        });
        expect(readRes.status).toBe(200);

        const after = (await (
          await app.request("/api/notifications?status=unread", { headers: { cookie } })
        ).json()) as { unreadCount: number };
        expect(after.unreadCount).toBe(0);

        const readSignal = published.find((m) => m.type === "notifications.read");
        expect(readSignal).toBeDefined();
        expect((readSignal?.data as Record<string, unknown>)?.channelId).toBe(channel.id);
      } finally {
        unsubscribe();
      }
    } finally {
      db.close();
    }
  });
});
