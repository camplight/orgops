import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { gzipSync } from "node:zlib";
import type { OrgOpsDb } from "@orgops/db";

export const PRUNABLE_EVENT_TYPES = [
  "process.started",
  "process.output",
  "processes.cleared",
  "tool.started",
  "tool.executed",
  "agent.turn.phase",
  "noop",
] as const;

export const PRUNABLE_EVENT_TYPE_PREFIXES = ["telemetry.", "wrapper."] as const;

const FAILURE_TYPE_SUFFIX = ".failed";

export const NEVER_PRUNED_TYPES = [
  "process.exited",
  "telemetry.rlm.max_steps_reached",
  "telemetry.rlm.repl_output.error",
  "telemetry.rlm.done_validation_error",
] as const;

const FAILED_PROCESS = (processId: string) => `EXISTS (
  SELECT 1 FROM processes p WHERE p.id = ${processId}
    AND p.state NOT IN ('RUNNING', 'STARTING')
    AND (p.exit_code IS NULL OR p.exit_code <> 0)
)`;

const PROCESS_TRAIL_TYPES: readonly string[] = ["process.started", "process.output"];
const PROMPT_TYPE = "telemetry.prompt.composed";
export const PROMPTS_KEPT_PER_AGENT = 50;
const PROMPT_AGENT = "json_extract(payload_json, '$.agentName')";
const PRUNABLE_EVENT_STATUSES = ["DELIVERED", "ACKED"] as const;

const GUARDS = `
  e.created_at < @cutoff
  AND e.type NOT LIKE '%${FAILURE_TYPE_SUFFIX}'
  AND e.type NOT IN (${NEVER_PRUNED_TYPES.map((t) => `'${t}'`).join(", ")})
  AND e.idempotency_key IS NULL
  AND (e.deliver_at IS NULL OR e.deliver_at <= @now)
  AND NOT EXISTS (
    SELECT 1 FROM event_receipts r WHERE r.event_id = e.id AND r.status = 'PENDING'
  )
  AND (
    e.status IN (${PRUNABLE_EVENT_STATUSES.map((s) => `'${s}'`).join(", ")})
    OR (e.status = 'PENDING' AND NOT EXISTS (
      SELECT 1 FROM event_receipts r WHERE r.event_id = e.id
    ))
  )`;

const EVENTS = `events AS e INDEXED BY idx_events_type_created_at`;
const PROMPTS = `events AS e INDEXED BY idx_events_prompt_agent`;

const eventSelectors = [
  ...PRUNABLE_EVENT_TYPES.map((type) => ({
    where: PROCESS_TRAIL_TYPES.includes(type)
      ? `e.type = @type AND NOT ${FAILED_PROCESS("json_extract(e.payload_json, '$.processId')")}`
      : "e.type = @type",
    params: { type } as Record<string, string>,
  })),
  ...PRUNABLE_EVENT_TYPE_PREFIXES.map((prefix) => ({
    where: `e.type >= @lo AND e.type < @hi AND e.type <> '${PROMPT_TYPE}'`,
    params: { lo: prefix, hi: prefix.slice(0, -1) + "/" } as Record<string, string>,
  })),
];

const FINISHED_BEFORE_CUTOFF = `p.state NOT IN ('RUNNING', 'STARTING')
  AND p.exit_code = 0
  AND COALESCE(p.ended_at, p.started_at) < @cutoff`;

