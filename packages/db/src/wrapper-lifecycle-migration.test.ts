import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrate, openDb } from "./index";

describe("legacy wrapper lifecycle/setup status migration", () => {
  it.each([
    "wrapper.lifecycle.started", "wrapper.setup.started", "wrapper.setup.completed",
    "wrapper.setup.skipped", "wrapper.setup.failed",
  ])("only finalizes eligible %s bookkeeping and is safe to repeat", (type) => {
    const db = openDb(":memory:");
    try {
      migrate(db);
      db.prepare("INSERT INTO agents (id,name,model_id,workspace_path,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .run("worker-id", "worker", "stub:model", "/tmp/worker", 1, 1);
      db.prepare("INSERT INTO channels (id,name,created_at) VALUES (?,?,?)").run("channel", "test", 1);
      const insert = db.prepare("INSERT INTO events (id,type,payload_json,source,channel_id,status,created_at) VALUES (?,?,?,?,?,?,?)");
      insert.run("legacy", type, '{"targetAgentName":"worker"}', "system:runner:wrapper", null, "PENDING", 1);
      insert.run("terminal", type, "{}", "system:runner:wrapper", null, "DELIVERED", 2);
      insert.run("channel-bound", type, "{}", "system:runner:wrapper", "channel", "PENDING", 3);
      insert.run("with-receipt", type, "{}", "system:runner:wrapper", null, "PENDING", 4);
      insert.run("human", "message.created", "{}", "human:test", "channel", "PENDING", 5);
      db.prepare("INSERT INTO event_receipts (event_id,agent_name,status) VALUES (?,?,?)").run("with-receipt", "worker", "PENDING");
      insert.run("untrusted", type, "{}", "agent:worker", null, "PENDING", 6);
      insert.run("scheduled", type, "{}", "system:runner:wrapper", null, "PENDING", 7);
      db.prepare("UPDATE events SET deliver_at=9999999999999 WHERE id='scheduled'").run();
      insert.run("turn", "wrapper.turn.failed", "{}", "system:runner:wrapper", null, "PENDING", 8);
      insert.run("acked", type, "{}", "system:runner:wrapper", null, "ACKED", 9);
      insert.run("attempted", type, "{}", "system:runner:wrapper", null, "PENDING", 10);
      insert.run("errored", type, "{}", "system:runner:wrapper", null, "PENDING", 11);
      db.prepare("UPDATE events SET fail_count=1 WHERE id='attempted'").run();
      db.prepare("UPDATE events SET last_error='delivery error' WHERE id='errored'").run();
      const migration = readFileSync(new URL("../migrations/070_terminal_wrapper_lifecycle.sql", import.meta.url), "utf8");
      db.exec(migration);
      db.exec(migration);
      const rows = db.prepare("SELECT id,status FROM events ORDER BY id").all();
      expect(rows).toEqual([
        { id: "acked", status: "ACKED" },
        { id: "attempted", status: "PENDING" },
        { id: "channel-bound", status: "PENDING" },
        { id: "errored", status: "PENDING" },
        { id: "human", status: "PENDING" },
        { id: "legacy", status: "DELIVERED" },
        { id: "scheduled", status: "PENDING" },
        { id: "terminal", status: "DELIVERED" },
        { id: "turn", status: "PENDING" },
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
