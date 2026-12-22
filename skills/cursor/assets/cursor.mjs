// Glue between the OrgOps command harness and Cursor CLI (`cursor-agent` / `agent`):
// keeps one Cursor chat session per OrgOps session, streams live tool/progress events
// into the OrgOps channel, redacts secrets, and prints only the clean final reply.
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
const agentName = process.env.ORGOPS_WRAPPED_AGENT_NAME || "Cursor";
const triggerEventId = process.env.ORGOPS_WRAPPED_TRIGGER_EVENT_ID || "";
const sessionKey = process.env.ORGOPS_WRAPPED_SESSION_ID || "";
const workspaceDir = process.env.ORGOPS_WRAPPED_WORKSPACE_PATH || process.cwd();
const stateless = process.env.CURSOR_STATELESS === "1";
const canEmitOrgOpsEvents = Boolean(apiBaseUrl && runnerToken && channelId);
const progressPrefix = process.env.CURSOR_PROGRESS_PREFIX ?? "⏳ Cursor";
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
  return join(workspaceDir, ".orgops-cursor-sessions", `${hash}.chat`);
}

function readSavedChatId() {
  const file = sessionFilePath();
  if (!file || !existsSync(file)) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function saveChatId(chatId) {
  const file = sessionFilePath();
  if (!file || !chatId) return;
  try {
    mkdirSync(join(workspaceDir, ".orgops-cursor-sessions"), { recursive: true });
    writeFileSync(file, `${chatId}\n`, "utf8");
  } catch {
    // Non-fatal: turn still succeeds even if session file cannot be persisted.
  }
}

function clearSavedChatId() {
  const file = sessionFilePath();
  if (!file) return;
  try {
    unlinkSync(file);
  } catch {
    // Ignore missing file.
  }
}

function resolveBinCandidates() {
  if (process.env.CURSOR_AGENT_BIN) return [process.env.CURSOR_AGENT_BIN];
  const home = homedir();
  const candidates = ["cursor-agent", "agent"];
  for (const name of ["cursor-agent", "agent"]) {
    const localBin = join(home, ".local", "bin", name);
    if (existsSync(localBin)) candidates.push(localBin);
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

function camelToSnake(name) {
  return name
    .replace(/ToolCall$/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function sanitizeArgs(rawArgs, toolName) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const out = {};
  const priorityKeys = [
    "command", "workingDirectory", "working_directory", "path", "pattern", "glob",
    "globPattern", "glob_pattern", "targetDirectory", "target_directory", "query",
    "searchTerm", "search_term", "url", "description", "subagentType", "subagent_type",
    "offset", "limit", "toolName", "tool_name", "serverIdentifier", "server_identifier", "name",
  ];
  const skipKeys = new Set([
    "fileText", "file_text", "fileBytes", "file_bytes", "streamContent", "stream_content",
    "parsingResult", "parsing_result", "requestedSandboxPolicy", "requested_sandbox_policy",
    "sandboxPolicy", "sandbox_policy", "toolCallId", "tool_call_id", "simpleCommands", "simple_commands",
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
  if (toolName === "write" || toolName === "edit") {
    delete out.fileText;
    delete out.file_text;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function extractCursorToolCall(obj) {
  const tc = obj?.tool_call;
  if (!tc || typeof tc !== "object") return null;

  let rawKey = "";
  let body = null;
  if (tc.tool && typeof tc.tool === "object" && typeof tc.tool.case === "string") {
    rawKey = tc.tool.case;
    body = tc.tool.value;
  } else {
    for (const [key, value] of Object.entries(tc)) {
      if (value && typeof value === "object") {
        rawKey = key;
        body = value;
        break;
      }
    }
  }
  if (!rawKey || !body) return null;

  let tool = camelToSnake(rawKey) || "tool";
  const rawArgs = body.args && typeof body.args === "object" ? body.args : undefined;
  if (tool === "mcp" && rawArgs) {
    const server = rawArgs.serverIdentifier || rawArgs.providerIdentifier || "";
    const mcpTool = rawArgs.toolName || rawArgs.name || "";
    if (server && mcpTool) tool = `mcp:${server}/${mcpTool}`;
    else if (mcpTool) tool = `mcp:${mcpTool}`;
  }

  let args = sanitizeArgs(rawArgs, tool);
  const description = typeof body.description === "string" && body.description.trim()
    ? compact(body.description, 200)
    : undefined;
  if (description && (!args || !args.description)) {
    args = { ...(args || {}), description };
  }

  let failed = false;
  let output;
  let error;
  const result = body.result;
  if (result && typeof result === "object") {
    if (result.failure) {
      failed = true;
      const f = result.failure;
      const msg = f.interleavedOutput || f.stderr || f.stdout || f.outputTail || f.error || f.message || JSON.stringify(f);
      const codePrefix = typeof f.exitCode === "number" ? `exit ${f.exitCode}: ` : "";
      error = compact(`${codePrefix}${msg}`, 600);
    } else if (result.error) {
      failed = true;
      error = compact(result.error.message || result.error, 600);
    } else if (result.timeout) {
      failed = true;
      error = compact(`timed out after ${result.timeout.timeoutMs ?? "?"}ms`, 300);
    } else if (result.rejected) {
      failed = true;
      error = compact(`rejected: ${result.rejected.reason || "user rejected"}`, 400);
    } else if (result.permissionDenied) {
      failed = true;
      error = compact(`permission denied: ${result.permissionDenied.error || ""}`, 400);
    } else if (result.spawnError) {
      failed = true;
      error = compact(`spawn error: ${result.spawnError.error || ""}`, 400);
    } else if (result.success) {
      const s = result.success;
      if (s.isError === true) {
        failed = true;
        error = compact(s.content || s.message || s, 600);
      } else if (typeof s.exitCode === "number" && s.exitCode !== 0) {
        failed = true;
        error = compact(`exit ${s.exitCode}: ${s.interleavedOutput || s.stderr || s.stdout || ""}`, 600);
      } else if (typeof s.interleavedOutput === "string" || typeof s.stdout === "string" || typeof s.stderr === "string") {
        const text = (s.interleavedOutput || s.stdout || s.stderr || "").trim();
        output = text ? compact(text, 600) : "ok (exit 0)";
      } else if (typeof s.linesAdded === "number" || typeof s.linesRemoved === "number") {
        const parts = [];
        if (typeof s.linesAdded === "number") parts.push(`+${s.linesAdded}`);
        if (typeof s.linesRemoved === "number") parts.push(`-${s.linesRemoved}`);
        output = compact(`${s.path ? `${s.path}: ` : ""}${parts.join("/")} lines${s.message ? ` (${s.message})` : ""}`, 400);
      } else if (typeof s.totalLines === "number") {
        output = `${s.totalLines} lines`;
      } else if (Array.isArray(s.files)) {
        output = `${s.files.length} files`;
      } else {
        output = compact(s, 500) || "ok";
      }
    } else {
      output = compact(result, 500);
    }
  }

  return { tool, args, failed, output, error, description };
}

function summarizeToolLine(info, phase) {
  const detail = info.args?.command || info.args?.path || info.args?.pattern || info.args?.query || info.args?.url || info.description || "";
  if (phase === "started") {
    return detail ? `running ${info.tool}: ${compact(detail, 260)}` : `running ${info.tool}`;
  }
  if (info.failed) {
    return `${info.tool} failed: ${compact(info.error || "error", 300)}`;
  }
  return info.output ? `${info.tool} done: ${compact(info.output, 260)}` : `${info.tool} done`;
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

function hasExplicitSessionFlag(args) {
  return args.some((arg) => arg === "--resume" || arg.startsWith("--resume=") || arg === "--continue" || arg === "-c");
}

function runOnce(bin, message, resumeChatId) {
  return new Promise((resolve) => {
    const activeCalls = new Map();
    let currentStepText = "";
    let finalStepText = "";
    let lastNonEmptyAssistantText = "";
    let pendingNarration = "";
    let resultText = "";
    let plainLines = [];
    let observedSessionId = "";
    let sawStreamJson = false;
    let sawToolOrAssistant = false;
    let thinkingNotifiedForStep = false;
    let stderr = "";
    let carry = "";

    function flushPendingNarration() {
      const note = pendingNarration.trim();
      pendingNarration = "";
      if (!note) return;
      writeProgress(note, { minIntervalMs: 0, prefix: "💬 Cursor" });
    }

    function maybeCapture(obj) {
      if (!obj || typeof obj !== "object") return;
      const type = obj.type;
      const subtype = obj.subtype || obj.event || obj.kind;
      if (typeof type === "string") sawStreamJson = true;

      if (typeof obj.session_id === "string" && obj.session_id.trim()) {
        observedSessionId = obj.session_id.trim();
      } else if (typeof obj.sessionId === "string" && obj.sessionId.trim()) {
        observedSessionId = obj.sessionId.trim();
      }

      if (type === "system") {
        if (subtype === "init") {
          const model = typeof obj.model === "string" && obj.model ? ` (${obj.model})` : "";
          writeProgress(`started${model}`, { minIntervalMs: 0 });
        } else if (subtype === "task_notification") {
          const title = obj.title || obj.task_id || "background task";
          const status = obj.status || "updated";
          const detail = obj.detail ? `: ${obj.detail}` : "";
          writeProgress(`task ${title} (${status})${detail}`, { minIntervalMs: 0 });
        } else if (obj.message || obj.text) {
          writeProgress(obj.message || obj.text, { minIntervalMs: 250 });
        }
        return;
      }

      if (type === "init") {
        writeProgress(obj.message || obj.text || "started", { minIntervalMs: 0 });
        return;
      }

      if (type === "thinking") {
        if (subtype === "delta" && !thinkingNotifiedForStep) {
          thinkingNotifiedForStep = true;
          if (Date.now() - lastProgressAt > 8000) {
            writeProgress("thinking…", { minIntervalMs: 0 });
          }
        } else if (subtype === "completed") {
          thinkingNotifiedForStep = false;
        }
        return;
      }

      if (type === "tool_call") {
        sawToolOrAssistant = true;
        flushPendingNarration();
        thinkingNotifiedForStep = false;
        const callId = typeof obj.call_id === "string" ? obj.call_id : "";
        const info = extractCursorToolCall(obj);
        if (!info) return;

        if (subtype === "started") {
          finalStepText = "";
          currentStepText = "";
          if (callId) activeCalls.set(callId, info);
          emitOrgOpsEvent(
            "tool.started",
            {
              tool: info.tool,
              ...(info.args ? { args: info.args } : {}),
              ...(callId ? { callId } : {}),
            },
            summarizeToolLine(info, "started"),
          );
        } else if (subtype === "completed") {
          const prev = callId ? activeCalls.get(callId) : undefined;
          if (callId) activeCalls.delete(callId);
          const args = info.args || prev?.args;
          if (info.failed) {
            emitOrgOpsEvent(
              "tool.failed",
              {
                tool: info.tool,
                ...(args ? { args } : {}),
                error: info.error || "Tool call failed",
                ...(callId ? { callId } : {}),
              },
              summarizeToolLine(info, "completed"),
            );
          } else {
            emitOrgOpsEvent(
              "tool.executed",
              {
                tool: info.tool,
                ...(args ? { args } : {}),
                ...(info.output !== undefined ? { output: info.output } : {}),
                ...(callId ? { callId } : {}),
              },
              summarizeToolLine(info, "completed"),
            );
          }
        }
        return;
      }

      if (type === "assistant") {
        const text = textFromContent(obj.message?.content ?? obj.content ?? obj.text);
        if (!text) return;
        sawToolOrAssistant = true;
        const hasModelCallId = typeof obj.model_call_id === "string" && obj.model_call_id.length > 0;
        const hasTimestamp = typeof obj.timestamp_ms === "number";

        if (hasModelCallId) {
          if (text.trim()) {
            finalStepText = text;
            lastNonEmptyAssistantText = text;
            pendingNarration = text;
          }
          currentStepText = "";
        } else if (!hasTimestamp) {
          if (text.trim()) {
            finalStepText = text;
            lastNonEmptyAssistantText = text;
          }
          currentStepText = "";
        } else {
          currentStepText += text;
        }
        return;
      }

      if (type === "result") {
        const text = textFromContent(obj.result ?? obj.text ?? obj.response ?? obj.final);
        if (text && text.trim()) resultText = text;
        return;
      }

      if (type === "retry" || type === "connection") {
        const detail = compact(obj.reason || obj.message || obj.error || subtype || type, 300);
        writeProgress(`${type}: ${detail}`, { minIntervalMs: 0 });
      }
    }

    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--stream-partial-output",
      "--force",
      ...(resumeChatId ? ["--resume", resumeChatId] : []),
      ...extraArgs,
      "--",
      message,
    ];

    const child = spawn(bin, args, {
      cwd: process.cwd(),
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeChild = child;

    child.stdout.on("data", (chunk) => {
      carry += String(chunk);
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          maybeCapture(JSON.parse(trimmed));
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
        stderr: `Could not start Cursor CLI (${bin}): ${err.message}\n`,
        output: "",
        observedSessionId: "",
        sawToolOrAssistant: false,
      });
    });

    child.on("close", (code, signal) => {
      if (carry.trim()) {
        try {
          maybeCapture(JSON.parse(carry.trim()));
        } catch {
          plainLines.push(carry);
        }
      }

      // Prefer clean final assistant step over result.result (which concatenates all steps without spaces).
      const out = sawStreamJson
        ? (finalStepText || currentStepText || lastNonEmptyAssistantText || resultText).trim()
        : plainLines.join("\n").trim();

      const exitCode = code ?? (signal ? 128 + (constants.signals[signal] ?? 15) : 1);
      resolve({
        code: exitCode,
        enoent: false,
        signal,
        stderr,
        output: out,
        observedSessionId,
        sawToolOrAssistant,
      });
    });
  });
}

async function runWithBinFallback(message, resumeChatId) {
  const candidates = resolveBinCandidates();
  let lastResult;
  for (const candidate of candidates) {
    lastResult = await runOnce(candidate, message, resumeChatId);
    if (!lastResult.enoent) return lastResult;
  }
  return lastResult;
}

const message = loadMessage();
const manageSessions = Boolean(sessionKey) && !stateless && !hasExplicitSessionFlag(extraArgs);
const savedChatId = manageSessions ? readSavedChatId() : "";

let result = await runWithBinFallback(message, savedChatId);

// If resuming a saved chat failed before any work happened because the session is gone/damaged, start fresh once.
if (
  !stopping &&
  savedChatId &&
  result.code !== 0 &&
  !result.sawToolOrAssistant &&
  /(?:not found|no (?:such )?(?:chat|session|conversation)|invalid (?:chat|session)|cannot resume|damaged session|does not exist)/i.test(result.stderr)
) {
  clearSavedChatId();
  result = await runWithBinFallback(message, "");
}

if (manageSessions && result.code === 0 && result.observedSessionId) {
  saveChatId(result.observedSessionId);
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
  if (result.signal) process.stderr.write(`cursor-agent terminated by ${result.signal}\n`);
}

process.exitCode = result.code;