export const PRUNE_SQL = {
  selectEvents: eventSelectors.map(({ where, params }) => ({
    sql: `SELECT e.id FROM ${EVENTS} WHERE ${where} AND ${GUARDS} LIMIT @limit`,
    params,
  })),
  promptAgents: `SELECT DISTINCT ${PROMPT_AGENT} AS agent FROM ${PROMPTS} WHERE type = '${PROMPT_TYPE}'`,
  nthNewestPrompt: `SELECT created_at FROM ${PROMPTS} WHERE type = '${PROMPT_TYPE}' AND ${PROMPT_AGENT} IS @agent ORDER BY created_at DESC LIMIT 1 OFFSET ${PROMPTS_KEPT_PER_AGENT - 1}`,
  selectPrompts: `SELECT e.id FROM ${PROMPTS} WHERE type = '${PROMPT_TYPE}' AND ${PROMPT_AGENT} IS @agent AND e.created_at < @keepFrom AND ${GUARDS} LIMIT @limit`,
  selectOutput: `SELECT po.* FROM processes p
    CROSS JOIN process_output po ON po.process_id = p.id
    WHERE ${FINISHED_BEFORE_CUTOFF} LIMIT @limit`,
  selectProcesses: `SELECT p.* FROM processes p
    WHERE ${FINISHED_BEFORE_CUTOFF}
      AND NOT EXISTS (SELECT 1 FROM process_output po WHERE po.process_id = p.id)
    LIMIT @limit`,
  output: `DELETE FROM process_output WHERE id IN (
    SELECT po.id FROM processes p
      CROSS JOIN process_output po ON po.process_id = p.id
    WHERE ${FINISHED_BEFORE_CUTOFF} LIMIT @limit
  )`,
  processes: `DELETE FROM processes WHERE id IN (
    SELECT p.id FROM processes p
    WHERE ${FINISHED_BEFORE_CUTOFF}
      AND NOT EXISTS (SELECT 1 FROM process_output po WHERE po.process_id = p.id)
    LIMIT @limit
  )`,
};

export type EventRetentionConfig = {
  retentionDays: number;
  intervalMs: number;
  batchSize: number;
  maxBatchesPerRun: number;
  archiveDir?: string;
};

const DEFAULT_RETENTION_DAYS = 30;
const INTERVAL_MS = 24 * 60 * 60 * 1000;
const BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 2000;

export function readEventRetentionConfig(
  env: Record<string, string | undefined> = process.env,
): EventRetentionConfig {
  const raw = env.ORGOPS_EVENT_RETENTION_DAYS?.trim();
  const days = raw ? Number(raw) : NaN;
  const valid = days === 0 || (Number.isFinite(days) && days > 0);
  const archiveDir = env.ORGOPS_EVENT_RETENTION_ARCHIVE_DIR?.trim() || undefined;
  return {
    retentionDays: valid ? days : DEFAULT_RETENTION_DAYS,
    intervalMs: INTERVAL_MS,
    batchSize: BATCH_SIZE,
    maxBatchesPerRun: MAX_BATCHES_PER_RUN,
    archiveDir,
  };
}

export function resolveRetentionArchiveDir(options: {
  archiveDir?: string;
  dataDir?: string;
}): string | null {
  if (options.archiveDir?.trim()) return resolve(options.archiveDir.trim());
  if (options.dataDir?.trim()) return resolve(options.dataDir.trim(), "archives", "events");
  return null;
}

export type RetentionArchiveFile = {
  filename: string;
  sizeBytes: number;
  createdAt: number;
};

export function listRetentionArchives(archiveDir: string | null): RetentionArchiveFile[] {
  if (!archiveDir || !existsSync(archiveDir)) return [];
  const entries = readdirSync(archiveDir, { withFileTypes: true });
  const files: RetentionArchiveFile[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl.gz")) continue;
    try {
      const st = statSync(join(archiveDir, entry.name));
      files.push({
        filename: entry.name,
        sizeBytes: st.size,
        createdAt: Math.floor(st.mtimeMs),
      });
    } catch {
      // Ignore vanished files
    }
  }
  return files.sort((a, b) => b.createdAt - a.createdAt);
}

export function resolveRetentionArchiveFile(
  archiveDir: string | null,
  filename: string,
): string | null {
  if (!archiveDir) return null;
  const safeName = basename(filename);
  if (safeName !== filename || !safeName.endsWith(".jsonl.gz")) return null;
  const root = resolve(archiveDir);
  const target = resolve(root, safeName);
  if (!target.startsWith(`${root}${sep}`)) return null;
  if (!existsSync(target)) return null;
  return target;
}

