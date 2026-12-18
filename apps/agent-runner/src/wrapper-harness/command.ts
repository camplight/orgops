import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { asRecord, readPositiveInt, readString, readStringEnv } from "./config";
import { killWindowsProcessTree, trackProcessTree } from "../process-tree";
import { emitWrapperEvent } from "./events";
import type {
  NormalizedWrappedConfig,
  WrapperCommandConfig,
  WrapperHarness,
  WrapperHarnessTurnInput,
  WrapperSourceConfig,
} from "./types";

type NormalizedCommand = {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs: number;
  killGraceMs: number;
  env: Record<string, string>;
  parse?: "text" | "json-payloads";
};

const DEFAULT_KILL_GRACE_MS = 2_000;
// A stopped command must not be able to hold its turn open indefinitely.
const MAX_KILL_GRACE_MS = 5 * 60_000;

type CommandResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  killed: boolean;
  terminationReason?: string;
  stdout: string;
  stderr: string;
};

type NormalizedSidecar = NormalizedCommand & {
  name: string;
  checkCommand?: NormalizedCommand;
  restart: boolean;
  restartDelayMs: number;
};

type SidecarEntry = {
  proc: ChildProcess;
  stopping: boolean;
  restartTimer?: NodeJS.Timeout;
  stdout: string;
  stderr: string;
  processId?: string;
  seq: number;
};

const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_RUNTIME_COMMAND_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_SIDECAR_RESTART_DELAY_MS = 2_000;
const DEFAULT_WRAPPED_MAX_INLINE_MESSAGE_BYTES = 32 * 1024;
const sidecars = new Map<string, SidecarEntry>();
const PROVIDER_SECRET_ENV_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "LIQUID_API_KEY",
  "LIQUID_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_BASE_URL",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
] as const;

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const wildcard = escaped.replace(/\*/g, ".*");
  return new RegExp(`^${wildcard}$`);
}

function matchesSecretPattern(key: string, pattern: string): boolean {
  if (!pattern.includes("*")) return key === pattern;
  return wildcardToRegex(pattern).test(key);
}

function filterWrappedSecretsEnv(
  env: Record<string, string>,
  config: Pick<NormalizedWrappedConfig, "secrets">,
): Record<string, string> {
  const allowed = Array.isArray(config.secrets?.allowedKeys)
    ? config.secrets?.allowedKeys
    : [];
  const denied = Array.isArray(config.secrets?.deniedKeys)
    ? config.secrets?.deniedKeys
    : [];
  let keys = Object.keys(env);
  if (allowed.length > 0) {
    keys = keys.filter((key) => allowed.some((pattern) => matchesSecretPattern(key, pattern)));
  }
  if (denied.length > 0) {
    keys = keys.filter((key) => !denied.some((pattern) => matchesSecretPattern(key, pattern)));
  }
  const filtered: Record<string, string> = {};
  for (const key of keys) filtered[key] = env[key]!;
  return filtered;
}

