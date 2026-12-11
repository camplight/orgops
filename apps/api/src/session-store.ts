import { createHash, randomUUID } from "node:crypto";
import type { OrgOpsDb } from "@orgops/db";

export type HumanRole = "OWNER" | "ADMIN" | "MEMBER";

export type HumanSession = {
  id?: string;
  username: string;
  mustChangePassword: boolean;
  humanRole?: HumanRole;
  /** Absolute end of the session; it also ends earlier after the idle timeout. */
  expiresAt?: number;
  google?: boolean;
};

export type NewHumanSession = {
  id: string;
  username: string;
  mustChangePassword: boolean;
  humanRole?: HumanRole;
  google?: boolean;
};

export type SessionStore = {
  /** Resolves a cookie value to its session, extending it while it is in use. */
  get(token: string): HumanSession | null;
  /** Issues a new session. `expiresAt` keeps an earlier absolute limit (rotation). */
  create(session: NewHumanSession, options?: { expiresAt?: number }): { token: string; maxAgeSeconds: number; expiresAt: number };
  update(token: string, patch: { username?: string; mustChangePassword?: boolean }): void;
  delete(token: string): void;
  revokeHuman(humanId: string): void;
  revokeGoogle(): void;
  prune(): void;
};

type Row = {
  token_hash: string;
  human_id: string;
  username: string;
  human_role: string;
  must_change_password: number;
  google: number;
  created_at: number;
  last_seen_at: number;
  expires_at: number;
};

const HOUR_MS = 60 * 60 * 1000;
export const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 7 * 24 * HOUR_MS;
export const DEFAULT_SESSION_MAX_AGE_MS = 30 * 24 * HOUR_MS;
/** Activity is recorded at most this often per session, so reads stay read-only. */
const TOUCH_INTERVAL_MS = 60 * 1000;

function hoursFromEnv(name: string, fallbackMs: number) {
  const raw = process.env[name]?.trim();
  if (!raw) return fallbackMs;
  const hours = Number(raw);
  return Number.isFinite(hours) && hours > 0 ? hours * HOUR_MS : fallbackMs;
}

export function sessionLifetimeFromEnv() {
  const maxAgeMs = hoursFromEnv("ORGOPS_SESSION_MAX_AGE_HOURS", DEFAULT_SESSION_MAX_AGE_MS);
  const idleTimeoutMs = Math.min(
    hoursFromEnv("ORGOPS_SESSION_IDLE_TIMEOUT_HOURS", DEFAULT_SESSION_IDLE_TIMEOUT_MS),
    maxAgeMs,
  );
  return { idleTimeoutMs, maxAgeMs };
}

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

function normalizeRole(role: string | null | undefined): HumanRole {
  return role === "OWNER" || role === "ADMIN" ? role : "MEMBER";
}

/**
 * Human sign-in sessions kept in the engine database, so they survive API
 * restarts. Only a SHA-256 of the cookie value is stored. A session ends after
 * `idleTimeoutMs` without use or `maxAgeMs` after sign-in, whichever is first.
 */
export function createSessionStore({
  db,
  idleTimeoutMs = DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  maxAgeMs = DEFAULT_SESSION_MAX_AGE_MS,
  now = () => Date.now(),
}: {
  db: OrgOpsDb;
  idleTimeoutMs?: number;
  maxAgeMs?: number;
  now?: () => number;
}): SessionStore {
  const idle = Math.min(idleTimeoutMs, maxAgeMs);
  const select = db.prepare("SELECT * FROM human_sessions WHERE token_hash=?");
  const insert = db.prepare(
    "INSERT INTO human_sessions (token_hash,human_id,username,human_role,must_change_password,google,created_at,last_seen_at,expires_at) VALUES (?,?,?,?,?,?,?,?,?)",
  );
  const touch = db.prepare("UPDATE human_sessions SET last_seen_at=? WHERE token_hash=?");
  const remove = db.prepare("DELETE FROM human_sessions WHERE token_hash=?");
  const removeHuman = db.prepare("DELETE FROM human_sessions WHERE human_id=?");
  const removeGoogle = db.prepare("DELETE FROM human_sessions WHERE google=1");
  const removeExpired = db.prepare("DELETE FROM human_sessions WHERE expires_at<=? OR last_seen_at<=?");

  function prune() {
    const time = now();
    removeExpired.run(time, time - idle);
  }

  function toSession(row: Row): HumanSession {
    return {
      id: row.human_id,
      username: row.username,
      mustChangePassword: Boolean(row.must_change_password),
      humanRole: normalizeRole(row.human_role),
      expiresAt: row.expires_at,
      ...(row.google ? { google: true } : {}),
    };
  }

  prune();

  return {
    get(token) {
      if (!token) return null;
      const key = hashToken(token);
      const row = select.get(key) as Row | undefined;
      if (!row) return null;
      const time = now();
      if (row.expires_at <= time || row.last_seen_at + idle <= time) {
        remove.run(key);
        return null;
      }
      if (time - row.last_seen_at >= TOUCH_INTERVAL_MS) touch.run(time, key);
      return toSession(row);
    },
    create(session, options = {}) {
      if (!session.id) throw new Error("A session needs a human id");
      prune();
      const time = now();
      const token = randomUUID();
      const expiresAt = Math.min(options.expiresAt ?? Infinity, time + maxAgeMs);
      insert.run(
        hashToken(token),
        session.id,
        session.username,
        normalizeRole(session.humanRole),
        session.mustChangePassword ? 1 : 0,
        session.google ? 1 : 0,
        time,
        time,
        expiresAt,
      );
      return { token, expiresAt, maxAgeSeconds: Math.max(0, Math.floor((expiresAt - time) / 1000)) };
    },
    update(token, patch) {
      const sets: string[] = [];
      const values: unknown[] = [];
      if (patch.username !== undefined) {
        sets.push("username=?");
        values.push(patch.username);
      }
      if (patch.mustChangePassword !== undefined) {
        sets.push("must_change_password=?");
        values.push(patch.mustChangePassword ? 1 : 0);
      }
      if (!sets.length) return;
      db.prepare(`UPDATE human_sessions SET ${sets.join(",")} WHERE token_hash=?`).run(...values, hashToken(token));
    },
    delete(token) {
      if (token) remove.run(hashToken(token));
    },
    revokeHuman(humanId) {
      removeHuman.run(humanId);
    },
    revokeGoogle() {
      removeGoogle.run();
    },
    prune,
  };
}
