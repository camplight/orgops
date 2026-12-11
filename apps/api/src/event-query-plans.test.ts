import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDb, optimizeDb, type OrgOpsDb } from "@orgops/db";
import { createApp } from "./app";

// The runner sends these queries for every (agent, channel) pair every few
// seconds. When SQLite drives them from a channel's whole history, each call
// grows with the channel and blocks the API's event loop. These tests check
// the plan SQLite chooses for the SQL the routes actually send, both before
// the API has statistics and after optimizeDb has analysed realistic data.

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

const AGENTS = ["agent-a", "agent-b", "agent-c"];
const BUSY_EVENT_TYPES = [
  "message.created",
  "tool.started",
  "tool.executed",
  "agent.turn.started",
  "voice.transcript",
];

/**
 * A busy channel with a long history: mostly agent-a's own events, every
 * receipt delivered except agent-a's three newest plus one future scheduled
 * event, and no context boundary.
 */
function seed(db: OrgOpsDb) {
  const now = Date.now();
  const insertAgent = db.prepare(
    "INSERT INTO agents (id, name, model_id, workspace_path, created_at, updated_at) VALUES (?, ?, 'openai:test', ?, ?, ?)",
  );
  for (const name of AGENTS) insertAgent.run(`id-${name}`, name, `/tmp/${name}`, now, now);
  const insertChannel = db.prepare("INSERT INTO channels (id, name, created_at) VALUES (?, ?, ?)");
  const insertEvent = db.prepare(
    "INSERT INTO events (id, type, payload_json, source, channel_id, deliver_at, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'DELIVERED', ?)",
  );
  const insertReceipt = db.prepare(
    "INSERT INTO event_receipts (event_id, agent_name, status, delivered_at) VALUES (?, ?, ?, ?)",
  );
  const payload = JSON.stringify({ text: "x".repeat(2000) });
  const total = 3000;
  db.transaction(() => {
    for (let channel = 0; channel < 4; channel += 1) {
      insertChannel.run(channel === 0 ? "busy" : `quiet-${channel}`, `channel-${channel}`, now);
    }
    for (let index = 0; index < total; index += 1) {
      const channelId = index % 10 === 0 ? `quiet-${1 + (index % 3)}` : "busy";
      const source = index % 5 === 0 ? "human:admin" : `agent:${AGENTS[index % 7 === 0 ? 1 : 0]}`;
      const id = `event-${index}`;
      insertEvent.run(
        id,
        BUSY_EVENT_TYPES[index % BUSY_EVENT_TYPES.length],
        payload,
        source,
        channelId,
        null,
        now - total + index,
      );
      for (const agent of AGENTS) {
        const pending = agent === "agent-a" && channelId === "busy" && index >= total - 3;
        insertReceipt.run(id, agent, pending ? "PENDING" : "DELIVERED", pending ? null : now);
      }
    }
    insertEvent.run("scheduled-1", "agent.scheduled.trigger", payload, "human:admin", "busy", now + 60_000, now + 1);
    insertReceipt.run("scheduled-1", "agent-a", "PENDING", null);
  })();
}

async function explainRouteQueryPlan(
  path: string,
  match: (sql: string) => boolean,
  statistics: boolean,
) {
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
  if (statistics) {
    optimizeDb(db, "open");
    const analysed = db
      .prepare("SELECT idx FROM sqlite_stat1 WHERE tbl IN ('events', 'event_receipts')")
      .all()
      .map((row: any) => row.idx);
    expect(analysed).toEqual(
      expect.arrayContaining([
        "idx_events_channel",
        "idx_events_channel_source_type",
        "idx_event_receipts_agent_pending",
      ]),
    );
  }
  captured.length = 0;
  const response = await created.app.request(`http://localhost${path}`, {
    headers: { "x-orgops-runner-token": "global-runner" },
  });
  expect(response.status).toBe(200);
  const body = await response.json();
  const query = captured.find(({ sql }) => match(sql));
  expect(query, "route did not run the expected events query").toBeTruthy();
  const plan = db
    .prepare(`EXPLAIN QUERY PLAN ${query!.sql}`)
    .all(...query!.params)
    .map((row: any) => String(row.detail))
    .join(" | ");
  db.close();
  return { plan, body: body as Array<{ id: string; type: string }> };
}