function mergeEnv(...envs: Array<NodeJS.ProcessEnv | Record<string, string>>): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const env of envs) {
    for (const [key, value] of Object.entries(env)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const args = value.filter((item): item is string => typeof item === "string");
  return args.length === value.length ? args : undefined;
}

function resolveCommandCwd(
  configuredCwd: unknown,
  fallbackCwd: string,
  projectRoot?: string,
): string {
  const cwd = readString(configuredCwd);
  if (!cwd) return fallbackCwd;
  if (cwd.startsWith("/")) return cwd;
  if (cwd === "." || cwd.startsWith("./") || cwd.startsWith("../")) {
    return resolve(fallbackCwd, cwd);
  }
  if (projectRoot && cwd.startsWith(".orgops-data/")) {
    return resolve(projectRoot, cwd);
  }
  return resolve(fallbackCwd, cwd);
}

function normalizeCommand(
  config: WrapperCommandConfig | undefined,
  fallbackCwd: string,
  fallbackTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  projectRoot?: string,
  options?: { allowDisableTimeout?: boolean },
): NormalizedCommand | null {
  const command = readString(config?.command);
  if (!command) return null;
  const parse = readString(config?.parse);
  const configuredTimeout = Number(config?.timeoutMs);
  const timeoutMs =
    options?.allowDisableTimeout &&
    Number.isFinite(configuredTimeout) &&
    configuredTimeout === 0
      ? 0
      : readPositiveInt(config?.timeoutMs, fallbackTimeoutMs);
  return {
    command,
    args: readStringArray(config?.args),
    cwd: resolveCommandCwd(config?.cwd, fallbackCwd, projectRoot),
    timeoutMs,
    killGraceMs: Math.min(readPositiveInt(config?.killGraceMs, DEFAULT_KILL_GRACE_MS), MAX_KILL_GRACE_MS),
    env: readStringEnv(config?.env),
    parse: parse === "json-payloads" ? "json-payloads" : parse === "text" ? "text" : undefined,
  };
}

function describeTermination(result: Pick<CommandResult, "exitCode" | "signal" | "timedOut" | "killed">): string {
  if (result.exitCode === 0) return "completed successfully";
  if (result.timedOut) return `timed out and was terminated${result.signal ? ` (${result.signal})` : ""}`;
  if (result.signal) return `terminated by signal ${result.signal}`;
  if (result.killed) return "killed by runner";
  if (typeof result.exitCode === "number") return `exited with code ${result.exitCode}`;
  return "terminated unexpectedly";
}

function normalizeSidecar(
  config: Record<string, unknown>,
  index: number,
  fallbackCwd: string,
  projectRoot?: string,
): NormalizedSidecar | null {
  const command = normalizeCommand(config, fallbackCwd, DEFAULT_COMMAND_TIMEOUT_MS, projectRoot);
  if (!command) return null;
  const checkCommandValue = readString(config.checkCommand);
  const checkCommand = checkCommandValue
    ? normalizeCommand({ ...config, command: checkCommandValue }, fallbackCwd, 60_000, projectRoot)
    : undefined;
  return {
    ...command,
    name: readString(config.name) ?? `sidecar-${index + 1}`,
    checkCommand: checkCommand ?? undefined,
    restart: config.restart === false ? false : true,
    restartDelayMs: readPositiveInt(config.restartDelayMs, DEFAULT_SIDECAR_RESTART_DELAY_MS),
  };
}

function collectDescendantTargets(rootPid: number): { pgids: Set<number>; pids: Set<number> } {
  const pgids = new Set<number>();
  const pids = new Set<number>();
  if (process.platform === "win32" || !Number.isInteger(rootPid) || rootPid <= 0) {
    return { pgids, pids };
  }
  try {
    const raw = execFileSync("ps", ["-eo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const childrenByParent = new Map<number, Array<{ pid: number; pgid: number }>>();
    for (const line of raw.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 3) continue;
      const pid = Number(parts[0]);
      const ppid = Number(parts[1]);
      const pgid = Number(parts[2]);
      if (!Number.isInteger(pid) || !Number.isInteger(ppid) || !Number.isInteger(pgid)) continue;
      const list = childrenByParent.get(ppid);
      if (list) list.push({ pid, pgid });
      else childrenByParent.set(ppid, [{ pid, pgid }]);
    }
    const queue = [rootPid];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const child of childrenByParent.get(current) ?? []) {
        if (pids.has(child.pid)) continue;
        pids.add(child.pid);
        if (child.pgid > 0 && child.pgid !== rootPid) pgids.add(child.pgid);
        queue.push(child.pid);
      }
    }
  } catch {
    // Best-effort discovery for grandchildren spawned in separate sessions (setsid).
  }
  return { pgids, pids };
}

