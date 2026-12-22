// Glue between the OrgOps command harness and Claude Code: one Claude Code session per
// OrgOps session, resumed on every turn, with live channel tool/progress streaming and
// secret redaction. Extra arguments are passed on to `claude`.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { constants } from "node:os";

// The message goes on stdin, so Claude Code's tools do not need it in their environment.
const { ORGOPS_WRAPPED_MESSAGE: envMessage, ...env } = process.env;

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

const message = loadMessage();

// Claude Code session ids must be UUIDs; derive a stable one from the OrgOps session id.
const hex = createHash("sha256").update(env.ORGOPS_WRAPPED_SESSION_ID || "").digest("hex");
const sessionId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20, 32)].join("-");
const context = "You are reached through an OrgOps channel: your final response is posted there as your reply. A message may be a JSON batch of OrgOps events; answer its human messages.";
// Claude Code refuses --dangerously-skip-permissions as root unless it is told it runs in a sandbox.
if (process.getuid?.() === 0) env.IS_SANDBOX = "1";

const apiBaseUrl = (process.env.ORGOPS_API_URL || "").replace(/\/+$/, "");
const runnerToken = process.env.ORGOPS_RUNNER_TOKEN || "";
const channelId = process.env.ORGOPS_WRAPPED_CHANNEL_ID || "";
const agentName = process.env.ORGOPS_WRAPPED_AGENT_NAME || "ClaudeCode";
const triggerEventId = process.env.ORGOPS_WRAPPED_TRIGGER_EVENT_ID || "";
const canEmitOrgOpsEvents = Boolean(apiBaseUrl && runnerToken && channelId);
const progressPrefix = process.env.CLAUDE_CODE_PROGRESS_PREFIX ?? "⏳ Claude";
const extraArgs = process.argv.slice(2);
const hasExplicitFormat = extraArgs.some((arg) => arg === "--output-format" || arg.startsWith("--output-format="));
const enableStreamJson = process.env.CLAUDE_CODE_STREAM_JSON !== "0" && !hasExplicitFormat;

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

