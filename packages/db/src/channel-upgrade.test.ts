import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { migrate, openDb } from "./index";

it("upgrades populated pre-lineage channels in place and survives a second startup", () => {
  const migrations = fileURLToPath(new URL("../migrations/", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "orgops-pre-lineage-"));
  const db = openDb(":memory:");
  try {
    for (const file of readdirSync(migrations)) {
      if (file.endsWith(".sql") && file < "067_") copyFileSync(join(migrations, file), join(dir, file));
    }
    migrate(db, dir);
    db.exec(`
      INSERT INTO channels (id,name,created_at,kind,metadata_json)
        VALUES ('root','slack:T:C',1,'INTEGRATION_BRIDGE','{"integrationBridge":{"channelId":"C"}}');
      INSERT INTO channel_subscriptions (channel_id,subscriber_type,subscriber_id,notify_mode)
        VALUES ('root','AGENT','worker','TARGETED');
      INSERT INTO events (id,type,source,channel_id,payload_json,idempotency_key,created_at)
        VALUES ('old','channel.event.created','channel:slack:worker','root','{"text":"hello"}','slack:worker:T:C:1.2',2);
    `);
    const snapshot = () => ({
      root: db.prepare("SELECT id,name,kind,metadata_json FROM channels WHERE id='root'").get(),
      subscription: db.prepare("SELECT * FROM channel_subscriptions WHERE channel_id='root'").get(),
      event: db.prepare("SELECT * FROM events WHERE id='old'").get(),
    });
    const before = snapshot();
    migrate(db);
    migrate(db);
    expect(snapshot()).toEqual(before);
    expect(db.prepare("SELECT parent_channel_id,fork_event_id,fork_kind,thread_ts FROM channels WHERE id='root'").get())
      .toEqual({ parent_channel_id: null, fork_event_id: null, fork_kind: null, thread_ts: null });
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