async function runCommand(
  commandConfig: NormalizedCommand,
  env: Record<string, string>,
  hooks?: {
    onSpawn?: (input: { pid: number | undefined }) => void;
    onStdout?: (chunk: Buffer | string) => void;
    onStderr?: (chunk: Buffer | string) => void;
  },
  options?: { strictProviderEnv?: boolean; abortSignal?: AbortSignal },
): Promise<CommandResult> {
  const mergedEnv = mergeEnv(process.env, env, commandConfig.env);
  if (options?.strictProviderEnv) {
    for (const key of PROVIDER_SECRET_ENV_KEYS) {
      if (!(key in env) && !(key in commandConfig.env)) {
        delete mergedEnv[key];
      }
    }
  }
  if (commandConfig.cwd) {
    mkdirSync(commandConfig.cwd, { recursive: true });
  }
  return new Promise((resolvePromise, rejectPromise) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let killRequested = false;
    let settled = false;
    let exitedCode: number | null = null;
    let exitedSignal: NodeJS.Signals | null = null;
    let forceKillTimeout: ReturnType<typeof setTimeout> | null = null;
    let closeGraceTimeout: ReturnType<typeof setTimeout> | null = null;
    const trackedDescendantPgids = new Set<number>();
    const trackedDescendantPids = new Set<number>();
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(commandConfig.command, commandConfig.args ?? [], {
      cwd: commandConfig.cwd,
      env: mergedEnv,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      detached: useProcessGroup,
    });
    trackProcessTree(child);
    const cleanupTimers = () => {
      if (timeout) clearTimeout(timeout);
      if (forceKillTimeout) clearTimeout(forceKillTimeout);
      if (closeGraceTimeout) clearTimeout(closeGraceTimeout);
      options?.abortSignal?.removeEventListener("abort", onAbort);
    };
    const settleResult = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const result: CommandResult = {
        exitCode,
        signal,
        timedOut,
        killed: killRequested || child.killed,
        terminationReason: describeTermination({
          exitCode,
          signal,
          timedOut,
          killed: killRequested || child.killed,
        }),
        stdout,
        stderr,
      };
      resolvePromise(result);
    };
    const snapshotDescendants = () => {
      if (!useProcessGroup || !child.pid) return;
      const { pgids, pids } = collectDescendantTargets(child.pid);
      for (const pgid of pgids) trackedDescendantPgids.add(pgid);
      for (const pid of pids) trackedDescendantPids.add(pid);
    };
    const killTargets = (signal: NodeJS.Signals) => {
      if (useProcessGroup) {
        for (const pgid of trackedDescendantPgids) {
          try {
            process.kill(-pgid, signal);
          } catch {
            // Process group may already have exited.
          }
        }
        if (child.pid) {
          try {
            process.kill(-child.pid, signal);
          } catch {
            // Fall back to direct child below.
          }
        }
        for (const pid of trackedDescendantPids) {
          try {
            process.kill(pid, signal);
          } catch {
            // Process may already have exited.
          }
        }
      }
      if (killWindowsProcessTree(child)) return;
      try {
        child.kill(signal);
      } catch {
        // Direct child may already have exited.
      }
    };
    const terminateChild = () => {
      if (killRequested || settled) return;
      killRequested = true;
      // Snapshot descendant sessions (e.g. tools launched via setsid) BEFORE SIGTERM reparents them.
      snapshotDescendants();
      killTargets("SIGTERM");
      forceKillTimeout = setTimeout(() => {
        if (settled) return;
        snapshotDescendants();
        killTargets("SIGKILL");
        // Guard against detached grandchildren keeping stdout/stderr pipes open after SIGKILL.
        closeGraceTimeout = setTimeout(() => {
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          settleResult(exitedCode, exitedSignal ?? "SIGKILL");
        }, 1000);
      }, commandConfig.killGraceMs);
    };
    const onAbort = () => {
      terminateChild();
    };
    if (options?.abortSignal) {
      if (options.abortSignal.aborted) {
        onAbort();
      } else {
        options.abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    hooks?.onSpawn?.({ pid: child.pid });
    const timeout =
      commandConfig.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminateChild();
          }, commandConfig.timeoutMs)
        : null;
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
      if (stdout.length > 1_000_000) stdout = stdout.slice(-1_000_000);
      hooks?.onStdout?.(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
      if (stderr.length > 1_000_000) stderr = stderr.slice(-1_000_000);
      hooks?.onStderr?.(chunk);
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      cleanupTimers();
      rejectPromise(error);
    });
    child.on("exit", (exitCode, signal) => {
      exitedCode = exitCode;
      exitedSignal = signal;
      // With a configured longer kill grace, the shell may exit on SIGTERM while the real
      // command is still shutting down; let the force-kill timer decide instead of the
      // short close grace below.
      const waitForKillGrace =
        commandConfig.killGraceMs > DEFAULT_KILL_GRACE_MS && forceKillTimeout !== null;
      if (killRequested && !settled && !closeGraceTimeout && !waitForKillGrace) {
        closeGraceTimeout = setTimeout(() => {
          if (settled) return;
          child.stdout?.destroy();
          child.stderr?.destroy();
          settleResult(exitedCode, exitedSignal);
        }, 500);
      }
    });
    child.on("close", (exitCode, signal) => {
      settleResult(exitCode, signal);
    });
  });
}

function sidecarKey(agentName: string, sidecar: NormalizedSidecar) {
  return `${agentName}:${sidecar.name}:${sidecar.cwd ?? ""}:${sidecar.command}`;
}

