import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { schema } from "./schema";
export { CHANNEL_KINDS, isChannelKind, type ChannelKind } from "./channel-kinds";
export {
  CHANNEL_VISIBILITY,
  AGENT_VISIBILITY,
  isChannelVisibility,
  isAgentVisibility,
  type ChannelVisibility,
  type AgentVisibility,
} from "./visibility";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));

export type OrgOpsDb = InstanceType<typeof Database>;
export type OrgOpsDrizzleDb = ReturnType<typeof createDrizzleDb>;

export const DEFAULT_DB_PATH = ".orgops-data/orgops.sqlite";

export function openDb(path = DEFAULT_DB_PATH): OrgOpsDb {
  if (path !== ":memory:") {
    // Ensure parent directory exists for file-based SQLite paths.
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path);
  configureDb(db);
  return db;
}

export function configureDb(db: OrgOpsDb) {
  db.exec("PRAGMA journal_mode=WAL;");
  db.exec("PRAGMA synchronous=NORMAL;");
  db.exec("PRAGMA busy_timeout=5000;");
  db.exec("PRAGMA foreign_keys=ON;");
}

/**
 * Keeps SQLite's query-planner statistics (sqlite_stat1) current, following
 * https://sqlite.org/lang_analyze.html#recommended_usage_patterns: optimize
 * every table that needs it when a long-lived connection opens (0x10000 checks
 * all tables), then the tables this connection used every few hours. Both are
 * no-ops while statistics are current, and a schema change makes every
 * connection reload them.
 *
 * The masks name only 0x0002 (run ANALYZE where it would help). Plain
 * `PRAGMA optimize` also sets 0x0010, which samples with a temporary
 * analysis_limit of 400 rows per index; sampled statistics still left the
 * planner walking whole busy channels. Exact statistics cost a few seconds
 * once per large change.
 */
export function optimizeDb(db: OrgOpsDb, when: "open" | "periodic" = "periodic") {
  db.pragma(when === "open" ? "optimize=0x10002" : "optimize=0x0002");
}

export const DB_OPTIMIZE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export function startDbOptimizer(
  db: OrgOpsDb,
  deps: { intervalMs?: number; warn?: (message: string, error: unknown) => void } = {},
) {
  const warn = deps.warn ?? ((message, error) => console.warn(message, error));
  const timer = setInterval(() => {
    if (!db.open) {
      clearInterval(timer);
      return;
    }
    try {
      optimizeDb(db);
    } catch (error) {
      warn("[db] PRAGMA optimize failed", error);
    }
  }, deps.intervalMs ?? DB_OPTIMIZE_INTERVAL_MS);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}

export function createDrizzleDb(db: OrgOpsDb) {
  return drizzle(db, { schema });
}

export function migrate(db: OrgOpsDb, migrationsDir = join(THIS_DIR, "..", "migrations")) {
  if (!existsSync(migrationsDir)) {
    return;
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS migrations (id TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)"
  );

  const applied = db.prepare("SELECT id FROM migrations").all() as Array<{ id: string }>;
  const appliedIds = new Set(applied.map((row) => row.id));

  const files = readdirSync(migrationsDir)
    .filter((file) => file.endsWith(".sql"))
    .sort();

  const now = Date.now();
  const insert = db.prepare("INSERT INTO migrations (id, applied_at) VALUES (?, ?)");

  for (const file of files) {
    if (appliedIds.has(file)) continue;
    const sql = readFileSync(join(migrationsDir, file), "utf-8");
    db.exec(sql);
    insert.run(file, now);
  }
  repairFederationSchema(db);
}

function repairFederationSchema(db: OrgOpsDb) {
  db.exec("DROP INDEX IF EXISTS uidx_federation_instances_base_url;");

  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  if (!tables.some((table) => table.name === "federation_instances")) return;

  const columns = db
    .prepare("PRAGMA table_info(federation_instances)")
    .all() as Array<{ name: string }>;
  const columnNames = new Set(columns.map((column) => column.name));
  const missingColumns: Array<{ name: string; definition: string }> = [
    { name: "last_seen_at", definition: "last_seen_at INTEGER" },
    { name: "outbound_token", definition: "outbound_token TEXT" },
    { name: "inbound_token_hash", definition: "inbound_token_hash TEXT" },
    { name: "inbound_token_prefix", definition: "inbound_token_prefix TEXT" },
  ].filter((column) => !columnNames.has(column.name));

  for (const column of missingColumns) {
    db.exec(`ALTER TABLE federation_instances ADD COLUMN ${column.definition};`);
  }
}

export { schema };
