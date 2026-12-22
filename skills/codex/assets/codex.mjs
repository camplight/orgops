// Glue between the OrgOps command harness and OpenAI Codex CLI (`codex`):
// keeps one Codex thread per OrgOps session (`codex exec` / `codex exec resume`),
// streams live tool/progress events into the OrgOps channel, redacts secrets,
// and prints only the clean final reply.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { constants, homedir } from "node:os";
import { join } from "node:path";

// Keep the prompt out of child env so tools/subprocesses cannot accidentally leak it.
const { ORGOPS_WRAPPED_MESSAGE: envMessage, ...childEnv } = process.env;

function loadMessage() {
  const file = process.env.ORGOPS_WRAPPED_MESSAGE_FILE;
  if (file && (process.env.ORGOPS_WRAPPED_MESSAGE_TRUNCATED === "1" || !envMessage)) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      // Fall back to inline env message if temp file is unavailable.
    }
  }
  return envMessage ?? "";
}

const apiBaseUrl = (process.env.ORGOPS_API_URL || "").replace(/\/+$/, "");
const runnerToken = process.env.ORGOPS_RUNNER_TOKEN || "";
const channelId = process.env.ORGOPS_WRAPPED_CHANNEL_ID || "";
const agentName = process.env.ORGOPS_WRAPPED_AGENT_NAME || "Codex";
const triggerEventId = process.env.ORGOPS_WRAPPED_TRIGGER_EVENT_ID || "";
const sessionKey = process.env.ORGOPS_WRAPPED_SESSION_ID || "";
const workspaceDir = process.env.ORGOPS_WRAPPED_WORKSPACE_PATH || process.cwd();
const stateless = process.env.CODEX_STATELESS === "1";
const canEmitOrgOpsEvents = Boolean(apiBaseUrl && runnerToken && channelId);
const progressPrefix = process.env.CODEX_PROGRESS_PREFIX ?? "⏳ Codex";
const extraArgs = process.argv.slice(2);

// Collect secret env values so we never echo credentials into channel trace events.
const secretValues = [];
for (const [key, value] of Object.entries(process.env)) {
  if (!value || value.length < 8) continue;
  if (/(?:KEY|TOKEN|SECRET|PASSWORD|PASS|PRIVATE)/i.test(key)) {
    secretValues.push(value);
  }
}

function redactSecrets(input) {
  if (typeof input !== "string" || !input) return "";
  let text = input
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi, "$1[REDACTED]")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|key_[A-Za-z0-9_-]{16,})\b/g, "[REDACTED]");
  for (const secret of secretValues) {
    if (text.includes(secret)) {
      text = text.split(secret).join("[REDACTED]");
    }
  }
  return text;
}

function compact(value, max = 500) {
  if (value == null) return "";
  let text = typeof value === "string" ? value : JSON.stringify(value);
  text = redactSecrets(text).replace(/\s+/g, " ").trim();
  if (text.length > max) text = text.slice(0, max - 1) + "…";
  return text;
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      if (typeof part.text === "string") return part.text;
      if (typeof part.content === "string") return part.content;
      return "";
    })
    .join("");
}

function sessionFilePath() {
  if (!sessionKey || stateless) return "";
  const hash = createHash("sha256").update(sessionKey).digest("hex").slice(0, 24);
  return join(workspaceDir, ".orgops-codex-sessions", `${hash}.thread`);
}

