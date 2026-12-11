import { describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, migrate } from "./index";

describe("db", () => {
  it("runs migrations and creates tables", () => {
    const dir = join(
      fileURLToPath(new URL(".", import.meta.url)),
      "..",
      "..",
      "..",
      "..",
      "data",
      "tmp-tests",
    );
    mkdirSync(dir, { recursive: true });
    const dbPath = join(dir, "test.sqlite");
    const db = openDb(dbPath);
    migrate(db);
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'")
      .get();
    expect(row).toBeTruthy();
    const keysRow = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='integration_keys'",
      )
      .get();
    expect(keysRow).toBeTruthy();
    const embedRow = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='embed_conversations'",
      )
      .get();
    expect(embedRow).toBeTruthy();
    db.close();
    rmSync(dbPath);
  });

  it("adds stream_replies off for agents that existed before the migration", () => {
    const migrationsDir = join(fileURLToPath(new URL(".", import.meta.url)), "..", "migrations");
    const dir = mkdtempSync(join(tmpdir(), "orgops-db-stream-replies-"));
    const migration = "063_agent_stream_replies.sql";
    for (const file of readdirSync(migrationsDir)) {
      if (file.endsWith(".sql") && file < migration) {
        copyFileSync(join(migrationsDir, file), join(dir, file));
      }
    }
    const db = openDb(":memory:");
    migrate(db, dir);
    const now = Date.now();
    db.prepare(
      "INSERT INTO agents (id, name, model_id, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("agent-1", "existing-agent", "openai:gpt-4o-mini", "/tmp/existing-agent", now, now);

    copyFileSync(join(migrationsDir, migration), join(dir, migration));
    migrate(db, dir);

    const existing = db
      .prepare("SELECT stream_replies FROM agents WHERE name = ?")
      .get("existing-agent") as { stream_replies: number };
    expect(existing.stream_replies).toBe(0);
    db.prepare(
      "INSERT INTO agents (id, name, model_id, workspace_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("agent-2", "new-agent", "openai:gpt-4o-mini", "/tmp/new-agent", now, now);
    const created = db
      .prepare("SELECT stream_replies FROM agents WHERE name = ?")
      .get("new-agent") as { stream_replies: number };
    expect(created.stream_replies).toBe(0);

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("repairs partially migrated federation schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "orgops-db-migrations-"));
    const db = openDb(":memory:");
    db.exec(`
      CREATE TABLE federation_instances (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        base_url TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX uidx_federation_instances_base_url
        ON federation_instances (base_url);
    `);

    migrate(db, dir);

    const columns = db
      .prepare("PRAGMA table_info(federation_instances)")
      .all() as Array<{ name: string }>;
    const columnNames = new Set(columns.map((column) => column.name));
    expect(columnNames.has("last_seen_at")).toBe(true);
    expect(columnNames.has("outbound_token")).toBe(true);
    const obsoleteIndex = db
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='uidx_federation_instances_base_url'")
      .get();
    expect(obsoleteIndex).toBeUndefined();

    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
