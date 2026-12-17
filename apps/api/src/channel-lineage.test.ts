import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "@orgops/db";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app";

describe("channel lineage", () => {
  let db: ReturnType<typeof openDb>;
  let app: ReturnType<typeof createApp>["app"];
  let dataDir: string;
  let admin: Record<string, string>;
  let viewer: Record<string, string>;
  const runner = { "x-orgops-runner-token": "test-token" };

  async function request(path: string, body?: unknown, headers = admin, status = 200) {
    const response = await app.request(`/api/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json() as any;
    expect(response.status, JSON.stringify(result)).toBe(status);
    return result;
  }

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "orgops-lineage-"));
    db = openDb(":memory:");
    ({ app } = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "test-token" }));
    db.exec(`INSERT INTO humans (id, username, password_hash, must_change_password, created_at, updated_at)
      SELECT 'reader', 'reader', password_hash, 0, 1, 1 FROM humans WHERE username = 'admin'`);
    async function login(username: string) {
      const res = await app.request("/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password: "admin" }),
      });
      expect(res.status).toBe(200);
      return { cookie: res.headers.get("set-cookie")! };
    }
    admin = await login("admin");
    viewer = await login("reader");
  });

  afterEach(() => {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function origin(channelId: string, text: string) {
    db.prepare(`INSERT INTO events (id,type,source,channel_id,payload_json,created_at)
      VALUES ('origin','message.created','human:admin',?,?,1)`).run(channelId, JSON.stringify({ text }));
  }

  it("copies subscriptions, not history, and appends a split handoff and summary only", async () => {
    const { id } = await request("channels", { name: "parent", visibility: "PRIVATE" }, admin, 201);
    db.prepare(`INSERT INTO channel_subscriptions (channel_id,subscriber_type,subscriber_id,notify_mode)
      VALUES (?, 'AGENT', 'worker', 'MUTED')`).run(id);
    origin(id, "original");
    const fork = await request(`channels/${id}/fork`, { name: "child", eventId: "origin" }, admin, 201);
    expect(fork).toMatchObject({ parentChannelId: id, forkEventId: "origin", forkKind: "fork", visibility: "PRIVATE" });
    expect(db.prepare("SELECT notify_mode FROM channel_subscriptions WHERE channel_id=? AND subscriber_type='AGENT'")
      .get(fork.id)).toEqual({ notify_mode: "MUTED" });
    const split = await request(`channels/${id}/fork`, { name: "next", kind: "split" }, admin, 201);
    const context = await request(`channels/${fork.id}/context`);
    expect(context).toMatchObject({
      channel: { id: fork.id }, parent: { id }, siblings: [{ id: split.id }], children: [],
      origin: { id: "origin", payload: { text: "original" } },
      participants: [{ subscriberType: "AGENT", subscriberId: "worker" }, { subscriberType: "HUMAN", subscriberId: "admin" }],
    });
    expect((await request(`channels/${id}/context`)).children).toHaveLength(2);
    await request(`channels/${id}/merge`, { sourceChannelId: fork.id, summary: " done " });
    const rows = db.prepare("SELECT type,channel_id,payload_json FROM events ORDER BY created_at").all() as any[];
    expect(rows.map((r) => r.type)).toEqual(["message.created", "channel.forked", "channel.split", "channel.merged"]);
    expect(rows.every((r) => r.channel_id === id)).toBe(true);
    expect(JSON.parse(rows[2].payload_json)).toMatchObject({ childChannelId: split.id, name: "next" });
    expect(JSON.parse(rows[3].payload_json)).toEqual({ sourceChannelId: fork.id, summary: "done" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM event_receipts WHERE agent_name='worker'").get()).toEqual({ n: 3 });
    db.prepare("DELETE FROM channels WHERE id=?").run(id);
    expect(await request(`channels/${fork.id}/context`)).toMatchObject({ parent: null, siblings: [], origin: null });
  });

  it("filters invisible relatives, blocks viewers and prevents widening private audiences", async () => {
    const { id } = await request("channels", { name: "hidden", visibility: "PRIVATE" }, admin, 201);
    const pub = await request("channels", { name: "public" }, admin, 201);
    origin(id, "secret");
    const child = await request(`channels/${id}/fork`, { name: "shown", eventId: "origin" }, admin, 201);
    await request(`channels/${id}/fork`, { name: "sibling" }, admin, 201);
    const share = { viewerType: "HUMAN", viewerId: "reader" };
    await request(`channels/${child.id}/share`, share);
    await request(`channels/${id}/context`, undefined, viewer, 404);
    const context = await request(`channels/${child.id}/context`, undefined, viewer);
    expect(context).toMatchObject({ parent: null, origin: null, siblings: [], channel: { parentChannelId: null, forkEventId: null } });
    const list = await request("channels", undefined, viewer);
    expect(JSON.stringify(list)).not.toContain(id);
    expect(JSON.stringify(list)).not.toContain("origin");
    await request(`channels/${child.id}/fork`, { name: "bad" }, viewer, 403);
    const merge = { sourceChannelId: id, summary: "secret" };
    await request(`channels/${pub.id}/merge`, merge, admin, 403);
    const bridge = await request("channels", {
      name: "external", visibility: "PRIVATE", kind: "INTEGRATION_BRIDGE",
    }, admin, 201);
    await request(`channels/${bridge.id}/merge`, merge, admin, 403);
    await request(`channels/${child.id}/merge`, merge, admin, 403);
    await request(`channels/${id}/share`, share);
    await request(`channels/${child.id}/merge`, merge, viewer, 403);
    expect((await request(`channels/${id}/context`, undefined, viewer)).children).toHaveLength(1);
  });

  it("creates a silent, idempotent Slack thread only for runners; ordinary forks stay internal", async () => {
    const bridge = { provider: "slack", channelId: "C456", connection: "bot", teamId: "T1" };
    const { id } = await request("channels", {
      name: "slack", kind: "INTEGRATION_BRIDGE", metadata: { integrationBridge: bridge, other: true },
    }, admin, 201);
    const body = { name: "thread", kind: "thread", threadTs: "1700000000.123456" };
    await request(`channels/${id}/fork`, body, admin, 403);
    const thread = await request(`channels/${id}/fork`, body, runner, 201);
    expect(thread).toMatchObject({ kind: "INTEGRATION_BRIDGE", forkKind: "thread", forkEventId: null });
    expect(thread.metadata).toEqual({ integrationBridge: { ...bridge, threadTs: body.threadTs } });
    expect((await request(`channels/${id}/fork`, { ...body, name: "retry" }, runner)).id).toBe(thread.id);
    expect(db.prepare("SELECT * FROM events WHERE channel_id=?").all(id)).toEqual([]);
    db.prepare(`INSERT INTO events (id,type,source,channel_id,payload_json,idempotency_key,created_at)
      VALUES ('root','channel.event.created','channel:slack:bot',?,'{"text":"topic"}',?,1)`)
      .run(id, `slack:bot:T1:C456:${body.threadTs}`);
    expect(await request(`channels/${id}/fork`, body, runner)).toMatchObject({ id: thread.id, forkEventId: "root" });
    expect((await request(`channels/${thread.id}/context`)).origin.payload.text).toBe("topic");
    const internal = await request(`channels/${id}/fork`, { name: "internal" }, admin, 201);
    expect(internal).toMatchObject({ kind: "GROUP", metadata: null });
    await request(`channels/${internal.id}/fork`, body, runner, 400);
    await request(`channels/${thread.id}/fork`, body, runner, 400);
  });

  it("validates origins and bodies, bounds context, and rolls back failed handoffs", async () => {
    const { id } = await request("channels", { name: "one" }, admin, 201);
    const other = await request("channels", { name: "two" }, admin, 201);
    origin(id, "a".repeat(50000));
    await request(`channels/${other.id}/fork`, { name: "wrong", eventId: "origin" }, admin, 404);
    for (const body of [{ name: "" }, { name: "x", kind: "other" }, { name: "x", threadTs: "1.2" }, { name: "x", kind: "thread" }]) {
      await request(`channels/${id}/fork`, body, admin, 400);
    }
    await request(`channels/${id}/merge`, { sourceChannelId: id, summary: "self" }, admin, 400);
    await request(`channels/${id}/merge`, { sourceChannelId: other.id, summary: " " }, admin, 400);
    await request(`channels/${id}/fork`, { name: "two" }, admin, 409);
    const child = await request(`channels/${id}/fork`, { name: "child", eventId: "origin" }, admin, 201);
    expect((await request(`channels/${child.id}/context`)).origin.payloadTruncated).toBe(true);
    db.exec("DELETE FROM events WHERE id='origin'");
    expect((await request(`channels/${child.id}/context`)).origin).toBeNull();
    db.exec(`CREATE TRIGGER fail_split BEFORE INSERT ON events WHEN NEW.type='channel.split'
      BEGIN SELECT RAISE(ABORT, 'failed handoff'); END`);
    const failed = await app.request(`/api/channels/${id}/fork`, {
      method: "POST", headers: { ...admin, "content-type": "application/json" },
      body: JSON.stringify({ name: "uncommitted", kind: "split" }),
    });
    expect(failed.ok).toBe(false);
    expect(db.prepare("SELECT id FROM channels WHERE name='uncommitted'").get()).toBeUndefined();
  });
});