async function ensureSidecarStarted(
  ctx: {
    api: {
      apiFetch?: (path: string, init?: RequestInit) => Promise<Response>;
      emitEvent: (event: unknown) => Promise<void>;
      ensureLifecycleChannel?: (agentName: string) => Promise<string>;
    };
  },
  agentName: string,
  config: Pick<NormalizedWrappedConfig, "kind">,
  sidecar: NormalizedSidecar,
  env: Record<string, string>,
) {
  const key = sidecarKey(agentName, sidecar);
  const existing = sidecars.get(key);
  if (existing && !existing.stopping && existing.proc.exitCode === null && !existing.proc.killed) {
    return;
  }
  if (sidecar.checkCommand) {
    const check = await runCommand(sidecar.checkCommand, env, undefined, {
      strictProviderEnv: true,
    });
    if (check.exitCode === 0) {
      await ctx.api.emitEvent({
        type: "wrapper.sidecar.skipped",
        source: "system:runner:wrapper",
        payload: {
          targetAgentName: agentName,
          kind: config.kind,
          name: sidecar.name,
          reason: "check-command-passed",
        },
      });
      return;
    }
  }

  const sidecarEnv = mergeEnv(process.env, env, sidecar.env, {
    ORGOPS_WRAPPED_SIDECAR_NAME: sidecar.name,
  });
  for (const key of PROVIDER_SECRET_ENV_KEYS) {
    if (!(key in env) && !(key in sidecar.env)) {
      delete sidecarEnv[key];
    }
  }
  if (sidecar.cwd) {
    mkdirSync(sidecar.cwd, { recursive: true });
  }
  const child = spawn(sidecar.command, sidecar.args ?? [], {
    cwd: sidecar.cwd,
    env: sidecarEnv,
    shell: true,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  trackProcessTree(child);
  const entry: SidecarEntry = {
    proc: child,
    stopping: false,
    stdout: "",
    stderr: "",
    seq: 0,
  };
  sidecars.set(key, entry);
  const lifecycleChannelId = await ctx.api.ensureLifecycleChannel?.(agentName);
  if (ctx.api.apiFetch) {
    entry.processId = randomUUID();
    await ctx.api.apiFetch("/api/processes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: entry.processId,
        agentName,
        channelId: lifecycleChannelId,
        cmd: sidecar.command,
        cwd: sidecar.cwd,
        pid: child.pid,
        state: "RUNNING",
        startedAt: Date.now(),
        executionMode: "ASYNC",
      }),
    });
  }
  await ctx.api.emitEvent({
    type: "wrapper.sidecar.started",
    source: "system:runner:wrapper",
    payload: {
      targetAgentName: agentName,
      kind: config.kind,
      name: sidecar.name,
      command: sidecar.command,
      cwd: sidecar.cwd,
      pid: child.pid,
      processId: entry.processId,
      restart: sidecar.restart,
    },
  });
  const recordOutput = (stream: "STDOUT" | "STDERR", chunk: Buffer | string) => {
    if (!ctx.api.apiFetch || !entry.processId) return;
    entry.seq += 1;
    void ctx.api.apiFetch(`/api/processes/${entry.processId}/output`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: randomUUID(),
        seq: entry.seq,
        stream,
        text: String(chunk),
        ts: Date.now(),
        source: "system:runner:wrapper",
        status: "DELIVERED",
      }),
    }).catch(() => {
      // The process row may have been removed during agent deletion.
    });
  };
  child.stdout?.on("data", (chunk) => {
    entry.stdout += String(chunk);
    if (entry.stdout.length > 20_000) entry.stdout = entry.stdout.slice(-20_000);
    recordOutput("STDOUT", chunk);
  });
  child.stderr?.on("data", (chunk) => {
    entry.stderr += String(chunk);
    if (entry.stderr.length > 20_000) entry.stderr = entry.stderr.slice(-20_000);
    recordOutput("STDERR", chunk);
  });
  child.on("error", (error) => {
    if (sidecars.get(key) === entry) sidecars.delete(key);
    void ctx.api.emitEvent({
      type: "wrapper.sidecar.failed",
      source: "system:runner:wrapper",
      payload: {
        targetAgentName: agentName,
        kind: config.kind,
        name: sidecar.name,
        error: error instanceof Error ? error.message : String(error),
      },
    });
  });
  child.on("exit", (exitCode, signal) => {
    if (sidecars.get(key) !== entry) return;
    if (ctx.api.apiFetch && entry.processId) {
      void ctx.api.apiFetch(`/api/processes/${entry.processId}/exit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          exitCode,
          state: signal ? "TERMINATED" : "EXITED",
          endedAt: Date.now(),
          source: "system:runner:wrapper",
        status: "DELIVERED",
        }),
      }).catch(() => {
        // The process row may have been removed during agent deletion.
      });
    }
    void ctx.api.emitEvent({
      type: "wrapper.sidecar.exited",
      source: "system:runner:wrapper",
      payload: {
        targetAgentName: agentName,
        kind: config.kind,
        name: sidecar.name,
        exitCode,
        signal,
        stopped: entry.stopping,
        stdout: entry.stdout.slice(-4000),
        stderr: entry.stderr.slice(-4000),
      },
    });
    if (!entry.stopping && sidecar.restart) {
      entry.restartTimer = setTimeout(() => {
        if (sidecars.get(key) !== entry || entry.stopping) return;
        sidecars.delete(key);
        void ensureSidecarStarted(ctx, agentName, config, sidecar, env);
      }, sidecar.restartDelayMs);
    } else {
      sidecars.delete(key);
    }
  });
}

// A sidecar runs through a shell, so on Windows the shell's children must be ended with it.
function stopSidecarProcess(proc: ChildProcess) {
  if (killWindowsProcessTree(proc)) return;
  proc.kill("SIGTERM");
}

export async function stopWrappedAgentSidecars(agentName: string) {
  let stopped = 0;
  for (const [key, entry] of sidecars) {
    if (!key.startsWith(`${agentName}:`)) continue;
    entry.stopping = true;
    if (entry.restartTimer) clearTimeout(entry.restartTimer);
    sidecars.delete(key);
    if (entry.proc.exitCode === null && !entry.proc.killed) {
      stopSidecarProcess(entry.proc);
      stopped += 1;
    }
  }
  return stopped;
}

export async function stopAllWrappedSidecars() {
  let stopped = 0;
  for (const entry of sidecars.values()) {
    entry.stopping = true;
    if (entry.restartTimer) clearTimeout(entry.restartTimer);
    if (entry.proc.exitCode === null && !entry.proc.killed) {
      stopSidecarProcess(entry.proc);
      stopped += 1;
    }
  }
  sidecars.clear();
  return { stopped };
}

function safeSourceDirName(repo: string) {
  return repo.replace(/[^a-zA-Z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "") || "source";
}

export function sourceCheckoutPath(
  workspacePath: string,
  source: WrapperSourceConfig | undefined,
) {
  const explicit = readString(source?.path);
  if (explicit) return explicit.startsWith("/") ? explicit : resolve(workspacePath, explicit);
  const repo = readString(source?.repo);
  if (!repo) return undefined;
  return join(workspacePath, "wrapped-sources", safeSourceDirName(repo));
}

function githubCloneUrl(repo: string) {
  if (repo.startsWith("http://") || repo.startsWith("https://") || repo.startsWith("git@")) {
    return repo;
  }
  return `https://github.com/${repo}.git`;
}

async function ensureSourceCheckout(
  workspacePath: string,
  config: NormalizedWrappedConfig,
  baseEnv: Record<string, string>,
) {
  const source = config.source;
  const sourceType = readString(source?.type);
  const repo = readString(source?.repo);
  if (sourceType !== "github" || !repo) return undefined;
  const targetDir = sourceCheckoutPath(workspacePath, source);
  if (!targetDir) return undefined;
  mkdirSync(resolve(targetDir, ".."), { recursive: true });
  const ref = readString(source?.ref);
  if (!existsSync(targetDir)) {
    const cloneCommand = [
      "clone",
      ...(ref ? ["--branch", ref] : []),
      "--depth",
      "1",
      githubCloneUrl(repo),
      targetDir,
    ];
    const result = await runCommand(
      {
        command: "git",
        args: cloneCommand,
        cwd: workspacePath,
        timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
        killGraceMs: DEFAULT_KILL_GRACE_MS,
        env: {},
      },
      baseEnv,
    );
    if (result.exitCode !== 0) {
      throw new Error(`Source checkout failed: ${result.stderr || result.stdout}`.slice(0, 1000));
    }
  } else if (source?.updateOnStart === true) {
    const fetchOrPull = ref
      ? ["fetch", "--depth", "1", "origin", ref]
      : ["pull", "--ff-only"];
    const result = await runCommand(
      {
        command: "git",
        args: fetchOrPull,
        cwd: targetDir,
        timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
        killGraceMs: DEFAULT_KILL_GRACE_MS,
        env: {},
      },
      baseEnv,
    );
    if (result.exitCode !== 0) {
      throw new Error(`Source update failed: ${result.stderr || result.stdout}`.slice(0, 1000));
    }
    if (ref) {
      const checkout = await runCommand(
        {
          command: "git",
          args: ["checkout", "FETCH_HEAD"],
          cwd: targetDir,
          timeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
          killGraceMs: DEFAULT_KILL_GRACE_MS,
          env: {},
        },
        baseEnv,
      );
      if (checkout.exitCode !== 0) {
        throw new Error(
          `Source update failed: ${checkout.stderr || checkout.stdout}`.slice(0, 1000),
        );
      }
    }
  }
  return targetDir;
}

function extractPayloadTexts(value: unknown): string {
  const record = asRecord(value);
  const payloads = Array.isArray(record.payloads) ? record.payloads : [];
  const text = payloads
    .map((payload) => asRecord(payload).text)
    .filter((text): text is string => typeof text === "string" && text.trim().length > 0)
    .join("\n\n")
    .trim();
  if (text) return text;
  return record.result ? extractPayloadTexts(record.result) : "";
}

function firstCompleteJsonObjects(output: string): string[] {
  const objects: string[] = [];
  for (let start = output.indexOf("{"); start >= 0; start = output.indexOf("{", start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < output.length; index += 1) {
      const char = output[index];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = inString;
        continue;
      }
      if (char === "\"") {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (char === "{") depth += 1;
      if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          objects.push(output.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return objects;
}

function extractPayloadTextsFromJsonOutput(output: string): string {
  const trimmed = output.trim();
  for (const candidate of firstCompleteJsonObjects(trimmed)) {
    try {
      const parsed = JSON.parse(candidate);
      const text = extractPayloadTexts(parsed);
      if (text) return text;
    } catch {
      // Try the next complete JSON-looking object.
    }
  }
  return "";
}

export function parseWrappedRuntimeOutput(
  stdout: string,
  stderr: string,
  parseMode?: "text" | "json-payloads",
) {
  const combined = `${stdout}\n${stderr}`.trim();
  if (!combined) return "";
  if (parseMode === "text") return stdout.trim() || combined;
  const stdoutText = extractPayloadTextsFromJsonOutput(stdout);
  if (stdoutText) return stdoutText;
  const combinedText = extractPayloadTextsFromJsonOutput(combined);
  if (combinedText) return combinedText;
  return stdout.trim() || combined;
}

export const commandWrapperHarness: WrapperHarness = {
  name: "command",
  canHandle: (config) => config.harness === "command" || config.harness === "cli",
  ensureReady: async ({ ctx, agent, config }) => {
    const secretsEnv = filterWrappedSecretsEnv(
      await ctx.api.getPackageSecretsEnv(agent.name),
      config,
    );
    const baseEnv: Record<string, string> = {
      ...secretsEnv,
      ORGOPS_PROJECT_ROOT: ctx.projectRoot,
      ORGOPS_WRAPPED_AGENT_NAME: agent.name,
      ORGOPS_WRAPPED_KIND: config.kind,
      ORGOPS_WRAPPED_WORKSPACE_PATH: agent.workspacePath,
      ...(ctx.runtimeAuth?.apiBaseUrl ? { ORGOPS_API_URL: ctx.runtimeAuth.apiBaseUrl } : {}),
      ...(ctx.runtimeAuth?.runnerToken ? { ORGOPS_RUNNER_TOKEN: ctx.runtimeAuth.runnerToken } : {}),
    };
    const sourceDir = await ensureSourceCheckout(agent.workspacePath, config, baseEnv);
    if (sourceDir) baseEnv.ORGOPS_WRAPPED_SOURCE_DIR = sourceDir;
    const setupCwd = sourceDir ?? agent.workspacePath;
    const checkCommand = normalizeCommand(
      config.setup?.checkCommand
        ? { ...config.setup, command: config.setup.checkCommand }
        : undefined,
      setupCwd,
      60_000,
      ctx.projectRoot,
    );
    if (checkCommand) {
      const check = await runCommand(checkCommand, baseEnv);
      if (check.exitCode === 0) {
        await emitWrapperEvent(ctx, agent, "wrapper.setup.skipped", {
          kind: config.kind,
          harness: commandWrapperHarness.name,
          reason: "check-command-passed",
        });
      } else {
        const setupCommand = normalizeCommand(config.setup, setupCwd, DEFAULT_COMMAND_TIMEOUT_MS, ctx.projectRoot);
        if (setupCommand) {
          await emitWrapperEvent(ctx, agent, "wrapper.setup.started", {
            kind: config.kind,
            harness: commandWrapperHarness.name,
            command: setupCommand.command,
          });
          const result = await runCommand(setupCommand, baseEnv, undefined, {
            strictProviderEnv: true,
          });
          if (result.exitCode !== 0) {
            await emitWrapperEvent(ctx, agent, "wrapper.setup.failed", {
              kind: config.kind,
              harness: commandWrapperHarness.name,
              exitCode: result.exitCode,
              cwd: setupCommand.cwd,
              command: setupCommand.command,
              stderr: result.stderr.slice(-4000),
              stdout: result.stdout.slice(-4000),
            });
            throw new Error(
              `Wrapped setup failed for ${agent.name} (cwd=${setupCommand.cwd}, command=${JSON.stringify(
                setupCommand.command,
              )}): ${result.stderr || result.stdout}`,
            );
          }
          await emitWrapperEvent(ctx, agent, "wrapper.setup.completed", {
            kind: config.kind,
            harness: commandWrapperHarness.name,
            stdout: result.stdout.slice(-4000),
          });
        }
      }
    } else {
      const setupCommand = normalizeCommand(config.setup, setupCwd, DEFAULT_COMMAND_TIMEOUT_MS, ctx.projectRoot);
      if (!setupCommand) {
        await emitWrapperEvent(ctx, agent, "wrapper.setup.skipped", {
          kind: config.kind,
          harness: commandWrapperHarness.name,
          reason: "no-setup-command",
        });
      } else {
        await emitWrapperEvent(ctx, agent, "wrapper.setup.started", {
          kind: config.kind,
          harness: commandWrapperHarness.name,
          command: setupCommand.command,
        });
        const result = await runCommand(setupCommand, baseEnv, undefined, {
          strictProviderEnv: true,
        });
        if (result.exitCode !== 0) {
          await emitWrapperEvent(ctx, agent, "wrapper.setup.failed", {
            kind: config.kind,
            harness: commandWrapperHarness.name,
            exitCode: result.exitCode,
            cwd: setupCommand.cwd,
            command: setupCommand.command,
            stderr: result.stderr.slice(-4000),
            stdout: result.stdout.slice(-4000),
          });
          throw new Error(
            `Wrapped setup failed for ${agent.name} (cwd=${setupCommand.cwd}, command=${JSON.stringify(
              setupCommand.command,
            )}): ${result.stderr || result.stdout}`,
          );
        }
        await emitWrapperEvent(ctx, agent, "wrapper.setup.completed", {
          kind: config.kind,
          harness: commandWrapperHarness.name,
          stdout: result.stdout.slice(-4000),
        });
      }
    }
    for (let index = 0; index < config.sidecars.length; index += 1) {
      const sidecar = normalizeSidecar(asRecord(config.sidecars[index]), index, setupCwd, ctx.projectRoot);
      if (!sidecar) continue;
      await ensureSidecarStarted(ctx, agent.name, config, sidecar, baseEnv);
    }
  },
  runTurn: async (input: WrapperHarnessTurnInput) => {
    const { ctx, agent, config, channelId, triggerEvent, message, sessionId } = input;
    const sourceDir = sourceCheckoutPath(agent.workspacePath, config.source);
    const runtimeCwd = sourceDir && existsSync(sourceDir) ? sourceDir : agent.workspacePath;
    const runtime = normalizeCommand(
      config.runtime,
      runtimeCwd,
      DEFAULT_RUNTIME_COMMAND_TIMEOUT_MS,
      ctx.projectRoot,
      { allowDisableTimeout: true },
    );
    if (!runtime) {
      throw new Error(`Wrapped agent ${agent.name} is missing wrappedConfig.runtime.command.`);
    }
    const secretsEnv = filterWrappedSecretsEnv(
      await ctx.api.getPackageSecretsEnv(agent.name, channelId),
      config,
    );
    const runtimeProcessId = ctx.api.apiFetch ? randomUUID() : undefined;
    let runtimeOutputSeq = 0;
    const streamRuntimeOutput = (stream: "STDOUT" | "STDERR", chunk: Buffer | string) => {
      if (!ctx.api.apiFetch || !runtimeProcessId) return;
      runtimeOutputSeq += 1;
      void ctx.api
        .apiFetch(`/api/processes/${runtimeProcessId}/output`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: randomUUID(),
            seq: runtimeOutputSeq,
            stream,
            text: String(chunk),
            ts: Date.now(),
            source: "system:process-runner",
            status: "DELIVERED",
          }),
        })
        .catch(() => {
          // Process rows can disappear if operator clears runtime tables.
        });
    };
    if (ctx.api.apiFetch && runtimeProcessId) {
      await ctx.api.apiFetch("/api/processes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: runtimeProcessId,
          agentName: agent.name,
          channelId,
          cmd: runtime.command,
          cwd: runtime.cwd,
          state: "RUNNING",
          startedAt: Date.now(),
          executionMode: "SYNC",
        }),
      });
    }
    const maxInlineMessageBytes = readPositiveInt(
      process.env.ORGOPS_WRAPPED_MAX_INLINE_MESSAGE_BYTES,
      DEFAULT_WRAPPED_MAX_INLINE_MESSAGE_BYTES,
    );
    const inputDir = join(agent.workspacePath, ".orgops-wrapped-inputs");
    mkdirSync(inputDir, { recursive: true });
    const safeTriggerId = triggerEvent.id.replace(/[^a-zA-Z0-9._-]/g, "-");
    const messageFilePath = join(inputDir, `${safeTriggerId}-${randomUUID()}.txt`);
    const rawAttachments =
      triggerEvent.payload &&
      typeof triggerEvent.payload === "object" &&
      !Array.isArray(triggerEvent.payload) &&
      Array.isArray((triggerEvent.payload as { attachments?: unknown }).attachments)
        ? ((triggerEvent.payload as { attachments: Array<Record<string, unknown>> }).attachments)
        : [];
    const attachmentsSummary = rawAttachments.map((entry) => {
      const fileId = typeof entry.fileId === "string" ? entry.fileId : "";
      const apiBase = ctx.runtimeAuth?.apiBaseUrl?.replace(/\/+$/, "") ?? "";
      return {
        fileId,
        name: typeof entry.name === "string" ? entry.name : fileId,
        mime: typeof entry.mime === "string" ? entry.mime : undefined,
        size: typeof entry.size === "number" ? entry.size : undefined,
        ...(apiBase && fileId ? { downloadUrl: `${apiBase}/api/files/${encodeURIComponent(fileId)}` } : {}),
      };
    });
    const fullTurnMessage =
      attachmentsSummary.length > 0
        ? `${message}\n\n[Attachments (${attachmentsSummary.length}) — fetch with x-orgops-runner-token: ${JSON.stringify(attachmentsSummary)}]`
        : message;
    writeFileSync(messageFilePath, fullTurnMessage, "utf8");
    const messageByteLength = Buffer.byteLength(fullTurnMessage, "utf8");
    const messageTooLargeForEnv = messageByteLength > maxInlineMessageBytes;
    const inlineMessageValue = messageTooLargeForEnv
      ? `[Message too large for environment variable (${messageByteLength} bytes); read full input from ORGOPS_WRAPPED_MESSAGE_FILE: ${messageFilePath}]`
      : fullTurnMessage;
    let result: CommandResult | null = null;
    try {
      result = await runCommand(
        runtime,
        {
          ...secretsEnv,
          ORGOPS_PROJECT_ROOT: ctx.projectRoot,
          ORGOPS_WRAPPED_AGENT_NAME: agent.name,
          ORGOPS_WRAPPED_KIND: config.kind,
          ORGOPS_WRAPPED_WORKSPACE_PATH: agent.workspacePath,
          ORGOPS_WRAPPED_CHANNEL_ID: channelId,
          ORGOPS_WRAPPED_SESSION_ID: sessionId,
          ORGOPS_WRAPPED_MESSAGE: inlineMessageValue,
          ORGOPS_WRAPPED_MESSAGE_FILE: messageFilePath,
          ...(attachmentsSummary.length > 0
            ? { ORGOPS_WRAPPED_ATTACHMENTS_JSON: JSON.stringify(attachmentsSummary) }
            : {}),
          ...(messageTooLargeForEnv ? { ORGOPS_WRAPPED_MESSAGE_TRUNCATED: "1" } : {}),
          ORGOPS_WRAPPED_TRIGGER_EVENT_ID: triggerEvent.id,
          ...(ctx.runtimeAuth?.apiBaseUrl ? { ORGOPS_API_URL: ctx.runtimeAuth.apiBaseUrl } : {}),
          ...(ctx.runtimeAuth?.runnerToken ? { ORGOPS_RUNNER_TOKEN: ctx.runtimeAuth.runnerToken } : {}),
          ...(sourceDir ? { ORGOPS_WRAPPED_SOURCE_DIR: sourceDir } : {}),
        },
        {
          onStdout: (chunk) => streamRuntimeOutput("STDOUT", chunk),
          onStderr: (chunk) => streamRuntimeOutput("STDERR", chunk),
        },
        { strictProviderEnv: true, abortSignal: input.abortSignal },
      );
    } finally {
      try {
        rmSync(messageFilePath, { force: true });
      } catch {
        // Ignore cleanup errors for temporary wrapped input files.
      }
      if (ctx.api.apiFetch && runtimeProcessId) {
        await ctx.api
          .apiFetch(`/api/processes/${runtimeProcessId}/exit`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              exitCode: result?.exitCode ?? null,
              signal: result?.signal ?? null,
              timedOut: result?.timedOut === true,
              terminationReason: result?.terminationReason,
              state:
                result === null || input.abortSignal?.aborted || result.killed
                  ? "TERMINATED"
                  : result.exitCode === 0
                    ? "EXITED"
                    : "FAILED",
              endedAt: Date.now(),
              source: "system:process-runner",
              status: "DELIVERED",
            }),
          })
          .catch(() => {
            // Process rows can disappear if operator clears runtime tables.
          });
      }
    }
    if (input.abortSignal?.aborted) {
      throw input.abortSignal.reason instanceof Error
        ? input.abortSignal.reason
        : new Error(`Wrapped runtime cancelled for ${agent.name}.`);
    }
    if (!result) {
      throw new Error(`Wrapped runtime terminated unexpectedly for ${agent.name}.`);
    }
    if (result.exitCode !== 0) {
      const output = result.stderr || result.stdout;
      const reason = output || result.terminationReason || describeTermination(result);
      throw Object.assign(
        new Error(`Wrapped runtime failed for ${agent.name}: ${reason}`),
        {
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          killed: result.killed,
          terminationReason: result.terminationReason,
          stdout: result.stdout,
          stderr: result.stderr,
        },
      );
    }
    return {
      text: parseWrappedRuntimeOutput(result.stdout, result.stderr, runtime.parse),
      raw: {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      },
    };
  },
};
