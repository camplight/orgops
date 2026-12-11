import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@orgops/db";
import { createApp } from "./app";

type AgentBody = { name: string; streamReplies?: boolean };

const dirs: string[] = [];
let priorFederationOrigins: string | undefined;

beforeEach(() => {
  priorFederationOrigins = process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS;
  process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS = "http://127.0.0.1:8787";
});

afterEach(() => {
  if (priorFederationOrigins === undefined) delete process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS;
  else process.env.ORGOPS_FEDERATION_TRUSTED_ORIGINS = priorFederationOrigins;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "orgops-stream-replies-"));
  dirs.push(dataDir);
  const { app } = createApp({
    db: openDb(":memory:"),
    dataDir,
    adminUser: "admin",
    adminPass: "admin",
    runnerToken: "global-token",
  });
  const login = await app.request("http://localhost/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "admin", password: "admin" }),
  });
  const cookie = login.headers.get("set-cookie") ?? "";
  const send = (path: string, init: { method?: string; body?: unknown; runner?: boolean } = {}) =>
    app.request(`http://localhost${path}`, {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        ...(init.runner ? { "x-orgops-runner-token": "global-token" } : { cookie }),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  const createAgent = async (name: string, extra: Record<string, unknown> = {}, runner = false) => {
    const res = await send("/api/agents", {
      method: "POST",
      runner,
      body: {
        name,
        modelId: "openai:gpt-4o-mini",
        workspacePath: `.orgops-data/workspaces/${name}`,
        ...extra,
      },
    });
    expect(res.status).toBe(201);
  };
  const getAgent = async (name: string) => {
    const res = await send(`/api/agents/${name}`);
    expect(res.status).toBe(200);
    return (await res.json()) as AgentBody;
  };
  return { app, send, createAgent, getAgent };
}

describe("agent streamReplies setting", () => {
  it("defaults to off and is listed with every agent", async () => {
    const ctx = await setup();
    await ctx.createAgent("quiet-agent");
    expect((await ctx.getAgent("quiet-agent")).streamReplies).toBe(false);
    const list = (await (await ctx.send("/api/agents")).json()) as AgentBody[];
    expect(list.find((agent) => agent.name === "quiet-agent")?.streamReplies).toBe(false);
  });

  it("can be set on create and changed with PATCH", async () => {
    const ctx = await setup();
    await ctx.createAgent("live-agent", { streamReplies: true });
    expect((await ctx.getAgent("live-agent")).streamReplies).toBe(true);

    const off = await ctx.send("/api/agents/live-agent", { method: "PATCH", body: { streamReplies: false } });
    expect(off.status).toBe(200);
    expect((await ctx.getAgent("live-agent")).streamReplies).toBe(false);

    const on = await ctx.send("/api/agents/live-agent", { method: "PATCH", body: { streamReplies: true } });
    expect(on.status).toBe(200);
    // An unrelated update keeps the setting.
    await ctx.send("/api/agents/live-agent", { method: "PATCH", body: { description: "still live" } });
    expect((await ctx.getAgent("live-agent")).streamReplies).toBe(true);
  });

  it("is an ordinary setting that a runner may change, unlike authority fields", async () => {
    const ctx = await setup();
    await ctx.createAgent("runner-agent", { streamReplies: true }, true);
    expect((await ctx.getAgent("runner-agent")).streamReplies).toBe(true);
    const res = await ctx.send("/api/agents/runner-agent", {
      method: "PATCH",
      runner: true,
      body: { streamReplies: false },
    });
    expect(res.status).toBe(200);
    expect((await ctx.getAgent("runner-agent")).streamReplies).toBe(false);
  });

  it("is carried by agent copy and the transfer bundle", async () => {
    const ctx = await setup();
    await ctx.createAgent("source-agent", { streamReplies: true });
    const copy = await ctx.send("/api/agents/source-agent/copy", {
      method: "POST",
      body: { name: "copied-agent" },
    });
    expect(copy.status).toBe(201);
    expect((await ctx.getAgent("copied-agent")).streamReplies).toBe(true);

    const bundleRes = await ctx.send("/api/agents/source-agent/transfer");
    expect(bundleRes.status).toBe(200);
    const bundle = (await bundleRes.json()) as { agent: Record<string, unknown> };
    expect(bundle.agent.streamReplies).toBe(true);

    const peer = await setup();
    const instance = await peer.send("/api/federation/instances", {
      method: "POST",
      body: {
        name: "home",
        baseUrl: "http://127.0.0.1:8787",
        metadata: { allowedAgentImports: ["imported-agent"] },
      },
    });
    const { inboundToken } = (await instance.json()) as { inboundToken: string };
    const imported = await peer.app.request("http://localhost/api/federation/agents/transfer", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${inboundToken}` },
      body: JSON.stringify({
        ...bundle,
        secrets: [],
        agent: { ...bundle.agent, name: "imported-agent", assignedRunnerId: null },
      }),
    });
    expect(imported.status).toBe(201);
    expect((await peer.getAgent("imported-agent")).streamReplies).toBe(true);
  });
});
