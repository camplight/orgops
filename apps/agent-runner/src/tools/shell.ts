import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { matchesWildcardPattern, type AgentShellEnvPolicy } from "@orgops/schemas";
import type { ExecuteContext, ToolDef } from "./types";
import { resolveAgentPath } from "./path-access";
import { getShellLaunch } from "./shell-launch";

const envSchema = z.record(z.string(), z.string()).optional();
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 45_000;
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_KILL_GRACE_MS = 5_000;
const DEFAULT_WAKE_ON_OUTPUT_DEBOUNCE_MS = 3_000;
const MIN_WAKE_ON_OUTPUT_DEBOUNCE_MS = 250;
const MAX_WAKE_ON_OUTPUT_DEBOUNCE_MS = 60_000;
const PROVIDER_SECRET_ENV_KEYS = [
  "OPENAI_API_KEY",
  "OPENAI_SUBSCRIPTION_ACCESS_TOKEN",
  "OPENAI_SUBSCRIPTION_ID",
  "OPENAI_SUBSCRIPTION_EXPIRES_AT",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENROUTER_API_KEY",
  "MISTRAL_API_KEY",
  "LIQUID_API_KEY",
  "LIQUID_BASE_URL",
  "OPENAI_COMPATIBLE_API_KEY",
  "OPENAI_COMPATIBLE_BASE_URL",
  "GOOGLE_API_KEY",
  "GEMINI_API_KEY",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;
const RUNNER_INTERNAL_SECRET_ENV_KEYS = [
  "ORGOPS_ADMIN_PASS",
  "ORGOPS_SECRET_ENCRYPTION_KEY",
  "ORGOPS_MASTER_KEY",
  "ORGOPS_SESSION_SECRET",
] as const;
// Subscription OAuth tokens are injected by OrgOps for LLM/wrapper runtimes only and must never
// leak into agent shell_run processes via /api/secrets/env unless explicitly allowlisted by policy.
const SUBSCRIPTION_INTERNAL_ENV_KEYS = [
  "OPENAI_SUBSCRIPTION_ACCESS_TOKEN",
  "OPENAI_SUBSCRIPTION_ID",
  "OPENAI_SUBSCRIPTION_EXPIRES_AT",
  "CLAUDE_CODE_OAUTH_TOKEN",
] as const;
const BASE_SHELL_ENV_KEYS = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "TEMP",
  "TMP",
  "PWD",
  "SHLVL",
  "NODE_ENV",
  "ORGOPS_API_URL",
  "ORGOPS_AGENT_NAME",
  "ORGOPS_AGENT_WORKSPACE",
  "ORGOPS_CHANNEL_ID",
]);

