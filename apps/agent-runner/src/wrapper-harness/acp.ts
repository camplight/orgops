import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { asRecord, readPositiveInt, readString, readStringEnv } from "./config";
import { emitWrapperEvent } from "./events";
import type {
  NormalizedWrappedConfig,
  WrapperHarness,
  WrapperHarnessReadyInput,
  WrapperHarnessTurnInput,
  WrapperHarnessTurnResult,
} from "./types";

const DEFAULT_ACP_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_ACP_TURN_TIMEOUT_MS = 30 * 60 * 1000;
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
};

type JsonRpcNotification = {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export type AcpContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string }
  | { type: "resource_link"; uri: string; name?: string; mimeType?: string };

export type AcpPermissionPolicy = "auto-approve" | "allow-safe" | "deny";

type PendingRpcCall = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

type AcpConnection = {
  agentName: string;
  configKey: string;
  proc: ChildProcess;
  cwd: string;
  nextId: number;
  stdoutBuffer: string;
  stderrTail: string;
  pending: Map<number, PendingRpcCall>;
  sessions: Map<string, string>; // orgops sessionId -> acp sessionId
  initialized: boolean;
  closed: boolean;
  permissionPolicy: AcpPermissionPolicy;
  allowedToolKinds: Set<string>;
  onNotification?: (notification: JsonRpcNotification) => void;
  onPermissionDecision?: (info: {
    toolKind?: string;
    title?: string;
    decision: string;
    optionId?: string;
  }) => void;
};

const activeConnections = new Map<string, AcpConnection>();

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*")}$`);
}