function sanitizeArgs(rawArgs, toolName) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const out = {};
  const priorityKeys = [
    "command", "description", "file_path", "path", "pattern", "glob", "query", "url",
    "prompt", "subagent_type", "offset", "limit", "name",
  ];
  const skipKeys = new Set(["content", "new_string", "old_string", "file_text", "fileText"]);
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
  if (/^(?:write|edit|multiedit)$/i.test(toolName)) {
    delete out.content;
    delete out.new_string;
    delete out.old_string;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function summarizeToolLine(tool, args, phase, outputOrError) {
  const detail = args?.command || args?.file_path || args?.path || args?.pattern || args?.query || args?.url || args?.description || "";
  if (phase === "started") {
    return detail ? `running ${tool}: ${compact(detail, 260)}` : `running ${tool}`;
  }
  if (phase === "failed") {
    return `${tool} failed: ${compact(outputOrError || "error", 300)}`;
  }
  return outputOrError ? `${tool} done: ${compact(outputOrError, 260)}` : `${tool} done`;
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

let child;
let stopping = false;

function run(sessionFlag) {
  return new Promise((resolve) => {
    const activeCalls = new Map();
    let finalStepText = "";
    let lastNonEmptyText = "";
    let resultText = "";
    let plainLines = [];
    let sawStreamJson = false;
    let stderr = "";
    let carry = "";

    function maybeCapture(obj) {
      if (!obj || typeof obj !== "object" || typeof obj.type !== "string") return false;
      sawStreamJson = true;
      const type = obj.type;
      const subtype = obj.subtype;

      if (type === "system") {
        if (subtype === "init") {
          const model = typeof obj.model === "string" && obj.model ? ` (${obj.model})` : "";
          writeProgress(`started${model}`, { minIntervalMs: 0 });
        } else if (subtype === "compact_boundary") {
          writeProgress("compacted context", { minIntervalMs: 0 });
        }
        return true;
      }

      if (type === "assistant" && Array.isArray(obj.message?.content)) {
        const textParts = [];
        const toolUses = [];
        for (const block of obj.message.content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string") {
            textParts.push(block.text);
          } else if (block.type === "tool_use" || block.type === "server_tool_use") {
            toolUses.push(block);
          }
        }
        const combinedText = textParts.join("");
        if (toolUses.length > 0) {
          if (combinedText.trim()) {
            writeProgress(combinedText, { minIntervalMs: 0, prefix: "💬 Claude" });
          }
          finalStepText = "";
          for (const tu of toolUses) {
            const tool = tu.name || "tool";
            const callId = typeof tu.id === "string" ? tu.id : "";
            const args = sanitizeArgs(tu.input, tool);
            if (callId) activeCalls.set(callId, { tool, args });
            emitOrgOpsEvent(
              "tool.started",
              { tool, ...(args ? { args } : {}), ...(callId ? { callId } : {}) },
              summarizeToolLine(tool, args, "started"),
            );
          }
        } else if (combinedText.trim()) {
          finalStepText = combinedText;
          lastNonEmptyText = combinedText;
        }
        return true;
      }

      if (type === "user" && Array.isArray(obj.message?.content)) {
        for (const block of obj.message.content) {
          if (!block || typeof block !== "object" || block.type !== "tool_result") continue;
          const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
          const prev = callId ? activeCalls.get(callId) : undefined;
          if (callId) activeCalls.delete(callId);
          const tool = prev?.tool || "tool";
          const args = prev?.args;
          const resultContent = compact(textFromContent(block.content) || block.content, 600);
          if (block.is_error === true) {
            emitOrgOpsEvent(
              "tool.failed",
              { tool, ...(args ? { args } : {}), error: resultContent || "Tool call failed", ...(callId ? { callId } : {}) },
              summarizeToolLine(tool, args, "failed", resultContent),
            );
          } else {
            emitOrgOpsEvent(
              "tool.executed",
              { tool, ...(args ? { args } : {}), ...(resultContent ? { output: resultContent } : {}), ...(callId ? { callId } : {}) },
              summarizeToolLine(tool, args, "executed", resultContent),
            );
          }
        }
        return true;
      }

      if (type === "result") {
        const text = textFromContent(obj.result ?? obj.text);
        if (text && text.trim()) resultText = text;
        if (obj.is_error && Array.isArray(obj.errors) && obj.errors.length > 0 && !stderr) {
          stderr = `${obj.errors.join("; ")}\n`;
        }
        return true;
      }

      return true;
    }

    const streamArgs = enableStreamJson ? ["--output-format", "stream-json", "--verbose"] : [];
    const args = [
      "-p",
      "--dangerously-skip-permissions",
      ...streamArgs,
      "--append-system-prompt",
      context,
      ...extraArgs,
      sessionFlag,
      sessionId,
    ];
    child = spawn(process.env.CLAUDE_CODE_BIN || "claude", args, { env, stdio: ["pipe", "pipe", "pipe"] });

    child.stdout.on("data", (chunk) => {
      carry += String(chunk);
      const lines = carry.split(/\r?\n/);
      carry = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          if (!sawStreamJson) plainLines.push(line);
          continue;
        }
        try {
          if (!maybeCapture(JSON.parse(trimmed))) plainLines.push(line);
        } catch {
          plainLines.push(line);
        }
      }
    });

    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => resolve({ code: 127, stderr: `Could not start Claude Code: ${error.message}\n`, output: "" }));
    child.on("close", (code, signal) => {
      if (carry.trim()) {
        try {
          if (!maybeCapture(JSON.parse(carry.trim()))) plainLines.push(carry);
        } catch {
          plainLines.push(carry);
        }
      }
      const output = sawStreamJson
        ? (finalStepText || resultText || lastNonEmptyText).trim()
        : plainLines.join("\n").trim();
      resolve({ code: code ?? 128 + (constants.signals[signal] ?? 15), stderr, output });
    });
    // On stdin the prompt can never be read as a flag.
    child.stdin.on("error", () => {});
    child.stdin.end(message);
  });
}

// The runner stops a turn with one SIGTERM; pass it on so Claude Code and its tools stop too.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    stopping = true;
    child?.kill(sig);
  });
}

let result = await run("--resume");
if (!stopping && result.code !== 0 && /No conversation found/.test(result.stderr)) result = await run("--session-id");

if (inFlightPosts.size > 0) {
  await Promise.race([
    Promise.allSettled([...inFlightPosts]),
    new Promise((resolve) => setTimeout(resolve, 2000)),
  ]);
}

if (result.output) process.stdout.write(`${result.output}\n`);
// Only a failed turn shows raw stderr; on success the runner would post it when stdout is empty.
if (result.code !== 0) process.stderr.write(redactSecrets(result.stderr));
process.exitCode = result.code;
