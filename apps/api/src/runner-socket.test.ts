import { describe, expect, it } from "vitest";
import { serve } from "@hono/node-server";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { createDrizzleDb, migrate, openDb, schema } from "@orgops/db";
import { createApp } from "./app";
import { createReplyDraftAuthorizer } from "./runner-socket";
import { generateRunnerScopedToken } from "./agent-invite-auth";
import { securityFixture } from "./security-fixture";

function nextJsonMessage(socket: WebSocket) {
  return new Promise<any>((resolve) => {
    socket.once("message", (data) => resolve(JSON.parse(String(data))));
  });
}

async function nextMessageOfType(socket: WebSocket, type: string) {
  for (;;) {
    const message = await nextJsonMessage(socket);
    if (message?.type === type) return message;
  }
}

describe("runner socket", () => {
  it("pushes compact event wakeups to the assigned runner", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-runner-socket-"));
    const db = openDb(":memory:");
    const orm = createDrizzleDb(db);
    const runnerToken = "runner-socket-token";
    const engine = createApp({
      db,
      dataDir,
      adminUser: "admin",
      adminPass: "admin",
      runnerToken,
      systemAgentModel: "",
    });
    const now = Date.now();
    orm.insert(schema.runnerNodes)
      .values({
        id: "runner-1",
        display_name: "runner-1",
        hostname: null,
        platform: null,
        arch: null,
        version: null,
        metadata_json: "{}",
        created_at: now,
        updated_at: now,
        last_seen_at: now,
      })
      .run();
    orm.insert(schema.agents)
      .values({
        id: "agent-1",
        name: "agent-1",
        model_id: "openai:gpt-4o-mini",
        workspace_path: ".orgops-data/workspaces/agent-1",
        assigned_runner_id: "runner-1",
        created_at: now,
        updated_at: now,
      })
      .run();
    orm.insert(schema.channels)
      .values({ id: "channel-1", name: "general", created_at: now })
      .run();
    orm.insert(schema.channelSubscriptions)
      .values({
        channel_id: "channel-1",
        subscriber_type: "AGENT",
        subscriber_id: "agent-1",
      })
      .run();

    const server = serve({ fetch: engine.app.fetch, port: 0 });
    engine.injectWebSocket(server);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const socket = new WebSocket(`ws://127.0.0.1:${port}/api/runners/runner-1/ws`, {
      headers: { "x-orgops-runner-token": runnerToken },
    });
    await once(socket, "open");
    socket.send(JSON.stringify({ type: "ping" }));

    try {
      await expect(nextMessageOfType(socket, "pong")).resolves.toMatchObject({
        type: "pong",
      });

      const created = await engine.app.request("http://localhost/api/events", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-orgops-runner-token": runnerToken,
        },
        body: JSON.stringify({
          type: "message.created",
          source: "human:alice",
          channelId: "channel-1",
          payload: { text: "wake up" },
        }),
      });
      expect(created.status).toBe(201);

      await expect(nextMessageOfType(socket, "event.available")).resolves.toMatchObject({
        type: "event.available",
        runnerId: "runner-1",
        events: [
          {
            agentName: "agent-1",
            channelId: "channel-1",
            eventType: "message.created",
          },
        ],
      });
    } finally {
      socket.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("relays authorized reply drafts to channel viewers without storing them", async () => {
    const f = await securityFixture();
    const orm = createDrizzleDb(f.engine.db);
    const now = Date.now();
    for (const runnerId of ["runner-1", "runner-2"]) {
      orm.insert(schema.runnerNodes)
        .values({
          id: runnerId,
          display_name: runnerId,
          hostname: null,
          platform: null,
          arch: null,
          version: null,
          metadata_json: "{}",
          created_at: now,
          updated_at: now,
          last_seen_at: now,
        })
        .run();
    }
    for (const [name, runnerId] of [["agent-1", "runner-1"], ["agent-2", "runner-2"]]) {
      orm.insert(schema.agents)
        .values({
          id: name,
          name,
          model_id: "openai:gpt-4o-mini",
          workspace_path: `.orgops-data/workspaces/${name}`,
          assigned_runner_id: runnerId,
          created_at: now,
          updated_at: now,
        })
        .run();
    }
    for (const id of ["channel-1", "channel-2"]) {
      orm.insert(schema.channels).values({ id, name: id, created_at: now }).run();
    }
    for (const [channelId, agentName] of [["channel-1", "agent-1"], ["channel-1", "agent-2"]]) {
      orm.insert(schema.channelSubscriptions)
        .values({ channel_id: channelId, subscriber_type: "AGENT", subscriber_id: agentName })
        .run();
    }
    const eventCount = () =>
      (f.engine.db.prepare("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count;

    const server = serve({ fetch: f.engine.app.fetch, port: 0 });
    f.engine.injectWebSocket(server);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const runner = new WebSocket(`ws://127.0.0.1:${port}/api/runners/runner-1/ws`, {
      headers: { "x-orgops-runner-token": "test-global-runner" },
    });
    const viewer = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { cookie: f.owner.cookie },
    });
    const received: any[] = [];
    viewer.on("message", (data) => received.push(JSON.parse(String(data))));
    await Promise.all([once(runner, "open"), once(viewer, "open")]);
    const draft = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        type: "reply.draft",
        draftId: "draft-1",
        agentName: "agent-1",
        channelId: "channel-1",
        triggerEventId: "trigger-1",
        attempt: 1,
        seq: 1,
        text: "Hello wor",
        state: "streaming",
        ...overrides,
      });

    try {
      for (const topic of ["channel:channel-1", "channel:channel-2"]) {
        viewer.send(JSON.stringify({ type: "subscribe", topic }));
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
      const before = eventCount();

      runner.send(draft());
      // Agent assigned to another runner.
      runner.send(draft({ draftId: "draft-2", agentName: "agent-2" }));
      // Agent not participating in the channel.
      runner.send(draft({ draftId: "draft-3", channelId: "channel-2" }));
      // Malformed.
      runner.send(draft({ draftId: "draft-4", seq: -1 }));
      runner.send(draft({ seq: 2, text: "", state: "discarded" }));
      await new Promise((resolve) => setTimeout(resolve, 60));

      const drafts = received.filter((message) => message.type === "reply_draft");
      expect(drafts).toEqual([
        {
          type: "reply_draft",
          topic: "channel:channel-1",
          data: {
            draftId: "draft-1",
            agentName: "agent-1",
            channelId: "channel-1",
            triggerEventId: "trigger-1",
            attempt: 1,
            seq: 1,
            text: "Hello wor",
            state: "streaming",
          },
        },
        expect.objectContaining({ data: expect.objectContaining({ seq: 2, state: "discarded", text: "" }) }),
      ]);
      expect(eventCount()).toBe(before);
    } finally {
      runner.close();
      viewer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      f.close();
    }
  });
});