describe.each([
  { statistics: false, label: "before the API has statistics" },
  { statistics: true, label: "after optimizeDb analysed the data" },
])("events query plans $label", ({ statistics }) => {
  it("drives a runner's pending poll from its pending receipts, not the channel's history", async () => {
    const { plan, body } = await explainRouteQueryPlan(
      "/api/events?agentName=agent-a&status=PENDING&channelId=busy&limit=50",
      (sql) => sql.includes('"event_receipts"') && sql.includes("inner join"),
      statistics,
    );
    expect(plan).toMatch(/^SEARCH event_receipts USING COVERING INDEX idx_event_receipts_agent_pending/);
    expect(plan).not.toContain("idx_events_channel ");
    expect(body.map((row) => row.id)).toEqual(["event-2997", "event-2998", "event-2999"]);
  });

  it("drives busy-channel typePrefix pending polls from the partial pending index", async () => {
    for (const typePrefix of ["voice.", "agent.turn.cancel_requested"]) {
      const { plan } = await explainRouteQueryPlan(
        `/api/events?agentName=agent-a&status=PENDING&channelId=busy&typePrefix=${encodeURIComponent(typePrefix)}&limit=50`,
        (sql) => sql.includes('"event_receipts"') && sql.includes("inner join"),
        statistics,
      );
      expect(plan).toMatch(/^SEARCH event_receipts USING COVERING INDEX idx_event_receipts_agent_pending/);
      expect(plan).not.toContain("idx_events_type_created_at");
      expect(plan).not.toContain("idx_events_channel ");
    }
  });

  it("drives scheduled-only receipt polls from the partial pending index", async () => {
    const { plan, body } = await explainRouteQueryPlan(
      "/api/events?agentName=agent-a&scheduled=1&channelId=busy&limit=50",
      (sql) => sql.includes('"event_receipts"') && sql.includes("inner join"),
      statistics,
    );
    expect(plan).toMatch(/^SEARCH event_receipts USING COVERING INDEX idx_event_receipts_agent_pending/);
    expect(plan).not.toContain("idx_events_channel ");
    expect(body.map((row) => row.id)).toEqual(["scheduled-1"]);
  });

  it("finds an agent's context boundary with one seek, even when the channel has none", async () => {
    const { plan, body } = await explainRouteQueryPlan(
      "/api/events?channelId=busy&typePrefix=agent.context.&source=agent%3Aagent-a&order=desc&limit=10",
      (sql) => /from "events"/.test(sql) && sql.includes('"source" = ?'),
      statistics,
    );
    expect(plan).toMatch(
      /^SEARCH events USING INDEX idx_events_channel_source_type \(channel_id=\? AND source=\? AND type>\? AND type<\?\)/,
    );
    expect(body).toEqual([]);
  });
});

describe("type prefix filters", () => {
  it("match event types exactly by prefix, treating _ and % as literal characters", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-type-prefix-"));
    temporaryDirectories.push(dataDir);
    const db = openDb(":memory:");
    const created = createApp({ db, dataDir, adminUser: "admin", adminPass: "admin", runnerToken: "global-runner" });
    created.recurringScheduler.stop();
    const now = Date.now();
    db.prepare("INSERT INTO channels (id, name, created_at) VALUES ('c', 'c', ?)").run(now);
    const insert = db.prepare(
      "INSERT INTO events (id, type, payload_json, source, channel_id, status, created_at) VALUES (?, ?, '{}', 'agent:a', 'c', 'DELIVERED', ?)",
    );
    const types = [
      "agent.context.compacted",
      "agent.context.cleared",
      "agent.contextual",
      "agent.turn.cancel_requested",
      "agent.turn.cancelXrequested",
      "Agent.context.compacted",
      "edge.\uFFFF.match",
      "edge.\uD7FF.match",
      "edge.\u{10000}.other",
      "\u{10FFFF}.max",
    ];
    types.forEach((type, index) => insert.run(`e${index}`, type, now + index));
    const list = async (query: string) => {
      const response = await created.app.request(`http://localhost/api/events?channelId=c&order=asc&${query}`, {
        headers: { "x-orgops-runner-token": "global-runner" },
      });
      return ((await response.json()) as Array<{ type: string }>).map((row) => row.type);
    };
    expect(await list("typePrefix=agent.context.")).toEqual(["agent.context.compacted", "agent.context.cleared"]);
    expect(await list("typePrefix=agent.turn.cancel_")).toEqual(["agent.turn.cancel_requested"]);
    expect(await list("excludeTypePrefix=agent.")).toEqual([
      "Agent.context.compacted",
      "edge.\uFFFF.match",
      "edge.\uD7FF.match",
      "edge.\u{10000}.other",
      "\u{10FFFF}.max",
    ]);
    expect(await list(`typePrefix=${encodeURIComponent("edge.\uFFFF")}`)).toEqual(["edge.\uFFFF.match"]);
    expect(await list(`typePrefix=${encodeURIComponent("edge.\uD7FF")}`)).toEqual(["edge.\uD7FF.match"]);
    expect(await list(`typePrefix=${encodeURIComponent("\u{10FFFF}")}`)).toEqual(["\u{10FFFF}.max"]);
    db.close();
  });
});
