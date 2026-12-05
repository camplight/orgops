import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb, type OrgOpsDb } from "@orgops/db";
import { createApp } from "./app";

// The runner polls these queries for every (agent, channel) pair every few
// seconds. In production a 43k-event channel turned each into a full channel
// walk (1–2.5 s of blocked event loop per call). These tests check the plan
// SQLite chooses for the SQL the routes actually send, so a plan regression
// fails here instead of as engine lag.

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

type Captured = { sql: string; params: unknown[] };

/** Records every statement drizzle runs, with its bound parameters. */
function recordingDb(db: OrgOpsDb, captured: Captured[]): OrgOpsDb {
  return new Proxy(db, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (property !== "prepare") {
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = target.prepare(sql);
        const record = (params: unknown[]) => captured.push({ sql, params });
        return new Proxy(statement, {
          get(inner, name) {
            const member = Reflect.get(inner, name, inner);
            if (typeof member !== "function") return member;
            if (name === "all" || name === "get" || name === "iterate") {
              return (...params: unknown[]) => {
                record(params);
                return member.apply(inner, params);
              };
            }
            // raw()/pluck()/expand() return the statement itself; keep recording.
            return (...args: unknown[]) => {
              const result = member.apply(inner, args);
              return result === inner ? new Proxy(inner, this) : result;
            };
          },
        });
      };
    },
  });
}

function seed(db: OrgOpsDb) {
  const now = Date.now();
  const agents = ["agent-a", "agent-b", "agent-c"];
  const insertAgent = db.prepare(
    "INSERT INTO agents (id, name, model_id, workspace_path, created_at, updated_at) VALUES (?, ?, 'openai:test', ?, ?, ?)",
  );
  for (const name of agents) insertAgent.run(`id-${name}`, name, `/tmp/${name}`, now, now);
  db.prepare("INSERT INTO channels (id, name, created_at) VALUES ('busy', 'busy', ?)").run(now);
  const insertEvent = db.prepare(
    "INSERT INTO events (id, type, payload_json, source, channel_id, status, created_at) VALUES (?, 'message.created', ?, ?, 'busy', 'DELIVERED', ?)",
  );
  const insertReceipt = db.prepare(
    "INSERT INTO event_receipts (event_id, agent_name, status, delivered_at) VALUES (?, ?, 'DELIVERED', ?)",
  );
  const payload = JSON.stringify({ text: "x".repeat(2000) });
  db.transaction(() => {
    for (let index = 0; index < 2000; index += 1) {
      const id = `event-${index}`;
      insertEvent.run(id, payload, `agent:${agents[index % agents.length]}`, now - 2000 + index);
      for (const agent of agents) insertReceipt.run(id, agent, now);
    }
  })();
}

async function plannedQuery(path: string, match: (sql: string) => boolean) {
  const dataDir = mkdtempSync(join(tmpdir(), "orgops-query-plans-"));
  temporaryDirectories.push(dataDir);
  const db = openDb(":memory:");
  const captured: Captured[] = [];
  const created = createApp({
    db: recordingDb(db, captured),
    dataDir,
    adminUser: "admin",
    adminPass: "admin",
    runnerToken: "global-runner",
  });
  created.recurringScheduler.stop();
  seed(db);
  captured.length = 0;
  const response = await created.app.request(`http://localhost${path}`, {
    headers: { "x-orgops-runner-token": "global-runner" },
  });
  expect(response.status).toBe(200);
  const query = captured.find(({ sql }) => match(sql));
  expect(query, "route did not run the expected events query").toBeTruthy();
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
    .all(...query!.params)
    .map((row: any) => String(row.detail));
  db.close();
  return plan.join(" | ");
}

describe("events query plans", () => {
  it("drives a runner's pending poll from its pending receipts, not the channel's history", async () => {
    const plan = await plannedQuery(
      "/api/events?agentName=agent-a&status=PENDING&channelId=busy&limit=50",
      (sql) => sql.includes('"event_receipts"') && sql.includes("inner join"),
    );
    expect(plan).toMatch(/^SEARCH event_receipts USING INDEX idx_event_receipts_agent_pending_retry/);
    expect(plan).not.toContain("idx_events_channel ");
  });

  it("finds an agent's context boundary through the channel+source index", async () => {
    const plan = await plannedQuery(
      "/api/events?channelId=busy&typePrefix=agent.context.&source=agent%3Aagent-a&order=desc&limit=10",
      (sql) => /from "events"/.test(sql) && sql.includes('"source" = ?'),
    );
    expect(plan).toMatch(/^SEARCH events USING INDEX idx_events_channel_source \(channel_id=\? AND source=\?\)/);
  });
});
