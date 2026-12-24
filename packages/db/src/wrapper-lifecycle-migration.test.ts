import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrate, openDb } from "./index";

describe("legacy wrapper lifecycle status migration", () => {
  it("only finalizes recipient-free bookkeeping and is safe to repeat", () => {
    const db = openDb(":memory:");
    try {
      migrate(db);
      db.prepare("INSERT INTO agents (id,name,model_id,workspace_path,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .run("worker-id", "worker", "stub:model", "/tmp/worker", 1, 1);
      db.prepare("INSERT INTO channels (id,name,created_at) VALUES (?,?,?)").run("channel", "test", 1);
      const insert = db.prepare("INSERT INTO events (id,type,payload_json,source,channel_id,status,created_at) VALUES (?,?,?,?,?,?,?)");
      insert.run("legacy", "wrapper.lifecycle.started", '{"targetAgentName":"worker"}', "system:runner:wrapper", null, "PENDING", 1);
      insert.run("terminal", "wrapper.lifecycle.started", "{}", "system:runner:wrapper", null, "DELIVERED", 2);
      insert.run("channel-bound", "wrapper.lifecycle.started", "{}", "system:runner:wrapper", "channel", "PENDING", 3);
      insert.run("with-receipt", "wrapper.lifecycle.started", "{}", "system:runner:wrapper", null, "PENDING", 4);
      insert.run("human", "message.created", "{}", "human:test", "channel", "PENDING", 5);
      db.prepare("INSERT INTO event_receipts (event_id,agent_name,status) VALUES (?,?,?)").run("with-receipt", "worker", "PENDING");
      insert.run("untrusted", "wrapper.lifecycle.started", "{}", "agent:worker", null, "PENDING", 6);
      insert.run("scheduled", "wrapper.lifecycle.started", "{}", "system:runner:wrapper", null, "PENDING", 7);
      db.prepare("UPDATE events SET deliver_at=9999999999999 WHERE id='scheduled'").run();
      const migration = readFileSync(new URL("../migrations/070_terminal_wrapper_lifecycle.sql", import.meta.url), "utf8");
      db.exec(migration);
      db.exec(migration);
      const rows = db.prepare("SELECT id,status FROM events ORDER BY id").all();
      expect(rows).toEqual([
        { id: "channel-bound", status: "PENDING" },
        { id: "human", status: "PENDING" },
        { id: "legacy", status: "DELIVERED" },
        { id: "scheduled", status: "PENDING" },
        { id: "terminal", status: "DELIVERED" },
        { id: "untrusted", status: "PENDING" },
        { id: "with-receipt", status: "PENDING" },
      ]);
      expect(db.prepare("SELECT payload_json FROM events WHERE id='legacy'").get()).toEqual({ payload_json: '{"targetAgentName":"worker"}' });
      expect(db.prepare("SELECT status FROM event_receipts WHERE event_id='with-receipt'").get()).toEqual({ status: "PENDING" });
    } finally {
      db.close();
    }
  });
});