export type PruneResult = {
  deletedEvents: number;
  deletedPayloadBlobs: number;
  deletedProcessOutput: number;
  deletedProcesses: number;
  archivedRecords: number;
  archivePath: string | null;
  batches: number;
  durationMs: number;
};

const yieldToEventLoop = () => new Promise<void>((resolvePromise) => setImmediate(resolvePromise));

function readSpilledBlobSafe(dataDir: string | undefined, storagePath: string): string | null {
  if (!dataDir || !storagePath) return null;
  const root = resolve(dataDir);
  const abs = resolve(root, storagePath);
  if (abs !== root && !abs.startsWith(`${root}${sep}`)) return null;
  try {
    return readFileSync(abs, "utf8");
  } catch {
    return null;
  }
}

function unlinkSpilledBlobs(dataDir: string | undefined, storagePaths: string[]) {
  if (!dataDir || storagePaths.length === 0) return;
  const root = resolve(dataDir);
  for (const rel of storagePaths) {
    if (!rel) continue;
    const abs = resolve(root, rel);
    if (abs !== root && !abs.startsWith(`${root}${sep}`)) continue;
    try {
      rmSync(abs, { force: true });
    } catch {
      // Ignore already-removed blob files.
    }
  }
}

function createArchiveWriter(archiveDir: string | null, startedAt: number) {
  let tmpPath: string | null = null;
  let finalPath: string | null = null;
  let recordCount = 0;

  const ensureOpen = () => {
    if (!archiveDir) {
      throw new Error(
        "Event retention requires an archive directory (dataDir or ORGOPS_EVENT_RETENTION_ARCHIVE_DIR) so pruned records are archived before deletion.",
      );
    }
    if (!tmpPath) {
      mkdirSync(archiveDir, { recursive: true });
      const stamp = new Date(startedAt).toISOString().replace(/[:.]/g, "-");
      const baseName = `retention-${stamp}-${Math.random().toString(36).slice(2, 8)}`;
      tmpPath = join(archiveDir, `${baseName}.jsonl.tmp`);
      finalPath = join(archiveDir, `${baseName}.jsonl.gz`);
    }
  };

  return {
    appendBatch(records: Array<Record<string, unknown>>) {
      if (records.length === 0) return;
      ensureOpen();
      const lines = `${records.map((rec) => JSON.stringify(rec)).join("\n")}\n`;
      appendFileSync(tmpPath!, lines, "utf8");
      recordCount += records.length;
    },
    finalize(): { archivePath: string | null; archivedRecords: number } {
      if (!tmpPath || !finalPath || recordCount === 0) {
        if (tmpPath) {
          try {
            rmSync(tmpPath, { force: true });
          } catch {
            // ignore
          }
        }
        return { archivePath: null, archivedRecords: 0 };
      }
      const raw = readFileSync(tmpPath);
      const gzTmp = `${finalPath}.tmp`;
      writeFileSync(gzTmp, gzipSync(raw, { level: 6 }));
      renameSync(gzTmp, finalPath);
      rmSync(tmpPath, { force: true });
      return { archivePath: finalPath, archivedRecords: recordCount };
    },
  };
}