function filterSecretsEnv(
  env: Record<string, string>,
  config: Pick<NormalizedWrappedConfig, "secrets">,
): Record<string, string> {
  const allowed = Array.isArray(config.secrets?.allowedKeys)
    ? (config.secrets?.allowedKeys as string[])
    : [];
  const denied = Array.isArray(config.secrets?.deniedKeys)
    ? (config.secrets?.deniedKeys as string[])
    : [];
  let keys = Object.keys(env);
  if (allowed.length > 0) {
    keys = keys.filter((k) =>
      allowed.some((p) => (p.includes("*") ? wildcardToRegex(p).test(k) : k === p)),
    );
  }
  if (denied.length > 0) {
    keys = keys.filter(
      (k) => !denied.some((p) => (p.includes("*") ? wildcardToRegex(p).test(k) : k === p)),
    );
  }
  const out: Record<string, string> = {};
  for (const k of keys) out[k] = env[k]!;
  return out;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function parsePermissionPolicy(raw: unknown): AcpPermissionPolicy {
  const normalized = readString(raw)?.toLowerCase();
  if (normalized === "auto-approve" || normalized === "allow-all") return "auto-approve";
  if (normalized === "deny" || normalized === "deny-all") return "deny";
  return "allow-safe";
}

function resolveAcpRuntime(input: WrapperHarnessReadyInput) {
  const runtime = asRecord(input.config.runtime);
  const acpRaw = asRecord(input.config.raw.acp);
  const command = readString(runtime.command) ?? readString(acpRaw.command);
  if (!command) {
    throw new Error(`ACP wrapped agent "${input.agent.name}" requires runtime.command.`);
  }
  const args =
    runtime.args !== undefined ? readStringArray(runtime.args) : readStringArray(acpRaw.args);
  const rawCwd = readString(runtime.cwd) ?? readString(acpRaw.cwd);
  const cwd = rawCwd ? resolve(input.agent.workspacePath, rawCwd) : input.agent.workspacePath;
  const timeoutMs = readPositiveInt(
    runtime.timeoutMs ?? acpRaw.timeoutMs,
    DEFAULT_ACP_TURN_TIMEOUT_MS,
  );
  const initTimeoutMs = readPositiveInt(acpRaw.initTimeoutMs, DEFAULT_ACP_INIT_TIMEOUT_MS);
  const env = { ...readStringEnv(acpRaw.env), ...readStringEnv(runtime.env) };
  const permissionPolicy = parsePermissionPolicy(acpRaw.permissionPolicy);
  const allowedToolKinds = new Set(
    readStringArray(acpRaw.allowedToolKinds).map((k) => k.toLowerCase()),
  );
  const mcpServers = Array.isArray(acpRaw.mcpServers) ? acpRaw.mcpServers : [];
  const mode = readString(acpRaw.mode);
  const model = readString(acpRaw.model);

  return {
    command,
    args,
    cwd,
    timeoutMs,
    initTimeoutMs,
    env,
    permissionPolicy,
    allowedToolKinds,
    mcpServers,
    mode,
    model,
  };
}

function sendJsonRpc(conn: AcpConnection, payload: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse) {
  if (conn.closed || !conn.proc.stdin || conn.proc.stdin.destroyed) {
    throw new Error(`ACP process for "${conn.agentName}" is not writable.`);
  }
  conn.proc.stdin.write(`${JSON.stringify(payload)}\n`);
}

function callJsonRpc<T = unknown>(
  conn: AcpConnection,
  method: string,
  params: unknown,
  timeoutMs: number,
  abortSignal?: AbortSignal,
): Promise<T> {
  if (conn.closed) {
    return Promise.reject(new Error(`ACP process for "${conn.agentName}" is closed.`));
  }
  const id = conn.nextId++;
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            conn.pending.delete(id);
            rejectPromise(new Error(`ACP RPC "${method}" timed out after ${timeoutMs}ms`));
          }, timeoutMs)
        : null;

    const onAbort = () => {
      const pending = conn.pending.get(id);
      if (!pending) return;
      conn.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      rejectPromise(
        abortSignal?.reason instanceof Error
          ? abortSignal.reason
          : new Error(`ACP RPC "${method}" aborted`),
      );
    };

    if (abortSignal) {
      if (abortSignal.aborted) {
        if (timer) clearTimeout(timer);
        rejectPromise(
          abortSignal.reason instanceof Error
            ? abortSignal.reason
            : new Error(`ACP RPC "${method}" aborted`),
        );
        return;
      }
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    conn.pending.set(id, {
      method,
      timer,
      resolve: (value) => {
        if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
        resolvePromise(value as T);
      },
      reject: (err) => {
        if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    });

    try {
      sendJsonRpc(conn, { jsonrpc: "2.0", id, method, params });
    } catch (err) {
      conn.pending.delete(id);
      if (timer) clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      rejectPromise(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function decidePermission(
  conn: AcpConnection,
  params: Record<string, unknown>,
): { outcome: Record<string, unknown>; decision: string; optionId?: string; toolKind?: string; title?: string } {
  const toolCall = asRecord(params.toolCall);
  const toolKind = (readString(toolCall.kind) ?? "").toLowerCase();
  const title = readString(toolCall.title) ?? readString(toolCall.name);
  const options = Array.isArray(params.options)
    ? params.options.map((o) => asRecord(o))
    : [];

  const allowOption =
    options.find((o) => readString(o.kind) === "allow_once") ??
    options.find((o) => readString(o.kind) === "allow_always") ??
    options.find((o) => (readString(o.name) ?? "").toLowerCase().includes("allow"));
  const rejectOption =
    options.find((o) => readString(o.kind) === "reject_once") ??
    options.find((o) => readString(o.kind) === "reject_always") ??
    options.find((o) => (readString(o.name) ?? "").toLowerCase().includes("reject"));

  const safeKinds = new Set(["read", "search", "fetch", "think", "other", ""]);
  let allow = false;
  if (conn.permissionPolicy === "auto-approve") {
    allow = true;
  } else if (conn.permissionPolicy === "allow-safe") {
    allow = safeKinds.has(toolKind) || (toolKind !== "" && conn.allowedToolKinds.has(toolKind));
  }

  if (allow && allowOption && readString(allowOption.optionId)) {
    const optionId = readString(allowOption.optionId)!;
    return {
      outcome: { outcome: "selected", optionId },
      decision: "approved",
      optionId,
      toolKind: toolKind || undefined,
      title,
    };
  }

  if (!allow && rejectOption && readString(rejectOption.optionId)) {
    const optionId = readString(rejectOption.optionId)!;
    return {
      outcome: { outcome: "selected", optionId },
      decision: "denied",
      optionId,
      toolKind: toolKind || undefined,
      title,
    };
  }

  return {
    outcome: { outcome: "cancelled" },
    decision: allow ? "no-allow-option" : "cancelled",
    toolKind: toolKind || undefined,
    title,
  };
}

function handleIncomingMessage(conn: AcpConnection, rawLine: string) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(trimmed);
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    parsed = value as Record<string, unknown>;
  } catch {
    return;
  }

  // Response to one of our outgoing requests
  if (parsed.id !== undefined && !parsed.method) {
    const id = Number(parsed.id);
    const pending = conn.pending.get(id);
    if (!pending) return;
    conn.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    if (parsed.error) {
      const errObj = asRecord(parsed.error);
      const message = readString(errObj.message) ?? "ACP JSON-RPC error";
      pending.reject(new Error(`ACP "${pending.method}" error (${String(errObj.code ?? -1)}): ${message}`));
    } else {
      pending.resolve(parsed.result);
    }
    return;
  }

  // Bidirectional request from the ACP agent to client (has both id and method)
  if (parsed.id !== undefined && typeof parsed.method === "string") {
    const method = parsed.method;
    const reqId = parsed.id as number | string;
    if (method === "session/request_permission") {
      const params = asRecord(parsed.params);
      const result = decidePermission(conn, params);
      conn.onPermissionDecision?.({
        toolKind: result.toolKind,
        title: result.title,
        decision: result.decision,
        optionId: result.optionId,
      });
      try {
        sendJsonRpc(conn, {
          jsonrpc: "2.0",
          id: reqId,
          result: { outcome: result.outcome },
        });
      } catch {
        // Process already closed.
      }
      return;
    }

    // Unsupported client capability method -> standard JSON-RPC -32601
    try {
      sendJsonRpc(conn, {
        jsonrpc: "2.0",
        id: reqId,
        error: { code: -32601, message: `OrgOps ACP client does not implement method "${method}"` },
      });
    } catch {
      // Ignore write error on closing process.
    }
    return;
  }

  // Notification from the ACP agent
  if (typeof parsed.method === "string") {
    conn.onNotification?.({
      jsonrpc: "2.0",
      method: parsed.method,
      params: parsed.params,
    });
  }
}

export function buildAcpPromptBlocks(input: WrapperHarnessTurnInput): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = [{ type: "text", text: input.message }];

  const seen = new Set<string>();
  for (const event of input.events) {
    const payload = asRecord(event.payload);
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    for (const raw of attachments) {
      const att = asRecord(raw);
      const tempPath = readString(att.tempPath);
      if (!tempPath || seen.has(tempPath)) continue;
      seen.add(tempPath);
      const mimeType = readString(att.mime) ?? readString(att.mimeType) ?? "application/octet-stream";
      const name = readString(att.name);
      if (
        mimeType.startsWith("image/") &&
        existsSync(tempPath)
      ) {
        try {
          const bytes = readFileSync(tempPath);
          if (bytes.byteLength <= MAX_INLINE_IMAGE_BYTES) {
            blocks.push({
              type: "image",
              mimeType,
              data: bytes.toString("base64"),
            });
            continue;
          }
        } catch {
          // Fall through to resource_link
        }
      }
      blocks.push({
        type: "resource_link",
        uri: `file://${tempPath}`,
        ...(name ? { name } : {}),
        mimeType,
      });
    }
  }

  return blocks;
}

async function ensureAcpConnection(input: WrapperHarnessReadyInput): Promise<AcpConnection> {
  const runtime = resolveAcpRuntime(input);
  const packageSecrets = await input.ctx.api.getPackageSecretsEnv(input.agent.name);
  const filteredSecrets = filterSecretsEnv(packageSecrets, input.config);
  const secretsFingerprint = createHash("sha256")
    .update(
      JSON.stringify(
        Object.entries(filteredSecrets).sort(([a], [b]) => a.localeCompare(b)),
      ),
    )
    .digest("hex");
  const configKey = JSON.stringify({
    command: runtime.command,
    args: runtime.args,
    cwd: runtime.cwd,
    env: runtime.env,
    permissionPolicy: runtime.permissionPolicy,
    secretsFingerprint,
  });

  const existing = activeConnections.get(input.agent.name);
  if (existing && !existing.closed && existing.configKey === configKey) {
    return existing;
  }
  if (existing) {
    await stopAcpAgent(input.agent.name);
  }

  mkdirSync(runtime.cwd, { recursive: true });
  const childEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) childEnv[k] = v;
  }
  Object.assign(childEnv, filteredSecrets, runtime.env, {
    ORGOPS_AGENT_NAME: input.agent.name,
    ORGOPS_WORKSPACE_PATH: input.agent.workspacePath,
    ...(input.ctx.runtimeAuth?.apiBaseUrl
      ? { ORGOPS_API_URL: input.ctx.runtimeAuth.apiBaseUrl }
      : {}),
    ...(input.ctx.runtimeAuth?.runnerToken
      ? { ORGOPS_RUNNER_TOKEN: input.ctx.runtimeAuth.runnerToken }
      : {}),
  });

  const proc = spawn(runtime.command, runtime.args, {
    cwd: runtime.cwd,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const conn: AcpConnection = {
    agentName: input.agent.name,
    configKey,
    proc,
    cwd: runtime.cwd,
    nextId: 1,
    stdoutBuffer: "",
    stderrTail: "",
    pending: new Map(),
    sessions: new Map(),
    initialized: false,
    closed: false,
    permissionPolicy: runtime.permissionPolicy,
    allowedToolKinds: runtime.allowedToolKinds,
  };

  proc.stdout?.on("data", (chunk: Buffer | string) => {
    conn.stdoutBuffer += String(chunk);
    let idx = conn.stdoutBuffer.indexOf("\n");
    while (idx !== -1) {
      const line = conn.stdoutBuffer.slice(0, idx);
      conn.stdoutBuffer = conn.stdoutBuffer.slice(idx + 1);
      handleIncomingMessage(conn, line);
      idx = conn.stdoutBuffer.indexOf("\n");
    }
  });

  proc.stderr?.on("data", (chunk: Buffer | string) => {
    conn.stderrTail += String(chunk);
    if (conn.stderrTail.length > 16_000) {
      conn.stderrTail = conn.stderrTail.slice(-16_000);
    }
  });

  const failAllPending = (reason: string) => {
    conn.closed = true;
    if (activeConnections.get(input.agent.name) === conn) {
      activeConnections.delete(input.agent.name);
    }
    for (const [id, pending] of conn.pending.entries()) {
      conn.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  };

  proc.on("error", (err) => {
    failAllPending(`ACP process error for "${input.agent.name}": ${err.message}`);
  });
  proc.on("close", (code, signal) => {
    failAllPending(
      `ACP process for "${input.agent.name}" exited (code=${String(code)}, signal=${String(signal)})${
        conn.stderrTail.trim() ? `: ${conn.stderrTail.trim().slice(-500)}` : ""
      }`,
    );
  });

  activeConnections.set(input.agent.name, conn);

  await callJsonRpc(
    conn,
    "initialize",
    {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: {
        name: "orgops-agent-runner",
        version: "1.0.0",
      },
    },
    runtime.initTimeoutMs,
  );
  conn.initialized = true;

  await emitWrapperEvent(input.ctx, input.agent, "wrapper.lifecycle.ready", {
    kind: input.config.kind,
    harness: "acp",
    pid: proc.pid,
    text: `ACP runtime initialized for ${input.agent.name}.`,
  });

  return conn;
}

/** How long stopping waits for an ACP process to exit; all agents stop at once within it. */
const ACP_STOP_WAIT_MS = 1000;

export async function stopAcpAgent(agentName: string): Promise<boolean> {
  const conn = activeConnections.get(agentName);
  if (!conn) return false;
  activeConnections.delete(agentName);
  conn.closed = true;
  for (const [id, pending] of conn.pending.entries()) {
    conn.pending.delete(id);
    if (pending.timer) clearTimeout(pending.timer);
    pending.reject(new Error(`ACP agent "${agentName}" stopped`));
  }
  const exited =
    conn.proc.exitCode !== null || conn.proc.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => conn.proc.once("exit", () => resolve()));
  try {
    conn.proc.stdin?.end();
    conn.proc.kill("SIGTERM");
  } catch {
    // Already exited.
  }
  // Wait until the process is gone: until then Windows keeps its working directory locked.
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    exited,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ACP_STOP_WAIT_MS);
    }),
  ]);
  clearTimeout(timer);
  return true;
}

