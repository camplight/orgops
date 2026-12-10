import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app";

const HOUR = 60 * 60 * 1000;
let root: string;
const apps: Array<ReturnType<typeof createApp>> = [];

function start(options: { sessionIdleTimeoutMs?: number; sessionMaxAgeMs?: number } = {}) {
  const system = createApp({
    dbPath: join(root, "db.sqlite"),
    dataDir: root,
    projectRoot: root,
    adminUser: "owner",
    adminPass: "password123",
    ...options,
  });
  apps.push(system);
  return system;
}

async function login(system: ReturnType<typeof createApp>, password = "password123") {
  const response = await system.app.request("/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "owner", password }),
  });
  expect(response.status).toBe(200);
  const header = response.headers.get("set-cookie")!;
  return { cookie: header.split(";")[0], header };
}

async function me(system: ReturnType<typeof createApp>, cookie: string) {
  const response = await system.app.request("/api/auth/me", { headers: { cookie } });
  return response.status;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sessions-"));
});

afterEach(() => {
  vi.useRealTimers();
  for (const system of apps.splice(0)) system.db.close();
  rmSync(root, { recursive: true, force: true });
});

describe("human sessions", () => {
  it("survives an API restart against the same database and stores only a hash", async () => {
    const first = start();
    const { cookie, header } = await login(first);
    expect(header).toContain(`Max-Age=${30 * 24 * 60 * 60}`);
    const token = cookie.slice("orgops_session=".length);
    const rows = first.db.prepare("SELECT token_hash FROM human_sessions").all() as Array<{ token_hash: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).not.toBe(token);
    first.db.close();
    apps.splice(0);

    const restarted = start();
    expect(await me(restarted, cookie)).toBe(200);
  });

  it("stays signed in while active, ends after the idle timeout and at the absolute limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T09:00:00Z"));
    const system = start({ sessionIdleTimeoutMs: 8 * HOUR, sessionMaxAgeMs: 48 * HOUR });
    const { cookie } = await login(system);

    // Used every 6 hours: past the old fixed 8-hour limit, still signed in.
    for (let i = 0; i < 7; i++) {
      vi.advanceTimersByTime(6 * HOUR);
      expect(await me(system, cookie)).toBe(200);
    }
    // 42 hours in; the next use falls after the 48-hour absolute limit.
    vi.advanceTimersByTime(6 * HOUR + 1000);
    expect(await me(system, cookie)).toBe(401);

    const idle = await login(system);
    vi.advanceTimersByTime(8 * HOUR + 1000);
    expect(await me(system, idle.cookie)).toBe(401);
    expect(system.db.prepare("SELECT COUNT(*) n FROM human_sessions").get()).toEqual({ n: 0 });
  });

  it("revokes on logout, and a password change rotates the cookie and ends other sessions", async () => {
    const system = start();
    const a = await login(system);
    const b = await login(system);
    const c = await login(system);

    const logout = await system.app.request("/api/auth/logout", { method: "POST", headers: { cookie: c.cookie } });
    expect(logout.status).toBe(200);
    expect(await me(system, c.cookie)).toBe(401);

    const changed = await system.app.request("/api/auth/profile", {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: a.cookie },
      body: JSON.stringify({ currentPassword: "password123", newPassword: "password456" }),
    });
    expect(changed.status).toBe(200);
    const rotated = changed.headers.get("set-cookie")!.split(";")[0];
    expect(rotated).not.toBe(a.cookie);
    expect(await me(system, rotated)).toBe(200);
    expect(await me(system, a.cookie)).toBe(401);
    expect(await me(system, b.cookie)).toBe(401);
  });

  it("revokes a human's sessions when an owner changes their role", async () => {
    const system = start();
    const owner = await login(system);
    const humanId = (system.db.prepare("SELECT id FROM humans WHERE username='owner'").get() as { id: string }).id;
    const other = await login(system);
    const response = await system.app.request(`/api/humans/${humanId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", cookie: owner.cookie },
      body: JSON.stringify({ humanRole: "OWNER" }),
    });
    expect(response.status).toBe(200);
    expect(await me(system, other.cookie)).toBe(401);
  });
});
