import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "./app";

const tempDirs: string[] = [];

function createTestContext() {
  const dir = mkdtempSync(join(tmpdir(), "orgops-feedback-api-"));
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

describe("sidebar folders, preferences, error escalation, and branding APIs", () => {
  it("supports nested folders, cycle prevention, folder pinning, channel assignment, and group ordering", async () => {
    const { app, db } = createTestContext();
    try {
      const cookie = await loginAsAdmin(app);
      const chanRes = await app.request("/api/channels", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "ops-room", kind: "GROUP" }),
      });
      expect(chanRes.status).toBe(201);
      const channel = (await chanRes.json()) as { id: string };

      // Create parent folder & child subfolder
      const rootRes = await app.request("/api/me/sidebar/folders", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "Projects", pinned: true }),
      });
      expect(rootRes.status).toBe(201);
      const rootBody = (await rootRes.json()) as { folder: { id: string; pinned: boolean } };
      expect(rootBody.folder.pinned).toBe(true);

      const childRes = await app.request("/api/me/sidebar/folders", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ name: "Client A", parentFolderId: rootBody.folder.id }),
      });
      expect(childRes.status).toBe(201);
      const childBody = (await childRes.json()) as { folder: { id: string; parentFolderId: string } };
      expect(childBody.folder.parentFolderId).toBe(rootBody.folder.id);

      // Cycle prevention: moving parent inside child must return 400
      const cycleRes = await app.request(`/api/me/sidebar/folders/${rootBody.folder.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ parentFolderId: childBody.folder.id }),
      });
      expect(cycleRes.status).toBe(400);

      // Assign channel to subfolder
      const assignRes = await app.request("/api/me/sidebar/folders/assign", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ channelId: channel.id, folderId: childBody.folder.id }),
      });
      expect(assignRes.status).toBe(200);

      // Persist group order & pinned channels
      const prefsRes = await app.request("/api/me/sidebar/preferences", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          groupOrder: ["recents", "pinned", "folders", "direct", "channels", "shared"],
          pinnedChannelIds: [channel.id],
          recentChannelIds: [channel.id],
        }),
      });
      expect(prefsRes.status).toBe(200);
      const sidebar = (await prefsRes.json()) as {
        groupOrder: string[];
        pinnedChannelIds: string[];
        channelFolderMap: Record<string, string>;
        folders: Array<{ id: string; name: string; parentFolderId: string | null; pinned: boolean }>;
      };
      expect(sidebar.groupOrder[0]).toBe("recents");
      expect(sidebar.pinnedChannelIds).toEqual([channel.id]);
      expect(sidebar.channelFolderMap[channel.id]).toBe(childBody.folder.id);

      // Deleting parent promotes child to root
      const delRes = await app.request(`/api/me/sidebar/folders/${rootBody.folder.id}`, {
        method: "DELETE",
        headers: { cookie },
      });
      expect(delRes.status).toBe(200);
      const afterDel = (await delRes.json()) as {
        sidebar: { folders: Array<{ id: string; parentFolderId: string | null }> };
      };
      expect(afterDel.sidebar.folders).toHaveLength(1);
      expect(afterDel.sidebar.folders[0]?.id).toBe(childBody.folder.id);
      expect(afterDel.sidebar.folders[0]?.parentFolderId).toBeNull();
    } finally {
      db.close();
    }
  });

  it("escalates agent.turn.failed to configured support agent with recursion and cooldown guards", async () => {
    const { app, db } = createTestContext();
    try {
      const cookie = await loginAsAdmin(app);
      for (const name of ["support", "worker"]) {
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

      const workChan = (await (
        await app.request("/api/channels", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ name: "work-chan", kind: "GROUP" }),
        })
      ).json()) as { id: string };

      const supportChan = (await (
        await app.request("/api/channels", {
          method: "POST",
          headers: { "content-type": "application/json", cookie },
          body: JSON.stringify({ name: "support-inbox", kind: "GROUP" }),
        })
      ).json()) as { id: string };

      const putRes = await app.request("/api/admin/error-escalation", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          enabled: true,
          targetAgentName: "support",
          targetChannelId: supportChan.id,
          cooldownMs: 60_000,
        }),
      });
      expect(putRes.status).toBe(200);

      // Worker fails -> should escalate ONCE
      for (let i = 0; i < 2; i += 1) {
        const failRes = await app.request("/api/events", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-orgops-runner-token": "test-runner-token",
          },
          body: JSON.stringify({
            type: "agent.turn.failed",
            channelId: workChan.id,
            source: "agent:worker",
            payload: {
              triggerEventId: `evt-trigger-${i}`,
              error: "Upstream 429 rate limit exceeded",
            },
          }),
        });
        expect(failRes.status).toBe(201);
      }

      // Support agent itself failing -> MUST NOT escalate (recursion guard)
      const selfFailRes = await app.request("/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": "test-runner-token",
        },
          body: JSON.stringify({
            type: "agent.turn.failed",
            channelId: workChan.id,
            source: "agent:support",
            payload: {
              triggerEventId: "evt-support-self",
              error: "Support failure should not recurse",
            },
          }),
      });
      expect(selfFailRes.status).toBe(201);

      const supportEventsBody = (await (
        await app.request(`/api/events?channelId=${supportChan.id}`, { headers: { cookie } })
      ).json()) as Array<{ type: string; payload: Record<string, unknown> }>;
      const incidents = supportEventsBody.filter((e) => e.type === "support.incident.created");
      expect(incidents).toHaveLength(1);
      expect(incidents[0]?.payload).toMatchObject({
        kind: "agent.turn.failed",
        sourceChannelId: workChan.id,
        failedAgentName: "worker",
        targetAgentName: "support",
      });
    } finally {
      db.close();
    }
  });

  it("serves public branding defaults, updates via admin API, and serves uploaded icon", async () => {
    const { app, db } = createTestContext();
    try {
      // Public read before login
      const defaultRes = await app.request("/api/branding");
      expect(defaultRes.status).toBe(200);
      const defaults = (await defaultRes.json()) as { appName: string; primaryColor: string };
      expect(defaults.appName).toBe("OrgOps");
      expect(defaults.primaryColor).toBe("#2563eb");

      const cookie = await loginAsAdmin(app);
      const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="8" fill="#10b981"/></svg>').toString("base64");
      const putRes = await app.request("/api/admin/branding", {
        method: "PUT",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          appName: "Acme Ops",
          subtitle: "Acme Agent Studio",
          primaryColor: "#10b981",
          accentColor: "#f59e0b",
          topbarBgColor: "#111827",
          topbarTextColor: "#f9fafb",
          iconDataUrl: `data:image/svg+xml;base64,${svgBase64}`,
        }),
      });
      expect(putRes.status).toBe(200);
      const updated = (await putRes.json()) as {
        appName: string;
        primaryColor: string;
        iconUrl: string;
        hasUploadedIcon: boolean;
      };
      expect(updated.appName).toBe("Acme Ops");
      expect(updated.primaryColor).toBe("#10b981");
      expect(updated.hasUploadedIcon).toBe(true);
      expect(updated.iconUrl).toMatch(/^\/api\/branding\/icon\?v=/);

      const iconRes = await app.request("/api/branding/icon");
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toBe("image/svg+xml");
      const iconText = await iconRes.text();
      expect(iconText).toContain("<svg");
    } finally {
      db.close();
    }
  });
});