describe("runner socket token revocation", () => {
  it("stops relaying drafts once the socket's runner token is revoked", async () => {
    const f = await securityFixture();
    const orm = createDrizzleDb(f.engine.db);
    const now = Date.now();
    orm.insert(schema.runnerNodes)
      .values({
        id: "runner-1",
        display_name: "runner-1",
        hostname: null,
        platform: null,
        arch: null,
        version: null,
        metadata_json: "{}",
        created_at: now,
        updated_at: now,
        last_seen_at: now,
      })
      .run();
    orm.insert(schema.agents)
      .values({
        id: "agent-1",
        name: "agent-1",
        model_id: "openai:gpt-4o-mini",
        workspace_path: ".orgops-data/workspaces/agent-1",
        assigned_runner_id: "runner-1",
        created_at: now,
        updated_at: now,
      })
      .run();
    orm.insert(schema.channels).values({ id: "channel-1", name: "channel-1", created_at: now }).run();
    orm.insert(schema.channelSubscriptions)
      .values({ channel_id: "channel-1", subscriber_type: "AGENT", subscriber_id: "agent-1" })
      .run();
    const token = generateRunnerScopedToken();
    orm.insert(schema.runnerTokens)
      .values({
        id: "token-1",
        name: "token-1",
        token_hash: token.hash,
        token_prefix: token.prefix,
        allowed_agent_name: null,
        allowed_runner_id: null,
        allowed_channel_ids_json: "[]",
        allow_channel_expansion: 0,
        runner_scope_mode: "GLOBAL",
        invite_id: null,
        created_by_human_id: null,
        created_at: now,
        expires_at: null,
        last_used_at: null,
        revoked_at: null,
      })
      .run();

    const server = serve({ fetch: f.engine.app.fetch, port: 0 });
    f.engine.injectWebSocket(server);
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    const runner = new WebSocket(`ws://127.0.0.1:${port}/api/runners/runner-1/ws`, {
      headers: { "x-orgops-runner-token": token.token },
    });
    const viewer = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { cookie: f.owner.cookie } });
    const received: any[] = [];
    viewer.on("message", (data) => received.push(JSON.parse(String(data))));
    let closedWith: number | undefined;
    runner.on("close", (code) => (closedWith = code));
    await Promise.all([once(runner, "open"), once(viewer, "open")]);
    const draft = (seq: number) =>
      JSON.stringify({
        type: "reply.draft",
        draftId: "draft-1",
        agentName: "agent-1",
        channelId: "channel-1",
        triggerEventId: "trigger-1",
        attempt: 1,
        seq,
        text: `Text ${seq}`,
        state: "streaming",
      });
    const relayed = () =>
      received.filter((message) => message.type === "reply_draft").map((message) => message.data.seq);

    try {
      viewer.send(JSON.stringify({ type: "subscribe", topic: "channel:channel-1" }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      runner.send(draft(1));
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(relayed()).toEqual([1]);

      orm.update(schema.runnerTokens).set({ revoked_at: Date.now() }).run();
      // The token is checked again at most once per second of drafts.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      if (runner.readyState === WebSocket.OPEN) runner.send(draft(2));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(relayed()).toEqual([1]);
      expect(closedWith).toBe(1008);
    } finally {
      runner.close();
      viewer.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      f.close();
    }
  });
});

