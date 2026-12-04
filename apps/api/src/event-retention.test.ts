import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { migrate, openDb } from "@orgops/db";
import {
  listRetentionArchives,
  pruneExpiredTelemetry,
  readEventRetentionConfig,
} from "./event-retention";

describe("event retention & spilled blob cleanup (M6)", () => {
  it("prunes expired telemetry, spilled blobs, and succeeded processes while keeping failures and messages", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "orgops-retention-"));
    const db = openDb(":memory:");
    migrate(db);
    const now = 1_700_000_000_000;
    const oldTs = now - 40 * 24 * 60 * 60 * 1000;
    const recentTs = now - 2 * 24 * 60 * 60 * 1000;

    try {
      const insertEvent = db.prepare(
        `INSERT INTO events (id, type, source, channel_id, payload_json, status, created_at)
         VALUES (@id, @type, 'agent:a1', 'c1', @payload, @status, @ts)`,
      );

      // Expired prunable telemetry with a spilled payload blob
      insertEvent.run({ id: "e-old-tool", type: "tool.executed", payload: "{}", status: "DELIVERED", ts: oldTs });
      const blobRel = "event-payloads/e-old-tool.json";
      const blobAbs = join(dataDir, blobRel);
      mkdirSync(join(dataDir, "event-payloads"), { recursive: true });
      writeFileSync(blobAbs, '{"huge":true}', "utf8");
      db.prepare(
        `INSERT INTO event_payload_blobs (event_id, storage_path, char_length, byte_length, sha256, created_at)
         VALUES ('e-old-tool', ?, 13, 13, 'abc', ?)`,
      ).run(blobRel, oldTs);

      // Expired message.created -> NEVER pruned
      insertEvent.run({ id: "e-old-msg", type: "message.created", payload: '{"text":"keep"}', status: "DELIVERED", ts: oldTs });
      // Expired failure -> NEVER pruned
      insertEvent.run({ id: "e-old-fail", type: "tool.failed", payload: "{}", status: "DELIVERED", ts: oldTs });
      // Recent telemetry -> NOT past cutoff
      insertEvent.run({ id: "e-recent-tool", type: "tool.executed", payload: "{}", status: "DELIVERED", ts: recentTs });

      // Old succeeded process vs old failed process
      db.prepare(
        `INSERT INTO processes (id, agent_name, channel_id, cmd, cwd, state, exit_code, started_at, ended_at)
         VALUES ('p-ok', 'a1', 'c1', 'echo hi', '/tmp', 'EXITED', 0, ?, ?)`,
      ).run(oldTs, oldTs + 100);
      db.prepare(
        `INSERT INTO process_output (id, process_id, seq, stream, text, ts)
         VALUES ('po-ok', 'p-ok', 1, 'STDOUT', 'hi', ?)`,
      ).run(oldTs);

      db.prepare(
        `INSERT INTO processes (id, agent_name, channel_id, cmd, cwd, state, exit_code, started_at, ended_at)
         VALUES ('p-fail', 'a1', 'c1', 'false', '/tmp', 'EXITED', 1, ?, ?)`,
      ).run(oldTs, oldTs + 100);
      db.prepare(
        `INSERT INTO process_output (id, process_id, seq, stream, text, ts)
         VALUES ('po-fail', 'p-fail', 1, 'STDERR', 'err', ?)`,
      ).run(oldTs);

      const res = await pruneExpiredTelemetry(db, {
        retentionDays: 30,
        batchSize: 50,
        maxBatchesPerRun: 100,
        dataDir,
        now: () => now,
      });

      expect(res.deletedEvents).toBe(1);
      expect(res.deletedPayloadBlobs).toBe(1);
      expect(res.deletedProcessOutput).toBe(1);
      expect(res.deletedProcesses).toBe(1);
      expect(res.archivedRecords).toBe(3);
      expect(res.archivePath).toBeTruthy();
      expect(existsSync(res.archivePath!)).toBe(true);
      expect(existsSync(blobAbs)).toBe(false);

      // Inspect archived .jsonl.gz to verify full event + rehydrated spilled payload + process rows were preserved
      const archivedLines = gunzipSync(readFileSync(res.archivePath!))
        .toString("utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(archivedLines).toHaveLength(3);
      const archivedEvent = archivedLines.find((r) => r.kind === "event");
      expect(archivedEvent?.event?.id).toBe("e-old-tool");
      expect(archivedEvent?.event?.payload_json).toBe('{"huge":true}');
      expect(archivedLines.some((r) => r.kind === "process_output" && r.row.id === "po-ok")).toBe(true);
      expect(archivedLines.some((r) => r.kind === "process" && r.row.id === "p-ok")).toBe(true);

      const archivesList = listRetentionArchives(join(dataDir, "archives", "events"));
      expect(archivesList).toHaveLength(1);

      const remainingEventIds = (
        db.prepare("SELECT id FROM events ORDER BY id").all() as Array<{ id: string }>
      ).map((r) => r.id);
      expect(remainingEventIds).toEqual(["e-old-fail", "e-old-msg", "e-recent-tool"]);

      const remainingProcesses = (
        db.prepare("SELECT id FROM processes ORDER BY id").all() as Array<{ id: string }>
      ).map((r) => r.id);
      expect(remainingProcesses).toEqual(["p-fail"]);

      expect(readEventRetentionConfig({ ORGOPS_EVENT_RETENTION_DAYS: "0" }).retentionDays).toBe(0);
      expect(readEventRetentionConfig({ ORGOPS_EVENT_RETENTION_DAYS: "14" }).retentionDays).toBe(14);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