export async function pruneExpiredTelemetry(
  db: OrgOpsDb,
  options: Omit<EventRetentionConfig, "intervalMs"> & {
    dataDir?: string;
    archiveDir?: string;
    now?: () => number;
  },
): Promise<PruneResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const result: PruneResult = {
    deletedEvents: 0,
    deletedPayloadBlobs: 0,
    deletedProcessOutput: 0,
    deletedProcesses: 0,
    archivedRecords: 0,
    archivePath: null,
    batches: 0,
    durationMs: 0,
  };
  if (!(options.retentionDays > 0)) return result;
  const cutoff = startedAt - options.retentionDays * 24 * 60 * 60 * 1000;
  const archiveDir = resolveRetentionArchiveDir({
    archiveDir: options.archiveDir,
    dataDir: options.dataDir,
  });
  const archiveWriter = createArchiveWriter(archiveDir, startedAt);

  const selectStmts = PRUNE_SQL.selectEvents.map(({ sql, params }) => ({
    stmt: db.prepare(sql),
    params,
  }));
  const promptAgents = db.prepare(PRUNE_SQL.promptAgents);
  const nthNewestPrompt = db.prepare(PRUNE_SQL.nthNewestPrompt);
  const selectPrompts = db.prepare(PRUNE_SQL.selectPrompts);
  const selectOutputStmt = db.prepare(PRUNE_SQL.selectOutput);
  const selectProcessesStmt = db.prepare(PRUNE_SQL.selectProcesses);

  const archiveAndDeleteEventIds = (ids: string[]) => {
    if (ids.length === 0) return { deletedEvents: 0, deletedBlobs: 0, blobPaths: [] as string[] };
    const placeholders = ids.map(() => "?").join(", ");
    const eventRows = db
      .prepare(`SELECT * FROM events WHERE id IN (${placeholders})`)
      .all(...ids) as Array<Record<string, unknown>>;
    const blobRows = db
      .prepare(
        `SELECT event_id, storage_path FROM event_payload_blobs WHERE event_id IN (${placeholders})`,
      )
      .all(...ids) as Array<{ event_id: string; storage_path: string }>;
    const blobByEventId = new Map<string, string>();
    for (const row of blobRows) blobByEventId.set(row.event_id, row.storage_path);

    // Archive BEFORE deleting from SQLite (fail-safe: throws before DELETE if disk write fails)
    if (eventRows.length > 0 && archiveDir) {
      const archiveRecords = eventRows.map((row) => {
        const eventId = String(row.id);
        const spilledPath = blobByEventId.get(eventId);
        const spilledContent = spilledPath
          ? readSpilledBlobSafe(options.dataDir, spilledPath)
          : null;
        return {
          kind: "event",
          archivedAt: startedAt,
          event: {
            ...row,
            ...(spilledContent !== null ? { payload_json: spilledContent } : {}),
          },
        };
      });
      archiveWriter.appendBatch(archiveRecords);
    }

    const tx = db.transaction(() => {
      const deletedBlobs = db
        .prepare(`DELETE FROM event_payload_blobs WHERE event_id IN (${placeholders})`)
        .run(...ids).changes;
      db.prepare(`DELETE FROM event_receipts WHERE event_id IN (${placeholders})`).run(...ids);
      const deletedEvents = db
        .prepare(`DELETE FROM events WHERE id IN (${placeholders})`)
        .run(...ids).changes;
      return { deletedEvents, deletedBlobs };
    });
    const counts = tx();
    return {
      ...counts,
      blobPaths: blobRows.map((row) => row.storage_path),
    };
  };

  const base = { cutoff, now: startedAt, limit: options.batchSize };

  try {
    const drainEventSelector = async (selectIds: () => string[]) => {
      while (result.batches < options.maxBatchesPerRun) {
        const ids = selectIds();
        if (ids.length === 0) return;
        const { deletedEvents, deletedBlobs, blobPaths } = archiveAndDeleteEventIds(ids);
        unlinkSpilledBlobs(options.dataDir, blobPaths);
        if (deletedEvents > 0) result.batches += 1;
        result.deletedEvents += deletedEvents;
        result.deletedPayloadBlobs += deletedBlobs;
        await yieldToEventLoop();
        if (ids.length < options.batchSize) return;
      }
    };

    for (const { stmt, params } of selectStmts) {
      await drainEventSelector(() =>
        (stmt.all({ ...base, ...params }) as Array<{ id: string }>).map((row) => row.id),
      );
    }
    for (const { agent } of promptAgents.all() as Array<{ agent: unknown }>) {
      const nth = nthNewestPrompt.get({ agent }) as { created_at: number } | undefined;
      if (!nth) continue;
      await drainEventSelector(() =>
        (
          selectPrompts.all({ ...base, agent, keepFrom: nth.created_at }) as Array<{ id: string }>
        ).map((row) => row.id),
      );
    }

    // Archive & delete process_output batches
    while (result.batches < options.maxBatchesPerRun) {
      const rows = selectOutputStmt.all(base) as Array<Record<string, unknown>>;
      if (rows.length === 0) break;
      if (archiveDir) {
        archiveWriter.appendBatch(
          rows.map((row) => ({ kind: "process_output", archivedAt: startedAt, row })),
        );
      }
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => "?").join(", ");
      const deleted = db
        .prepare(`DELETE FROM process_output WHERE id IN (${placeholders})`)
        .run(...ids).changes;
      if (deleted > 0) result.batches += 1;
      result.deletedProcessOutput += deleted;
      await yieldToEventLoop();
      if (rows.length < options.batchSize) break;
    }

    // Archive & delete succeeded process rows
    while (result.batches < options.maxBatchesPerRun) {
      const rows = selectProcessesStmt.all(base) as Array<Record<string, unknown>>;
      if (rows.length === 0) break;
      if (archiveDir) {
        archiveWriter.appendBatch(
          rows.map((row) => ({ kind: "process", archivedAt: startedAt, row })),
        );
      }
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => "?").join(", ");
      const deleted = db
        .prepare(`DELETE FROM processes WHERE id IN (${placeholders})`)
        .run(...ids).changes;
      if (deleted > 0) result.batches += 1;
      result.deletedProcesses += deleted;
      await yieldToEventLoop();
      if (rows.length < options.batchSize) break;
    }
  } finally {
    const finalized = archiveWriter.finalize();
    result.archivePath = finalized.archivePath;
    result.archivedRecords = finalized.archivedRecords;
  }

  result.durationMs = now() - startedAt;
  return result;
}