export function buildShellEnv(input: {
  processEnv: NodeJS.ProcessEnv;
  agentEnv: Record<string, string>;
  injectionEnv: Record<string, string>;
  explicitEnv: Record<string, string>;
  policy?: AgentShellEnvPolicy | null;
}): Record<string, string> {
  const policy = input.policy ?? null;
  const allowedPatterns = Array.isArray(policy?.allowedKeys) ? policy.allowedKeys : [];
  const deniedPatterns = Array.isArray(policy?.deniedKeys) ? policy.deniedKeys : [];
  const inheritProcessEnv = policy?.inheritProcessEnv !== false;

  const isExplicitlyAllowed = (key: string) =>
    allowedPatterns.length > 0 && allowedPatterns.some((pattern) => matchesWildcardPattern(key, pattern));
  const isExplicitlyDenied = (key: string) =>
    deniedPatterns.length > 0 && deniedPatterns.some((pattern) => matchesWildcardPattern(key, pattern));

  const mergedEnv: Record<string, string> = {};
  if (inheritProcessEnv) {
    for (const [key, value] of Object.entries(input.processEnv)) {
      if (value === undefined) continue;
      if (allowedPatterns.length > 0 && !BASE_SHELL_ENV_KEYS.has(key) && !isExplicitlyAllowed(key)) {
        continue;
      }
      mergedEnv[key] = value;
    }
  } else {
    for (const [key, value] of Object.entries(input.processEnv)) {
      if (value === undefined) continue;
      if (BASE_SHELL_ENV_KEYS.has(key) || isExplicitlyAllowed(key)) {
        mergedEnv[key] = value;
      }
    }
  }

  for (const [key, value] of Object.entries(input.agentEnv)) {
    mergedEnv[key] = value;
  }

  for (const [key, value] of Object.entries(input.injectionEnv)) {
    if (allowedPatterns.length > 0 && !isExplicitlyAllowed(key)) continue;
    mergedEnv[key] = value;
  }

  for (const [key, value] of Object.entries(input.explicitEnv)) {
    mergedEnv[key] = value;
  }

  // Strip provider & runner internal keys unless explicitly allowed by policy or passed via injection/input env.
  for (const key of [...PROVIDER_SECRET_ENV_KEYS, ...RUNNER_INTERNAL_SECRET_ENV_KEYS]) {
    const allowedByPolicy = isExplicitlyAllowed(key);
    const passedByInjection =
      key in input.injectionEnv && (allowedPatterns.length === 0 || allowedByPolicy);
    const passedExplicitly = key in input.explicitEnv;
    if (!allowedByPolicy && !passedByInjection && !passedExplicitly) {
      delete mergedEnv[key];
    }
  }

  // Always strip subscription OAuth tokens from shell_run (even when present in injectionEnv)
  // unless explicitly allowlisted by shellEnvPolicy.allowedKeys or passed explicitly.
  for (const key of SUBSCRIPTION_INTERNAL_ENV_KEYS) {
    const allowedByPolicy = isExplicitlyAllowed(key);
    const passedExplicitly = key in input.explicitEnv;
    if (!allowedByPolicy && !passedExplicitly) {
      delete mergedEnv[key];
    }
  }

  // Explicit deniedKeys always win.
  if (deniedPatterns.length > 0) {
    for (const key of Object.keys(mergedEnv)) {
      if (isExplicitlyDenied(key)) {
        delete mergedEnv[key];
      }
    }
  }

  return mergedEnv;
}
const shellRunSchema = z.object({
  cmd: z.string().min(1),
  cwd: z.string().optional(),
  env: envSchema,
  timeoutMs: z
    .number()
    .int()
    .min(MIN_TIMEOUT_MS)
    .max(MAX_TIMEOUT_MS)
    .optional(),
});
const shellStartSchema = z.object({
  cmd: z.string().min(1),
  cwd: z.string().optional(),
  env: envSchema,
  wakeOnOutput: z.boolean().optional(),
  wakeDebounceMs: z
    .number()
    .int()
    .min(MIN_WAKE_ON_OUTPUT_DEBOUNCE_MS)
    .max(MAX_WAKE_ON_OUTPUT_DEBOUNCE_MS)
    .optional(),
});
const processRefSchema = z.object({ processId: z.string().min(1) });

export const shellToolDefs: ToolDef[] = [
  [
    "shell_run",
    "Run a shell command synchronously with timeout. This run is always recorded in the processes UI as SYNC.",
    shellRunSchema,
  ],
  [
    "shell_start",
    "Start a long-running shell command asynchronously (appears in processes UI as ASYNC). By default stdout/stderr is recorded for shell_tail and the Processes UI without broadcasting process.output events to the channel, and only process.exited wakes you; set wakeOnOutput: true (optionally wakeDebounceMs, default 3000) for watchers/daemons whose output should broadcast and wake you.",
    shellStartSchema,
  ],
  ["shell_stop", "Stop a tracked shell process by processId.", processRefSchema],
  ["shell_status", "Check whether a tracked shell process is still running.", processRefSchema],
  ["shell_tail", "Fetch recorded output rows for a tracked shell process.", processRefSchema],
];

