import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app";

const tempDirs: string[] = [];
const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

async function setupApi() {
  const dir = mkdtempSync(join(tmpdir(), "orgops-turns-mkt-"));
  tempDirs.push(dir);
  const instance = createApp({
    dbPath: join(dir, "orgops.db"),
    dataDir: dir,
    runnerToken: "runner-tok",
  });
  cleanups.push(() => {
    instance.recurringScheduler?.stop();
    instance.eventRetention?.stop();
    instance.db.close();
  });

  const loginRes = await instance.app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app: instance.app, cookie };
}

describe("Channel kill switch (M8) and Marketplace (B3)", () => {
  it("lists active turns and cancels all running agents in a channel via POST /api/channels/:id/stop", async () => {
    const { app, cookie } = await setupApi();

    const chRes = await app.request("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "ops-killswitch", visibility: "PUBLIC" }),
    });
    const channel = (await chRes.json()) as { id: string };

    for (const name of ["alpha-agent", "beta-agent"]) {
      const aRes = await app.request("/api/agents", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          name,
          modelId: "openai:gpt-5.2",
          workspacePath: `/tmp/orgops-${name}`,
          visibility: "PUBLIC",
        }),
      });
      expect(aRes.status).toBe(201);
      const subRes = await app.request(`/api/channels/${channel.id}/subscribe`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ subscriberType: "AGENT", subscriberId: name }),
      });
      expect(subRes.status).toBe(200);
    }

    // Start turns for both agents; complete beta-agent so only alpha-agent is active
    await app.request("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orgops-runner-token": "runner-tok" },
      body: JSON.stringify({
        type: "agent.turn.started",
        source: "agent:alpha-agent",
        channelId: channel.id,
        payload: { triggerEventId: "ev-a1" },
      }),
    });
    await app.request("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orgops-runner-token": "runner-tok" },
      body: JSON.stringify({
        type: "agent.turn.started",
        source: "agent:beta-agent",
        channelId: channel.id,
        payload: { triggerEventId: "ev-b1" },
      }),
    });
    await app.request("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-orgops-runner-token": "runner-tok" },
      body: JSON.stringify({
        type: "agent.turn.completed",
        source: "agent:beta-agent",
        channelId: channel.id,
        payload: { triggerEventId: "ev-b1" },
      }),
    });

    const activeRes = await app.request(`/api/channels/${channel.id}/active-turns`, {
      headers: { cookie },
    });
    expect(activeRes.status).toBe(200);
    const activeData = (await activeRes.json()) as { activeTurns: Array<{ agentName: string }> };
    expect(activeData.activeTurns.map((t) => t.agentName)).toEqual(["alpha-agent"]);

    // Trigger channel kill switch
    const stopRes = await app.request(`/api/channels/${channel.id}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(202);
    const stopData = (await stopRes.json()) as {
      cancelledCount: number;
      cancelled: Array<{ agentName: string; triggerEventId: string }>;
    };
    expect(stopData.cancelledCount).toBe(1);
    expect(stopData.cancelled[0]).toMatchObject({
      agentName: "alpha-agent",
      triggerEventId: "ev-a1",
    });
  });

  it("serves marketplace catalog and installs an agent template into a channel + attaches a skill", async () => {
    const { app, cookie } = await setupApi();

    const chRes = await app.request("/api/channels", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ name: "marketplace-demo", visibility: "PUBLIC" }),
    });
    const channel = (await chRes.json()) as { id: string };

    const listRes = await app.request("/api/marketplace", { headers: { cookie } });
    expect(listRes.status).toBe(200);
    const catalog = (await listRes.json()) as {
      items: Array<{ id: string; kind: string; name: string }>;
      categories: string[];
    };
    expect(catalog.items.some((i) => i.id === "agent:code-reviewer")).toBe(true);
    expect(catalog.items.some((i) => i.kind === "skill")).toBe(true);

    // Search filter
    const filteredRes = await app.request("/api/marketplace?q=reviewer&kind=agent", {
      headers: { cookie },
    });
    const filtered = (await filteredRes.json()) as { items: Array<{ id: string }> };
    expect(filtered.items.map((i) => i.id)).toEqual(["agent:code-reviewer"]);

    // Install agent template directly into the channel
    const installRes = await app.request("/api/marketplace/install", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        itemId: "agent:code-reviewer",
        agentName: "pr-reviewer",
        channelId: channel.id,
      }),
    });
    expect(installRes.status).toBe(201);
    const installed = (await installRes.json()) as {
      ok: boolean;
      agent: { name: string; toolPolicy: { profile?: string } };
      subscribedChannelId: string;
    };
    expect(installed.ok).toBe(true);
    expect(installed.agent.name).toBe("pr-reviewer");
    expect(installed.agent.toolPolicy.profile).toBe("read-only");
    expect(installed.subscribedChannelId).toBe(channel.id);

    // Attach a skill from marketplace to the newly installed agent
    const anySkill = catalog.items.find((i) => i.kind === "skill");
    if (anySkill) {
      const skillInstall = await app.request("/api/marketplace/install", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({
          itemId: anySkill.id,
          agentName: "pr-reviewer",
        }),
      });
      expect(skillInstall.status).toBe(200);
      const skillData = (await skillInstall.json()) as { enabledSkills: string[] };
      expect(skillData.enabledSkills).toContain(anySkill.name);
    }
  });
});