export async function stopAllAcpAgents(): Promise<number> {
  const stopped = await Promise.all([...activeConnections.keys()].map(stopAcpAgent));
  return stopped.filter(Boolean).length;
}

async function reportAcpUsageIfPresent(
  input: WrapperHarnessTurnInput,
  promptResult: Record<string, unknown>,
) {
  if (!input.ctx.api.apiFetch) return;
  const usage = asRecord(promptResult.usage ?? asRecord(promptResult._meta).usage);
  const inputTokens =
    typeof usage.inputTokens === "number"
      ? usage.inputTokens
      : typeof usage.input_tokens === "number"
        ? usage.input_tokens
        : undefined;
  const outputTokens =
    typeof usage.outputTokens === "number"
      ? usage.outputTokens
      : typeof usage.output_tokens === "number"
        ? usage.output_tokens
        : undefined;
  if (inputTokens === undefined && outputTokens === undefined) return;
  const cachedInputTokens =
    typeof usage.cachedReadTokens === "number"
      ? usage.cachedReadTokens
      : typeof usage.cached_input_tokens === "number"
        ? usage.cached_input_tokens
        : 0;
  const modelId =
    readString(usage.modelId) ??
    readString(asRecord(input.config.raw.acp).model) ??
    `acp:${input.config.kind}`;
  try {
    await input.ctx.api.apiFetch("/api/billing/usage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentName: input.agent.name,
        channelId: input.channelId,
        triggerEventId: input.triggerEvent.id,
        modelId,
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cachedInputTokens,
      }),
    });
  } catch {
    // Best-effort billing reporting.
  }
}