function formatZodIssues(error: z.ZodError) {
  return error.issues
    .slice(0, 6)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

function parseToolArgs<T>(
  tool: string,
  schema: z.ZodType<T>,
  args: Record<string, unknown>,
): { ok: true; data: T } | { ok: false; error: string } {
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    return {
      ok: false,
      error: `Invalid arguments for ${tool}: ${formatZodIssues(parsed.error)}`,
    };
  }
  return { ok: true, data: parsed.data };
}

const processes = new Map<
  string,
  {
    proc: ReturnType<typeof spawn>;
    seq: number;
    finalized: Promise<void>;
  }
>();

const PROCESS_EVENT_SOURCE = "system:process-runner";
// Each phase of a shutdown (SIGTERM, then SIGKILL) runs for all processes at once, so the whole
// shutdown fits in the runner's 4 s exit deadline.
const PROCESS_SHUTDOWN_TIMEOUT_MS = 1500;
/** How long a cancelled turn's processes get to exit after SIGTERM before SIGKILL. */
export const TURN_CANCEL_KILL_GRACE_MS = 2000;
// Each command runs as its own process group, so signals reach the processes it started too.
const USE_PROCESS_GROUPS = process.platform !== "win32";
// Process groups by process id. A group outlives its shell when the shell exits or dies first
// (`npm run dev` dying while node keeps serving), so it is tracked until it is gone.
const processGroups = new Map<string, number>();
const GROUP_POLL_MS = 25;

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function forgetGroupIfGone(processId: string) {
  const pgid = processGroups.get(processId);
  if (pgid !== undefined && !groupAlive(pgid)) processGroups.delete(processId);
}

function signalTree(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): boolean {
  if (USE_PROCESS_GROUPS && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {
      // The group is gone or was never created; fall back to the direct child.
    }
  }
  return child.kill(signal);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFinalization(
  finalized: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  const timeout = sleep(timeoutMs).then(() => false);
  const complete = finalized.then(() => true);
  return Promise.race([complete, timeout]);
}

async function waitForGroupExit(pgid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) return false;
    await sleep(GROUP_POLL_MS);
  }
  return true;
}

async function signalAndWaitForExit(
  processId: string,
  signal: NodeJS.Signals,
  timeoutMs: number,
): Promise<boolean> {
  const entry = processes.get(processId);
  if (!entry) return true;
  if (entry.proc.exitCode !== null || entry.proc.signalCode !== null) {
    return waitForFinalization(entry.finalized, timeoutMs);
  }
  try {
    signalTree(entry.proc, signal);
  } catch {
    // Process may already be gone.
  }
  return waitForFinalization(entry.finalized, timeoutMs);
}

type StopOutcome = "gone" | "terminated" | "killed" | "survived";

async function stopGroup(processId: string, pgid: number, graceMs: number): Promise<StopOutcome> {
  if (!groupAlive(pgid)) {
    processGroups.delete(processId);
    return "gone";
  }
  let outcome: StopOutcome = "survived";
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      process.kill(-pgid, signal);
    } catch {
      // Already gone.
    }
    if (await waitForGroupExit(pgid, graceMs)) {
      outcome = signal === "SIGTERM" ? "terminated" : "killed";
      break;
    }
  }
  if (outcome !== "survived") processGroups.delete(processId);
  // Let the shell's exit report land before the caller moves on (a cancelled turn ends after it).
  const entry = processes.get(processId);
  if (entry) await waitForFinalization(entry.finalized, graceMs);
  return outcome;
}

async function stopTracked(processId: string, graceMs: number): Promise<StopOutcome> {
  const pgid = processGroups.get(processId);
  if (pgid !== undefined) return stopGroup(processId, pgid, graceMs);
  if (!processes.has(processId)) return "gone";
  if (await signalAndWaitForExit(processId, "SIGTERM", graceMs)) return "terminated";
  return (await signalAndWaitForExit(processId, "SIGKILL", graceMs)) ? "killed" : "survived";
}

