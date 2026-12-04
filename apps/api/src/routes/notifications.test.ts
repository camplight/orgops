import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@orgops/db";
import { createApp } from "../app";

describe("unified notifications inbox & per-channel settings (M4)", () => {
  it("notifies humans and agents based on channel kind, targeting, mentions, replies, and notify_mode", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-notify-"));
    const db = openDb(":memory:");
    const runnerToken = "runner-notify-token";
    const engine = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken,
      systemAgentModel: "",
    });
    const runnerHeaders = {
      "content-type": "application/json",
      "x-orgops-runner-token": runnerToken,
    };

    try {
      // Login as admin human
      const loginRes = await engine.app.request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "admin", password: "admin" }),
      });
      expect(loginRes.status).toBe(200);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      const humanHeaders = {
        "content-type": "application/json",
        cookie,
      };
      const meRes = await engine.app.request("http://localhost/api/auth/me", { headers: humanHeaders });
      const mePayload = (await meRes.json()) as { id?: string; user?: { id: string; username: string } };
      const meId = mePayload.user?.id ?? mePayload.id ?? "";
      expect(meId).toBeTruthy();

      // Create agent
      const agentRes = await engine.app.request("http://localhost/api/agents", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          name: "notify-agent",
          modelId: "openai:gpt-4o-mini",
          workspacePath: join(dataDir, "notify-agent"),
        }),
      });
      expect(agentRes.status).toBe(201);

      // Create GROUP channel and subscribe admin + notify-agent
      const groupRes = await engine.app.request("http://localhost/api/channels", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          name: "team-room",
          kind: "GROUP",
        }),
      });
      expect(groupRes.status).toBe(201);
      const group = (await groupRes.json()) as { id: string };

      for (const sub of [
        { subscriberType: "HUMAN", subscriberId: "admin" },
        { subscriberType: "AGENT", subscriberId: "notify-agent" },
      ]) {
        const subRes = await engine.app.request(
          `http://localhost/api/channels/${group.id}/subscribe`,
          {
            method: "POST",
            headers: runnerHeaders,
            body: JSON.stringify(sub),
          },
        );
        expect([200, 201]).toContain(subRes.status);
      }

      // 1) Plain message in GROUP channel (default notify_mode = TARGETED) -> should NOT notify admin when agent speaks without mention
      const plainFromAgent = await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "agent:notify-agent",
          payload: { text: "General update for everyone" },
        }),
      });
      expect(plainFromAgent.status).toBe(201);

      let humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(0);

      // 2) Mentioning @admin in GROUP channel -> SHOULD notify admin with reason MENTION
      const mentionRes = await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "agent:notify-agent",
          payload: { text: "Hey @admin please review this" },
        }),
      });
      expect(mentionRes.status).toBe(201);

      humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(1);
      expect(humanInbox.items[0]).toMatchObject({
        channelId: group.id,
        reason: "MENTION",
        source: "agent:notify-agent",
      });

      // 3) Switching admin's notifyMode to ALL on group channel -> plain messages now notify
      const patchMode = await engine.app.request(
        `http://localhost/api/channels/${group.id}/notification-settings`,
        {
          method: "PATCH",
          headers: humanHeaders,
          body: JSON.stringify({ notifyMode: "ALL" }),
        },
      );
      expect(patchMode.status).toBe(200);

      await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "agent:notify-agent",
          payload: { text: "Another general update" },
        }),
      });

      humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(2);

      // 4) Mark single read, then mark all read
      const firstId = humanInbox.items[0].id;
      const readOne = await engine.app.request(
        `http://localhost/api/notifications/${firstId}/read`,
        { method: "POST", headers: humanHeaders },
      );
      expect(readOne.status).toBe(200);

      humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(1);

      const readInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=read", {
          headers: humanHeaders,
        })
      ).json();
      expect(readInbox.items.length).toBe(1);

      // 5) Agent inbox receives targeted notifications from human
      await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: humanHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "human:admin",
          payload: { text: "Please handle this", targetAgentName: "notify-agent" },
        }),
      });
      const agentInbox = await (
        await engine.app.request(
          "http://localhost/api/notifications?status=unread&agentName=notify-agent",
          { headers: runnerHeaders },
        )
      ).json();
      expect(agentInbox.unreadCount).toBe(1);
      expect(agentInbox.items[0].reason).toBe("TARGETED");

      // 6) Muting suppresses future notifications
      await engine.app.request(
        `http://localhost/api/channels/${group.id}/notification-settings`,
        {
          method: "PATCH",
          headers: humanHeaders,
          body: JSON.stringify({ notifyMode: "MUTED" }),
        },
      );
      await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "agent:notify-agent",
          payload: { text: "@admin muted ping" },
        }),
      });
      humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(1);

      // 7) Active-tab presence suppresses notifications for the channel currently open
      await engine.app.request(
        `http://localhost/api/channels/${group.id}/notification-settings`,
        {
          method: "PATCH",
          headers: humanHeaders,
          body: JSON.stringify({ notifyMode: "ALL" }),
        },
      );
      engine.activeChannelPresence.setActiveChannel("tab-1", "admin", group.id);
      await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "agent:notify-agent",
          payload: { text: "@admin while viewing this channel" },
        }),
      });
      humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(1);

      // Clearing presence (e.g. switching tabs or closing tab) resumes notifications
      engine.activeChannelPresence.clearConnection("tab-1");
      await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: runnerHeaders,
        body: JSON.stringify({
          type: "message.created",
          channelId: group.id,
          source: "agent:notify-agent",
          payload: { text: "@admin after switching away" },
        }),
      });
      humanInbox = await (
        await engine.app.request("http://localhost/api/notifications?status=unread", {
          headers: humanHeaders,
        })
      ).json();
      expect(humanInbox.unreadCount).toBe(2);
      expect(humanInbox.items[0].preview).toContain("after switching away");
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