function readSavedThreadId() {
  const file = sessionFilePath();
  if (!file || !existsSync(file)) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function saveThreadId(threadId) {
  const file = sessionFilePath();
  if (!file || !threadId) return;
  try {
    mkdirSync(join(workspaceDir, ".orgops-codex-sessions"), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${threadId}\n`, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Non-fatal: turn still succeeds even if session file cannot be persisted.
  }
}

function clearSavedThreadId() {
  const file = sessionFilePath();
  if (!file) return;
  try {
    unlinkSync(file);
  } catch {
    // Ignore missing file.
  }
}

function resolveBinCandidates() {
  if (process.env.CODEX_BIN) return [process.env.CODEX_BIN];
  const home = homedir();
  const candidates = ["codex"];
  for (const candidate of [
    join(home, ".local", "bin", "codex"),
    join(home, ".npm-global", "bin", "codex"),
    "/usr/local/bin/codex",
  ]) {
    if (existsSync(candidate)) candidates.push(candidate);
  }
  return candidates;
}

let lastProgress = "";
let lastProgressAt = 0;

function writeProgress(text, { minIntervalMs = 250, prefix = progressPrefix } = {}) {
  const cleaned = compact(text, 900);
  if (!cleaned) return;
  const now = Date.now();
  if (cleaned === lastProgress && now - lastProgressAt < 5000) return;
  if (now - lastProgressAt < minIntervalMs) return;
  lastProgress = cleaned;
  lastProgressAt = now;
  process.stderr.write(prefix ? `${prefix}: ${cleaned}\n` : `${cleaned}\n`);
}

const inFlightPosts = new Set();

function emitOrgOpsEvent(type, payload, fallbackStderrText) {
  if (!canEmitOrgOpsEvents) {
    if (fallbackStderrText) writeProgress(fallbackStderrText, { minIntervalMs: 0 });
    return;
  }
  const body = {
    type,
    channelId,
    source: `agent:${agentName}`,
    ...(triggerEventId ? { parentEventId: triggerEventId } : {}),
    payload,
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  const req = fetch(`${apiBaseUrl}/api/events`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-orgops-runner-token": runnerToken,
    },
    body: JSON.stringify(body),
    signal: controller.signal,
  })
    .then((res) => {
      if (!res.ok && fallbackStderrText) {
        writeProgress(fallbackStderrText, { minIntervalMs: 0 });
      }
    })
    .catch(() => {
      if (fallbackStderrText) {
        writeProgress(fallbackStderrText, { minIntervalMs: 0 });
      }
    })
    .finally(() => {
      clearTimeout(timer);
      inFlightPosts.delete(req);
    });
  inFlightPosts.add(req);
}

function sanitizeArgs(rawArgs, toolName) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const out = {};
  const priorityKeys = [
    "command", "cmd", "working_directory", "cwd", "path", "file_path", "pattern",
    "glob", "query", "url", "description", "offset", "limit", "name",
  ];
  const skipKeys = new Set([
    "content", "contents", "new_string", "old_string", "file_text", "fileText", "patch", "diff",
  ]);
  for (const key of priorityKeys) {
    if (rawArgs[key] !== undefined && rawArgs[key] !== "" && rawArgs[key] !== null) {
      const val = rawArgs[key];
      out[key] = typeof val === "string" ? compact(val, 400) : val;
    }
  }
  if (Object.keys(out).length === 0) {
    for (const [key, val] of Object.entries(rawArgs)) {
      if (skipKeys.has(key) || val === undefined || val === null || val === "") continue;
      out[key] = compact(val, 300);
      if (Object.keys(out).length >= 6) break;
    }
  }
  if (/^(?:write|edit|apply_patch)$/i.test(toolName)) {
    delete out.content;
    delete out.contents;
    delete out.patch;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function summarizeToolLine(tool, args, phase, outputOrError) {
  const detail = args?.command || args?.path || args?.file_path || args?.query || args?.url || args?.description || "";
  if (phase === "started") {
    return detail ? `running ${tool}: ${compact(detail, 260)}` : `running ${tool}`;
  }
  if (phase === "failed") {
    return `${tool} failed: ${compact(outputOrError || "error", 300)}`;
  }
  return outputOrError ? `${tool} done: ${compact(outputOrError, 260)}` : `${tool} done`;
}

function extractCodexItemTool(item) {
  if (!item || typeof item !== "object") return null;
  const kind = item.type;

  if (kind === "command_execution") {
    const command = typeof item.command === "string" ? compact(item.command, 400) : "";
    const args = command ? { command } : undefined;
    const exitCode = typeof item.exit_code === "number" ? item.exit_code : undefined;
    const rawOut = typeof item.aggregated_output === "string" ? item.aggregated_output.trim() : "";
    const failed = item.status === "failed" || (exitCode !== undefined && exitCode !== 0);
    const error = failed
      ? compact(`${exitCode !== undefined ? `exit ${exitCode}: ` : ""}${rawOut || "command failed"}`, 600)
      : undefined;
    const output = !failed ? (rawOut ? compact(rawOut, 600) : "ok (exit 0)") : undefined;
    return { tool: "shell", args, failed, output, error };
  }

  if (kind === "mcp_tool_call") {
    const server = typeof item.server === "string" ? item.server : "";
    const name = typeof item.tool === "string" ? item.tool : (typeof item.name === "string" ? item.name : "");
    const tool = server && name ? `mcp:${server}/${name}` : name ? `mcp:${name}` : "mcp";
    const rawArgs = item.arguments && typeof item.arguments === "object" ? item.arguments : undefined;
    const args = sanitizeArgs(rawArgs, tool);
    const failed = item.status === "failed" || Boolean(item.error);
    const error = failed ? compact(item.error?.message || item.error || "MCP tool failed", 600) : undefined;
    const resultText = item.result?.content
      ? compact(textFromContent(item.result.content) || item.result, 600)
      : item.result !== undefined
        ? compact(item.result, 600)
        : undefined;
    return { tool, args, failed, output: failed ? undefined : (resultText || "ok"), error };
  }

  if (kind === "file_change") {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const summary = changes
      .slice(0, 6)
      .map((c) => (c?.kind && c?.path ? `${c.kind} ${c.path}` : c?.path || ""))
      .filter(Boolean)
      .join(", ");
    const suffix = changes.length > 6 ? ` (+${changes.length - 6} more)` : "";
    const pathArg = summary ? compact(`${summary}${suffix}`, 400) : undefined;
    const args = pathArg ? { path: pathArg } : undefined;
    const failed = item.status === "failed";
    return {
      tool: "apply_patch",
      args,
      failed,
      output: failed ? undefined : (pathArg || "files updated"),
      error: failed ? compact(item.error || "patch failed", 600) : undefined,
    };
  }

  if (kind === "web_search") {
    const query = typeof item.query === "string" ? compact(item.query, 400) : "";
    const args = query ? { query } : undefined;
    const failed = item.status === "failed";
    return {
      tool: "web_search",
      args,
      failed,
      output: failed ? undefined : (query ? `searched: ${query}` : "ok"),
      error: failed ? compact(item.error || "web search failed", 600) : undefined,
    };
  }

  if (kind === "collab_tool_call") {
    const tool = typeof item.tool === "string" && item.tool ? `collab:${item.tool}` : "collab";
    const args = sanitizeArgs(
      {
        ...(typeof item.prompt === "string" ? { description: item.prompt } : {}),
        ...(Array.isArray(item.receiver_thread_ids) ? { name: item.receiver_thread_ids.join(",") } : {}),
      },
      tool,
    );
    const failed = item.status === "failed";
    return {
      tool,
      args,
      failed,
      output: failed ? undefined : "ok",
      error: failed ? compact(item.error || "collab tool failed", 600) : undefined,
    };
  }

  return null;
}

let activeChild;
let stopping = false;

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    stopping = true;
    try {
      activeChild?.kill(sig);
    } catch {
      // Child may already have exited.
    }
  });
}

function hasExplicitSessionArg(args) {
  return args.some((arg) => arg === "resume" || arg === "--last" || arg === "--ephemeral");
}

function hasExplicitJsonFlag(args) {
  return args.some((arg) => arg === "--json" || arg === "--experimental-json");
}

function runOnce(bin, message, resumeThreadId) {
  return new Promise((resolve) => {
    const activeCalls = new Map();
    let finalStepText = "";
    let lastNonEmptyText = "";
    let pendingNarration = "";
    let plainLines = [];
    let observedThreadId = "";
    let streamError = "";
    let sawJson = false;
    let sawToolOrAssistant = false;
    let thinkingNotifiedForStep = false;
    let stderr = "";
    let carry = "";

    function flushPendingNarration() {
      const note = pendingNarration.trim();
      pendingNarration = "";
      if (!note) return;
      writeProgress(note, { minIntervalMs: 0, prefix: "💬 Codex" });
    }

    function maybeCapture(obj) {
      if (!obj || typeof obj !== "object" || typeof obj.type !== "string") return false;
      sawJson = true;
      const type = obj.type;

      if (type === "thread.started") {
        if (typeof obj.thread_id === "string" && obj.thread_id.trim()) {
          observedThreadId = obj.thread_id.trim();
        }
        writeProgress("started", { minIntervalMs: 0 });
        return true;
      }

      if (type === "turn.started") {
        thinkingNotifiedForStep = false;
        return true;
      }

      if (type === "turn.completed") {
        return true;
      }

      if (type === "turn.failed") {
        const msg = compact(obj.error?.message || obj.error || obj.message || "Codex turn failed", 600);
        if (msg) streamError = streamError ? `${streamError}\n${msg}` : msg;
        return true;
      }

      if (type === "error") {
        const raw = typeof obj.message === "string" ? obj.message : compact(obj.error || obj, 600);
        if (/^reconnecting\b/i.test(raw.trim())) {
          writeProgress(raw, { minIntervalMs: 0 });
        } else if (raw.trim()) {
          const msg = compact(raw, 600);
          streamError = streamError ? `${streamError}\n${msg}` : msg;
        }
        return true;
      }

      if (type === "item.started" || type === "item.updated" || type === "item.completed") {
        const item = obj.item;
        if (!item || typeof item !== "object") return true;
        const itemId = typeof item.id === "string" ? item.id : "";

        if (item.type === "agent_message") {
          const text = typeof item.text === "string" ? item.text : textFromContent(item.content);
          if (type === "item.completed" && text.trim()) {
            sawToolOrAssistant = true;
            thinkingNotifiedForStep = false;
            finalStepText = text;
            lastNonEmptyText = text;
            pendingNarration = text;
          }
          return true;
        }

        if (item.type === "reasoning") {
          if (!thinkingNotifiedForStep && Date.now() - lastProgressAt > 8000) {
            thinkingNotifiedForStep = true;
            writeProgress("thinking…", { minIntervalMs: 0 });
          }
          return true;
        }

        if (item.type === "todo_list" && Array.isArray(item.items) && item.items.length > 0) {
          const summary = item.items
            .slice(0, 4)
            .map((entry) => (typeof entry === "string" ? entry : entry?.text || ""))
            .filter(Boolean)
            .join("; ");
          if (summary) writeProgress(`plan: ${summary}`, { minIntervalMs: 250 });
          return true;
        }

        if (item.type === "error") {
          const msg = compact(item.message || item.text || item, 600);
          if (msg) writeProgress(msg, { minIntervalMs: 0 });
          return true;
        }

        const info = extractCodexItemTool(item);
        if (!info) return true;

        sawToolOrAssistant = true;
        if (type === "item.started") {
          flushPendingNarration();
          thinkingNotifiedForStep = false;
          finalStepText = "";
          if (itemId) activeCalls.set(itemId, info);
          emitOrgOpsEvent(
            "tool.started",
            {
              tool: info.tool,
              ...(info.args ? { args: info.args } : {}),
              ...(itemId ? { callId: itemId } : {}),
            },
            summarizeToolLine(info.tool, info.args, "started"),
          );
          return true;
        }

        if (type === "item.completed") {
          const prev = itemId ? activeCalls.get(itemId) : undefined;
          if (!prev) {
            flushPendingNarration();
            thinkingNotifiedForStep = false;
            finalStepText = "";
            emitOrgOpsEvent(
              "tool.started",
              {
                tool: info.tool,
                ...(info.args ? { args: info.args } : {}),
                ...(itemId ? { callId: itemId } : {}),
              },
              summarizeToolLine(info.tool, info.args, "started"),
            );
          } else if (itemId) {
            activeCalls.delete(itemId);
          }
          const args = info.args || prev?.args;
          if (info.failed) {
            emitOrgOpsEvent(
              "tool.failed",
              {
                tool: info.tool,
                ...(args ? { args } : {}),
                error: info.error || "Tool call failed",
                ...(itemId ? { callId: itemId } : {}),
              },
              summarizeToolLine(info.tool, args, "failed", info.error),
            );
          } else {
            emitOrgOpsEvent(
              "tool.executed",
              {
                tool: info.tool,
                ...(args ? { args } : {}),
                ...(info.output !== undefined ? { output: info.output } : {}),
                ...(itemId ? { callId: itemId } : {}),
              },
              summarizeToolLine(info.tool, args, "executed", info.output),
            );
          }
          return true;
        }
      }

      return true;
    }

    const jsonFlag = hasExplicitJsonFlag(extraArgs) ? [] : ["--json"];
    const ephemeralFlag = stateless && !extraArgs.includes("--ephemeral") ? ["--ephemeral"] : [];
    const args = resumeThreadId
      ? [
          "exec",
          "resume",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          ...jsonFlag,
          ...extraArgs,
          resumeThreadId,
          "-",
        ]
      : [
          "exec",
          "--dangerously-bypass-approvals-and-sandbox",
          "--skip-git-repo-check",
          ...ephemeralFlag,
          ...jsonFlag,
          ...extraArgs,
          "-",
        ];

    const child = spawn(bin, args, {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    activeChild = child;

    child.stdout.on("data", (chunk) => {
      carry += String(chunk);
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (!sawJson) plainLines.push(line);
          continue;
        }
        try {
          if (!maybeCapture(JSON.parse(trimmed))) plainLines.push(line);
        } catch {
          plainLines.push(line);
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });

    child.on("error", (err) => {
      resolve({
        code: 127,
        enoent: err?.code === "ENOENT",
        stderr: `Could not start Codex CLI (${bin}): ${err.message}\n`,
        output: "",
        observedThreadId: "",
        sawToolOrAssistant: false,
      });
    });

    child.on("close", (code, signal) => {
      if (carry.trim()) {
        try {
          if (!maybeCapture(JSON.parse(carry.trim()))) plainLines.push(carry);
        } catch {
          plainLines.push(carry);
        }
      }

      const out = sawJson
        ? (finalStepText || lastNonEmptyText).trim()
        : plainLines.join("\n").trim();

      const combinedErr = [stderr, streamError].filter(Boolean).join("\n");
      const exitCode = code ?? (signal ? 128 + (constants.signals[signal] ?? 15) : 1);
      resolve({
        code: exitCode,
        enoent: false,
        signal,
        stderr: combinedErr,
        output: out,
        observedThreadId,
        sawToolOrAssistant,
      });
    });

    // Pass the prompt on stdin so leading dashes or shell metacharacters are never parsed as flags.
    child.stdin.on("error", () => {});
    child.stdin.end(message);
  });
}

async function runWithBinFallback(message, resumeThreadId) {
  const candidates = resolveBinCandidates();
  let lastResult;
  for (const candidate of candidates) {
    lastResult = await runOnce(candidate, message, resumeThreadId);
    if (!lastResult.enoent) return lastResult;
  }
  return lastResult;
}

const message = loadMessage();
const manageSessions = Boolean(sessionKey) && !stateless && !hasExplicitSessionArg(extraArgs);
const savedThreadId = manageSessions ? readSavedThreadId() : "";

let result = await runWithBinFallback(message, savedThreadId);

// If resuming a saved thread failed before any work happened because the session is gone/damaged, start fresh once.
if (
  !stopping &&
  savedThreadId &&
  result.code !== 0 &&
  !result.sawToolOrAssistant &&
  /(?:not found|no (?:such )?(?:thread|session|conversation)|invalid (?:thread|session)|cannot resume|failed to resume|does not exist|unknown (?:thread|session))/i.test(result.stderr)
) {
  clearSavedThreadId();
  result = await runWithBinFallback(message, "");
}

if (manageSessions && result.code === 0 && (result.observedThreadId || savedThreadId)) {
  saveThreadId(result.observedThreadId || savedThreadId);
}

if (inFlightPosts.size > 0) {
  await Promise.race([
    Promise.allSettled([...inFlightPosts]),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
}

if (result.output) {
  process.stdout.write(`${result.output}\n`);
}

if (result.code !== 0) {
  if (result.stderr) process.stderr.write(redactSecrets(result.stderr));
  if (result.signal) process.stderr.write(`codex terminated by ${result.signal}\n`);
}

process.exitCode = result.code;