export type EventRetentionHandle = {
  runNow: () => Promise<PruneResult | null>;
  stop: () => void;
};

export function startEventRetention(
  db: OrgOpsDb,
  config: EventRetentionConfig,
  deps: { dataDir?: string; now?: () => number; log?: (line: string) => void } = {},
): EventRetentionHandle | null {
  if (!(config.retentionDays > 0)) return null;
  const log = deps.log ?? ((line: string) => console.log(line));
  let running: Promise<PruneResult | null> | null = null;

  const runNow = () => {
    if (running) return running;
    running = pruneExpiredTelemetry(db, { ...config, dataDir: deps.dataDir, now: deps.now })
      .then((result) => {
        const deleted =
          result.deletedEvents + result.deletedProcessOutput + result.deletedProcesses;
        if (deleted > 0) {
          log(
            `[api] event retention: archived ${result.archivedRecords} records` +
              (result.archivePath ? ` -> ${result.archivePath}` : "") +
              `, pruned ${result.deletedEvents} events (${result.deletedPayloadBlobs} blobs), ` +
              `${result.deletedProcessOutput} process output lines, ${result.deletedProcesses} processes ` +
              `older than ${config.retentionDays}d in ${result.durationMs}ms (${result.batches} batches)`,
          );
        }
        return result;
      })
      .catch((error) => {
        console.warn("[api] event retention pass failed", error);
        return null;
      })
      .finally(() => {
        running = null;
      });
    return running;
  };

  const first = setTimeout(runNow, Math.min(60_000, config.intervalMs)).unref();
  const daily = setInterval(runNow, config.intervalMs).unref();

  return {
    runNow,
    stop: () => {
      clearTimeout(first);
      clearInterval(daily);
    },
  };
}