export const acpWrapperHarness: WrapperHarness = {
  name: "acp",
  canHandle(config) {
    const harness = config.harness.trim().toLowerCase();
    return harness === "acp" || harness === "acp-stdio";
  },
  async ensureReady(input) {
    await ensureAcpConnection(input);
  },
  async runTurn(input): Promise<WrapperHarnessTurnResult> {
    const runtime = resolveAcpRuntime(input);
    const conn = await ensureAcpConnection(input);

    let acpSessionId = conn.sessions.get(input.sessionId);
    if (!acpSessionId) {
      const created = asRecord(
        await callJsonRpc(
          conn,
          "session/new",
          {
            cwd: runtime.cwd,
            mcpServers: runtime.mcpServers,
          },
          runtime.initTimeoutMs,
          input.abortSignal,
        ),
      );
      acpSessionId = readString(created.sessionId);
      if (!acpSessionId) {
        throw new Error(`ACP session/new for "${input.agent.name}" did not return sessionId.`);
      }
      conn.sessions.set(input.sessionId, acpSessionId);

      if (runtime.mode) {
        try {
          await callJsonRpc(
            conn,
            "session/set_mode",
            { sessionId: acpSessionId, modeId: runtime.mode },
            runtime.initTimeoutMs,
            input.abortSignal,
          );
        } catch {
          // Optional capability on agent.
        }
      }
      if (runtime.model) {
        try {
          await callJsonRpc(
            conn,
            "session/set_model",
            { sessionId: acpSessionId, modelId: runtime.model },
            runtime.initTimeoutMs,
            input.abortSignal,
          );
        } catch {
          // Optional capability on agent.
        }
      }
    }

    const messageChunks: string[] = [];
    const updates: unknown[] = [];

    conn.onPermissionDecision = (info) => {
      void emitWrapperEvent(
        input.ctx,
        input.agent,
        "wrapper.acp.permission",
        {
          kind: input.config.kind,
          harness: "acp",
          sessionId: input.sessionId,
          acpSessionId,
          ...info,
        },
        input.channelId,
      ).catch(() => undefined);
    };

    conn.onNotification = (notification) => {
      if (notification.method !== "session/update") return;
      const params = asRecord(notification.params);
      const updateSessionId = readString(params.sessionId);
      if (updateSessionId && updateSessionId !== acpSessionId) return;
      const update = asRecord(params.update);
      updates.push(update);
      const kind = readString(update.sessionUpdate) ?? readString(update.type) ?? "";

      if (kind === "agent_message_chunk") {
        const content = asRecord(update.content);
        const text =
          typeof content.text === "string"
            ? content.text
            : typeof update.text === "string"
              ? update.text
              : "";
        if (text) messageChunks.push(text);
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        void emitWrapperEvent(
          input.ctx,
          input.agent,
          "wrapper.acp.tool_update",
          {
            kind: input.config.kind,
            harness: "acp",
            sessionId: input.sessionId,
            acpSessionId,
            toolCallId: readString(update.toolCallId),
            title: readString(update.title),
            status: readString(update.status),
          },
          input.channelId,
        ).catch(() => undefined);
      }
    };

    const onAbort = () => {
      if (!conn.closed && acpSessionId) {
        try {
          sendJsonRpc(conn, {
            jsonrpc: "2.0",
            method: "session/cancel",
            params: { sessionId: acpSessionId },
          });
        } catch {
          // Ignore write errors if already closing.
        }
      }
    };

    if (input.abortSignal) {
      if (input.abortSignal.aborted) {
        onAbort();
        throw input.abortSignal.reason instanceof Error
          ? input.abortSignal.reason
          : new Error("ACP turn cancelled");
      }
      input.abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      const promptBlocks = buildAcpPromptBlocks(input);
      const result = asRecord(
        await callJsonRpc(
          conn,
          "session/prompt",
          {
            sessionId: acpSessionId,
            prompt: promptBlocks,
          },
          runtime.timeoutMs,
          input.abortSignal,
        ),
      );

      await reportAcpUsageIfPresent(input, result);

      const finalText =
        messageChunks.join("").trim() ||
        readString(result.text) ||
        readString(asRecord(result.message).text) ||
        "";

      return {
        text: finalText,
        raw: {
          acpSessionId,
          stopReason: readString(result.stopReason),
          updatesCount: updates.length,
          result,
        },
      };
    } finally {
      if (input.abortSignal) {
        input.abortSignal.removeEventListener("abort", onAbort);
      }
      conn.onNotification = undefined;
      conn.onPermissionDecision = undefined;
    }
  },
};
