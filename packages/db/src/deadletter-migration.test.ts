import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrate, openDb } from "./index";

describe("legacy dead-letter status migration", () => {
  it("only finalizes recipient-free bookkeeping and is safe to repeat", () => {
    const db = openDb(":memory:");
    try {
      migrate(db);
      db.prepare("INSERT INTO agents (id,name,model_id,workspace_path,created_at,updated_at) VALUES (?,?,?,?,?,?)")
        .run("worker-id", "worker", "stub:model", "/tmp/worker", 1, 1);
      db.prepare("INSERT INTO channels (id,name,created_at) VALUES (?,?,?)").run("channel", "test", 1);
      const insert = db.prepare("INSERT INTO events (id,type,payload_json,source,channel_id,status,created_at) VALUES (?,?,?,?,?,?,?)");
      insert.run("legacy", "event.deadlettered", '{"eventId":"original","failCount":57}', "system", null, "PENDING", 1);
      insert.run("terminal", "event.deadlettered", "{}", "system", null, "DELIVERED", 2);
      insert.run("channel-bound", "event.deadlettered", "{}", "system", "channel", "PENDING", 3);
      insert.run("with-receipt", "event.deadlettered", "{}", "system", null, "PENDING", 4);
      insert.run("human", "message.created", "{}", "human:test", "channel", "PENDING", 5);
      db.prepare("INSERT INTO event_receipts (event_id,agent_name,status) VALUES (?,?,?)").run("with-receipt", "worker", "PENDING");
      const migration = readFileSync(new URL("../migrations/067_terminal_legacy_deadletters.sql", import.meta.url), "utf8");
      db.exec(migration);
      db.exec(migration);
      const rows = db.prepare("SELECT id,status FROM events ORDER BY id").all();
      expect(rows).toEqual([
        { id: "channel-bound", status: "PENDING" },
        { id: "human", status: "PENDING" },
        { id: "legacy", status: "DELIVERED" },
        { id: "terminal", status: "DELIVERED" },
        { id: "with-receipt", status: "PENDING" },
      ]);
      expect(db.prepare("SELECT payload_json FROM events WHERE id='legacy'").get()).toEqual({ payload_json: '{"eventId":"original","failCount":57}' });
      expect(db.prepare("SELECT status FROM event_receipts WHERE event_id='with-receipt'").get()).toEqual({ status: "PENDING" });
    } finally {
      db.close();
    }
  });
});