describe("reply draft authorization", () => {
  function setupAuthorizer(canPostToChannel = () => true) {
    const db = openDb(":memory:");
    migrate(db);
    const orm = createDrizzleDb(db);
    const now = Date.now();
    orm.insert(schema.agents)
      .values({
        id: "agent-1",
        name: "agent-1",
        model_id: "openai:gpt-4o-mini",
        workspace_path: "ws",
        assigned_runner_id: "runner-1",
        created_at: now,
        updated_at: now,
      })
      .run();
    orm.insert(schema.channels).values({ id: "channel-1", name: "general", created_at: now }).run();
    orm.insert(schema.channelSubscriptions)
      .values({ channel_id: "channel-1", subscriber_type: "AGENT", subscriber_id: "agent-1" })
      .run();
    let clock = 0;
    const authorize = createReplyDraftAuthorizer({ orm, canPostToChannel, ttlMs: 100, now: () => clock });
    return { db, orm, authorize, advance: (ms: number) => (clock += ms) };
  }
  const input = { runnerId: "runner-1", agentName: "agent-1", channelId: "channel-1" };

  it("limits scoped runner tokens to their agent and runner", () => {
    const { db, authorize } = setupAuthorizer();
    const scoped = (scope: Record<string, string>) => ({
      username: "runner",
      runnerScope: { mode: "SCOPED", tokenId: JSON.stringify(scope), ...scope },
    });
    expect(authorize({ ...input, user: scoped({ allowedAgentName: "agent-1", allowedRunnerId: "runner-1" }) })).toBe(true);
    expect(authorize({ ...input, user: scoped({ allowedAgentName: "someone-else" }) })).toBe(false);
    expect(authorize({ ...input, user: scoped({ allowedRunnerId: "runner-9" }) })).toBe(false);
    expect(authorize({ ...input, user: { username: "admin" } })).toBe(false);
    expect(authorize({ ...input, user: null })).toBe(false);
    db.close();
  });

  it("accepts drafts of an agent no runner is assigned to, which any runner may run", () => {
    const { db, orm, authorize } = setupAuthorizer();
    orm.update(schema.agents).set({ assigned_runner_id: null }).run();
    expect(authorize({ ...input, user: { username: "runner", runnerScope: { mode: "GLOBAL" } } })).toBe(true);
    const scoped = { username: "runner", runnerScope: { mode: "SCOPED", tokenId: "t", allowedRunnerId: "runner-1" } };
    expect(authorize({ ...input, user: scoped })).toBe(true);
    const otherAgent = { username: "runner", runnerScope: { mode: "SCOPED", tokenId: "u", allowedAgentName: "someone-else" } };
    expect(authorize({ ...input, user: otherAgent })).toBe(false);
    db.close();
  });

  it("requires the channel to accept the runner's posts and caches decisions briefly", () => {
    let allowed = false;
    const { db, orm, authorize, advance } = setupAuthorizer(() => allowed);
    const user = { username: "runner", runnerScope: { mode: "GLOBAL" } };
    expect(authorize({ ...input, user })).toBe(false);
    allowed = true;
    expect(authorize({ ...input, user })).toBe(false);
    advance(101);
    expect(authorize({ ...input, user })).toBe(true);
    orm.update(schema.agents).set({ assigned_runner_id: "runner-2" }).run();
    advance(101);
    expect(authorize({ ...input, user })).toBe(false);
    db.close();
  });
});