/**
 * Stops a tracked process and the processes it started: SIGTERM, then SIGKILL after `graceMs`.
 * Works on the whole process group, also after its shell already exited.
 */
export async function stopProcessTree(
  processId: string,
  graceMs = TURN_CANCEL_KILL_GRACE_MS,
): Promise<void> {
  await stopTracked(processId, graceMs);
}

export async function stopAllRunningProcesses(
  timeoutMs = PROCESS_SHUTDOWN_TIMEOUT_MS,
): Promise<{ processCount: number; terminated: number; killed: number }> {
  const snapshot = [...new Set([...processes.keys(), ...processGroups.keys()])];
  const outcomes = await Promise.all(snapshot.map((processId) => stopTracked(processId, timeoutMs)));
  return {
    processCount: snapshot.length,
    terminated: outcomes.filter((outcome) => outcome === "terminated").length,
    killed: outcomes.filter((outcome) => outcome === "killed").length,
  };
}

function spawnTrackedProcess(
  ctx: ExecuteContext,
  input: {
    cmd: string;
    cwd: string;
    env: Record<string, string>;
    executionMode: "SYNC" | "ASYNC";
    wakeOnOutput?: boolean;
    wakeDebounceMs?: number;
  },
) {
  const processId = randomUUID();
  const shell = getShellLaunch(input.cmd);
  // shell_run returns the output in its tool result, so its lifecycle events are history only.
  // Recording them as delivered keeps them from waking the agent for another turn, including
  // after a runner restart. shell_start exits still wake the agent; stdout/stderr only wakes
  // when wakeOnOutput: true is explicitly opted in (with debounce coalescing).
  const deliveredStatus = input.executionMode === "SYNC" ? { status: "DELIVERED" as const } : {};
  const wakeOnOutput = input.executionMode === "ASYNC" && Boolean(input.wakeOnOutput);
  const wakeDebounceMs = input.wakeDebounceMs ?? DEFAULT_WAKE_ON_OUTPUT_DEBOUNCE_MS;
  let lastWakeAt = 0;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let lastSuppressedChunk: { stream: "STDOUT" | "STDERR"; text: string } | null = null;
  const mergedEnv = buildShellEnv({
    processEnv: process.env,
    agentEnv: {
      ORGOPS_AGENT_NAME: ctx.agent.name,
      ORGOPS_AGENT_WORKSPACE: resolveAgentPath(ctx.agent, ctx.agent.workspacePath, ctx.extraAllowedRoots ?? []),
      // Lets tools such as connected-app helpers attribute their work to the turn's chat.
      ...(ctx.channelId ? { ORGOPS_CHANNEL_ID: ctx.channelId } : {}),
    },
    injectionEnv: ctx.injectionEnv,
    explicitEnv: input.env,
    policy: ctx.agent.shellEnvPolicy,
  });
  const child = spawn(shell.command, shell.args, {
    cwd: input.cwd,
    env: mergedEnv,
    stdio: ["ignore", "pipe", "pipe"],
    detached: USE_PROCESS_GROUPS,
  });

  let finalize = () => {};
  const finalized = new Promise<void>((resolve) => {
    finalize = resolve;
  });
  processes.set(processId, { proc: child, seq: 0, finalized });
  if (USE_PROCESS_GROUPS && child.pid) processGroups.set(processId, child.pid);
  // Stopping the turn stops what it started; processes from earlier turns keep running.
  ctx.onTurnCancel?.(() => stopProcessTree(processId));
  const registrationPromise = (async () => {
    await ctx.apiFetch("/api/processes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        id: processId,
        agentName: ctx.agent.name,
        channelId: ctx.channelId,
        cmd: input.cmd,
        cwd: input.cwd,
        pid: child.pid,
        state: "RUNNING",
        startedAt: Date.now(),
        executionMode: input.executionMode,
      }),
    });
    await ctx.emitEvent({
      type: "process.started",
      payload: {
        processId,
        cmd: input.cmd,
        executionMode: input.executionMode,
        ownerAgentName: ctx.agent.name,
        targetAgentName: ctx.agent.name,
      },
      source: PROCESS_EVENT_SOURCE,
      channelId: ctx.channelId,
      ...deliveredStatus,
    });
  })();

  const postOutputChunk = async (
    stream: "STDOUT" | "STDERR",
    text: string,
    shouldWake: boolean,
  ) => {
    const entry = processes.get(processId);
    if (!entry) return;
    entry.seq += 1;
    try {
      await ctx.apiFetch(`/api/processes/${processId}/output`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          id: randomUUID(),
          seq: entry.seq,
          stream,
          text,
          ts: Date.now(),
          source: PROCESS_EVENT_SOURCE,
          emitEvent: shouldWake,
          ...(shouldWake ? {} : { status: "DELIVERED" as const }),
        }),
      });
    } catch (error) {
      console.warn(
        `runner.shell.output_report_failed process=${processId} stream=${stream}`,
        error,
      );
    }
  };

  const handleChunk = async (stream: "STDOUT" | "STDERR", chunk: Buffer) => {
    const text = chunk.toString("utf-8");
    if (!wakeOnOutput) {
      await postOutputChunk(stream, text, false);
      return;
    }

    const now = Date.now();
    if (now - lastWakeAt >= wakeDebounceMs) {
      lastWakeAt = now;
      lastSuppressedChunk = null;
      if (wakeTimer) {
        clearTimeout(wakeTimer);
        wakeTimer = null;
      }
      await postOutputChunk(stream, text, true);
      return;
    }

    // Within debounce window: persist immediately for UI/shell_tail as DELIVERED,
    // and schedule one trailing wake once the burst settles.
    await postOutputChunk(stream, text, false);
    lastSuppressedChunk = { stream, text };
    if (!wakeTimer) {
      const delay = Math.max(50, wakeDebounceMs - (now - lastWakeAt));
      wakeTimer = setTimeout(() => {
        wakeTimer = null;
        const trailing = lastSuppressedChunk;
        lastSuppressedChunk = null;
        if (!trailing || !processes.has(processId)) return;
        lastWakeAt = Date.now();
        void ctx.emitEvent({
          type: "process.output",
          payload: {
            processId,
            stream: trailing.stream,
            text: trailing.text,
            coalesced: true,
            ownerAgentName: ctx.agent.name,
            targetAgentName: ctx.agent.name,
          },
          source: PROCESS_EVENT_SOURCE,
          channelId: ctx.channelId,
        });
      }, delay);
      wakeTimer.unref?.();
    }
  };

  child.stdout?.on("data", (chunk) => void handleChunk("STDOUT", chunk));
  child.stderr?.on("data", (chunk) => void handleChunk("STDERR", chunk));
  child.on("exit", async (code, signal) => {
    if (wakeTimer) {
      clearTimeout(wakeTimer);
      wakeTimer = null;
    }
    lastSuppressedChunk = null;
    const exitState = signal ? "TERMINATED" : "EXITED";
    try {
      await registrationPromise;
      await ctx.apiFetch(`/api/processes/${processId}/exit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          exitCode: code ?? null,
          state: exitState,
          endedAt: Date.now(),
          source: PROCESS_EVENT_SOURCE,
          ...deliveredStatus,
        }),
      });
    } catch (error) {
      console.warn(`runner.shell.exit_report_failed process=${processId}`, error);
    } finally {
      processes.delete(processId);
      // Keep tracking the group while processes the shell started still run.
      forgetGroupIfGone(processId);
      finalize();
    }
  });

  const ready = registrationPromise.catch((error) => {
    try {
      signalTree(child, "SIGKILL");
    } catch {
      // no-op
    }
    processes.delete(processId);
    finalize();
    throw error;
  });
  return { processId, child, ready };
}

export async function execute(
  ctx: ExecuteContext,
  tool: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  if (tool === "shell_start") {
    const parsedResult = parseToolArgs(tool, shellStartSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const parsed = parsedResult.data;
    const requestedCwd = parsed.cwd ?? ctx.agent.workspacePath;
    const cwd = resolveAgentPath(
      ctx.agent,
      requestedCwd,
      ctx.extraAllowedRoots ?? [],
    );
    const env = parsed.env ?? {};
    const started = spawnTrackedProcess(ctx, {
      cmd: parsed.cmd,
      cwd,
      env,
      executionMode: "ASYNC",
      wakeOnOutput: parsed.wakeOnOutput,
      wakeDebounceMs: parsed.wakeDebounceMs,
    });
    await started.ready;
    return {
      processId: started.processId,
      pid: started.child.pid ?? null,
      wakeOnOutput: Boolean(parsed.wakeOnOutput),
    };
  }

  if (tool === "shell_stop") {
    const parsedResult = parseToolArgs(tool, processRefSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const processId = parsedResult.data.processId;
    const entry = processes.get(processId);
    if (!entry) return { error: "Process not found" };
    try {
      signalTree(entry.proc, "SIGTERM");
    } catch {
      // no-op
    }
    return { ok: true };
  }

  if (tool === "shell_status") {
    const parsedResult = parseToolArgs(tool, processRefSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const processId = parsedResult.data.processId;
    const entry = processes.get(processId);
    const running = Boolean(
      entry && entry.proc.exitCode === null && entry.proc.signalCode === null,
    );
    if (entry && !running) {
      processes.delete(processId);
    }
    return { running, pid: entry?.proc.pid };
  }

  if (tool === "shell_tail") {
    const parsedResult = parseToolArgs(tool, processRefSchema, args);
    if (!parsedResult.ok) return { error: parsedResult.error };
    const processId = parsedResult.data.processId;
    const res = await ctx.apiFetch(`/api/processes/${processId}/output`);
    return res.json();
  }

  if (tool !== "shell_run") {
    return { error: `Unknown shell tool: ${tool}` };
  }

  const parsedResult = parseToolArgs(tool, shellRunSchema, args);
  if (!parsedResult.ok) {
    return {
      stdout: "",
      stderr: parsedResult.error,
      exitCode: 2,
    };
  }
  const parsed = parsedResult.data;
  const requestedCwd = parsed.cwd ?? ctx.agent.workspacePath;
  const timeoutMs = parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cwd = resolveAgentPath(
    ctx.agent,
    requestedCwd,
    ctx.extraAllowedRoots ?? [],
  );
  const env = parsed.env ?? {};
  const { child, ready } = spawnTrackedProcess(ctx, {
    cmd: parsed.cmd,
    cwd,
    env,
    executionMode: "SYNC",
  });

  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;
  let bufferExceeded = false;
  let timeoutKillFailed = false;
  let timeoutKillError: string | null = null;
  let killGraceTimer: NodeJS.Timeout | undefined;
  let resolveKillGraceResult:
    | ((value: {
        code: number | null;
        signal: NodeJS.Signals | null;
        error?: Error;
        forcedTimeout?: boolean;
      }) => void)
    | undefined;
  const timeoutKillGraceMs = Number.isFinite(
    Number(process.env.ORGOPS_SHELL_TIMEOUT_KILL_GRACE_MS),
  )
    ? Math.max(0, Math.floor(Number(process.env.ORGOPS_SHELL_TIMEOUT_KILL_GRACE_MS)))
    : DEFAULT_TIMEOUT_KILL_GRACE_MS;
  const onData = (
    chunk: Buffer | string,
    targetChunks: Buffer[],
    currentBytes: number,
  ): number => {
    const normalized = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (currentBytes >= DEFAULT_MAX_BUFFER) return currentBytes;
    const remaining = DEFAULT_MAX_BUFFER - currentBytes;
    if (normalized.length <= remaining) {
      targetChunks.push(normalized);
      return currentBytes + normalized.length;
    }
    targetChunks.push(normalized.subarray(0, remaining));
    bufferExceeded = true;
    signalTree(child, "SIGKILL");
    return DEFAULT_MAX_BUFFER;
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdoutBytes = onData(chunk, stdoutChunks, stdoutBytes);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderrBytes = onData(chunk, stderrChunks, stderrBytes);
  });

  type ShellRunOutcome = {
    code: number | null;
    signal: NodeJS.Signals | null;
    error?: Error;
    forcedTimeout?: boolean;
  };

  const killGracePromise = new Promise<ShellRunOutcome>((resolve) => {
    resolveKillGraceResult = resolve;
  });

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      const killSent = signalTree(child, "SIGKILL");
      timeoutKillFailed = !killSent;
      if (!killSent) {
        timeoutKillError =
          "SIGKILL delivery returned false; process may already be gone or not killable.";
      }
    } catch (error) {
      timeoutKillFailed = true;
      timeoutKillError = String(error);
    }
    if (timeoutKillGraceMs <= 0) {
      resolveKillGraceResult?.({
        code: null,
        signal: null,
        forcedTimeout: true,
      });
      return;
    }
    killGraceTimer = setTimeout(() => {
      resolveKillGraceResult?.({
        code: null,
        signal: null,
        forcedTimeout: true,
      });
    }, timeoutKillGraceMs);
  }, timeoutMs);
  const closePromise = new Promise<ShellRunOutcome>((resolve) => {
    let settled = false;
    const settle = (value: {
      code: number | null;
      signal: NodeJS.Signals | null;
      error?: Error;
    }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    child.once("error", (error) => settle({ code: null, signal: null, error }));
    child.once("close", (code, signal) => settle({ code, signal }));
  });
  await ready;
  const result = await Promise.race([closePromise, killGracePromise]);
  clearTimeout(timer);
  if (killGraceTimer) clearTimeout(killGraceTimer);
  const stdout = Buffer.concat(stdoutChunks).toString("utf-8");
  const stderr = Buffer.concat(stderrChunks).toString("utf-8");
  if (result.error) {
    return {
      stdout,
      stderr: [stderr, String(result.error)].filter(Boolean).join("\n"),
      exitCode: 1,
    };
  }
  // The turn's cancellation stopped the command (see onTurnCancel in spawnTrackedProcess).
  if (ctx.abortSignal?.aborted) {
    return {
      stdout,
      stderr: `${stderr}\nCommand stopped because the turn was cancelled.`,
      exitCode: 130,
    };
  }
  if (timedOut || result.forcedTimeout) {
    const timeoutDetails =
      timeoutKillFailed && timeoutKillError
        ? `\nTimeout kill details: ${timeoutKillError}`
        : timeoutKillFailed
          ? "\nTimeout kill details: SIGKILL delivery failed."
          : "";
    const graceDetails =
      result.forcedTimeout && timeoutKillGraceMs > 0
        ? `\nProcess did not close within ${timeoutKillGraceMs}ms kill grace window.`
        : "";
    return {
      stdout,
      stderr:
        stderr +
        `\nCommand timed out after ${timeoutMs}ms. If this is expected to run long, use shell_start.` +
        timeoutDetails +
        graceDetails,
      exitCode: 124,
    };
  }
  if (bufferExceeded) {
    return {
      stdout,
      stderr:
        stderr +
        `\nCommand output exceeded ${DEFAULT_MAX_BUFFER} bytes and was terminated.`,
      exitCode: 1,
    };
  }
  return {
    stdout,
    stderr,
    exitCode: result.code ?? 0,
  };
}
