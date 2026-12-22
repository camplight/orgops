// Glue between the OrgOps command harness and Grok Build (`grok` CLI):
// keeps one Grok Build session per OrgOps session (deterministic UUID via --resume / --session-id),
// streams live tool/progress events into the OrgOps channel, redacts secrets, and prints only
// the clean final reply.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { constants, homedir, tmpdir } from "node:os";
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
const agentName = process.env.ORGOPS_WRAPPED_AGENT_NAME || "GrokBuild";
const triggerEventId = process.env.ORGOPS_WRAPPED_TRIGGER_EVENT_ID || "";
const sessionKey = process.env.ORGOPS_WRAPPED_SESSION_ID || "";
const stateless = process.env.GROK_STATELESS === "1";
const outputFormat = process.env.GROK_OUTPUT_FORMAT || "streaming-json";
const canEmitOrgOpsEvents = Boolean(apiBaseUrl && runnerToken && channelId);
const progressPrefix = process.env.GROK_PROGRESS_PREFIX ?? "⏳ Grok";
const extraArgs = process.argv.slice(2);

// Derive a stable UUID from ORGOPS_WRAPPED_SESSION_ID (matches grok's UUID validation for -s/-r).
function deriveSessionUuid(key) {
  if (!key) return "";
  const hex = createHash("sha256").update(key).digest("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0")}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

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
      if (part.content && typeof part.content === "object" && typeof part.content.text === "string") {
        return part.content.text;
      }
      return "";
    })
    .join("");
}

function resolveBinCandidates() {
  if (process.env.GROK_BUILD_BIN) return [process.env.GROK_BUILD_BIN];
  const home = homedir();
  const candidates = ["grok"];
  for (const candidate of [join(home, ".local", "bin", "grok"), join(home, ".grok", "bin", "grok")]) {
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
    "command", "cmd", "workingDirectory", "working_directory", "cwd", "path", "file_path",
    "pattern", "glob", "globPattern", "glob_pattern", "targetDirectory", "target_directory",
    "query", "searchTerm", "search_term", "url", "description", "subagentType", "subagent_type",
    "offset", "limit", "toolName", "tool_name", "serverIdentifier", "server_identifier", "name",
  ];
  const skipKeys = new Set([
    "fileText", "file_text", "fileBytes", "file_bytes", "contents", "new_string", "old_string",
    "streamContent", "stream_content", "parsingResult", "parsing_result",
    "requestedSandboxPolicy", "requested_sandbox_policy", "sandboxPolicy", "sandbox_policy",
    "toolCallId", "tool_call_id", "simpleCommands", "simple_commands",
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
  if (toolName === "write" || toolName === "edit" || toolName === "write_file" || toolName === "search_replace") {
    delete out.fileText;
    delete out.file_text;
    delete out.contents;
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

function summarizeToolLine(tool, args, phase, outputOrError) {
  const detail = args?.command || args?.cmd || args?.path || args?.file_path || args?.pattern || args?.query || args?.url || args?.description || "";
  if (phase === "started") {
    return detail ? `running ${tool}: ${compact(detail, 260)}` : `running ${tool}`;
  }
  if (phase === "failed") {
    return `${tool} failed: ${compact(outputOrError || "error", 300)}`;
  }
  return outputOrError ? `${tool} done: ${compact(outputOrError, 260)}` : `${tool} done`;
}

function extractAcpOutput(obj) {
  if (obj.rawOutput !== undefined && obj.rawOutput !== null) {
    if (typeof obj.rawOutput === "string") return compact(obj.rawOutput, 600);
    if (typeof obj.rawOutput === "object") {
      const r = obj.rawOutput;
      const direct = r.interleavedOutput || r.stdout || r.stderr || r.output || r.error || r.message;
      if (typeof direct === "string" && direct.trim()) return compact(direct, 600);
      return compact(r, 600);
    }
  }
  const contentText = textFromContent(obj.content);
  if (contentText.trim()) return compact(contentText, 600);
  if (typeof obj.error === "string" && obj.error.trim()) return compact(obj.error, 600);
  return undefined;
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
  return args.some((arg) =>
    arg === "--resume" ||
    arg.startsWith("--resume=") ||
    arg === "-r" ||
    arg === "--session-id" ||
    arg.startsWith("--session-id=") ||
    arg === "-s" ||
    arg === "--continue" ||
    arg === "-c",
  );
}

function hasExplicitFormatFlag(args) {
  return args.some((arg) => arg === "--output-format" || arg.startsWith("--output-format="));
}

function preparePromptFile(message) {
  const existing = process.env.ORGOPS_WRAPPED_MESSAGE_FILE;
  if (existing && existsSync(existing)) {
    return { path: existing, cleanup: () => {} };
  }
  const tempPath = join(tmpdir(), `orgops-grok-prompt-${process.pid}-${randomBytes(6).toString("hex")}.txt`);
  writeFileSync(tempPath, message, "utf8");
  return {
    path: tempPath,
    cleanup: () => {
      try {
        unlinkSync(tempPath);
      } catch {
        // Ignore cleanup errors.
      }
    },
  };
}

function runOnce(bin, promptFilePath, sessionFlag, sessionUuid) {
  return new Promise((resolve) => {
    const activeCalls = new Map();
    let currentStepText = "";
    let finalStepText = "";
    let lastNonEmptyText = "";
    let pendingNarration = "";
    let resultText = "";
    let plainLines = [];
    let streamError = "";
    let sawStreamJson = false;
    let sawToolOrAssistant = false;
    let thinkingNotifiedForStep = false;
    let stderr = "";
    let carry = "";

    function flushNarration(text) {
      const note = (text || "").trim();
      if (!note) return;
      writeProgress(note, { minIntervalMs: 0, prefix: "💬 Grok" });
    }

    function flushPendingNarration() {
      if (pendingNarration.trim()) {
        const note = pendingNarration;
        pendingNarration = "";
        flushNarration(note);
      } else if (currentStepText.trim()) {
        const note = currentStepText;
        currentStepText = "";
        flushNarration(note);
      }
    }

    function maybeCapture(obj) {
      if (!obj || typeof obj !== "object") return;
      const type = obj.type;
      const subtype = obj.subtype || obj.event || obj.kind;
      if (typeof type === "string") sawStreamJson = true;

      // 1. Grok Build `streaming-json` (ACP-derived) events
      if (type === "text" && typeof obj.data === "string") {
        sawToolOrAssistant = true;
        thinkingNotifiedForStep = false;
        currentStepText += obj.data;
        if (currentStepText.trim()) {
          finalStepText = currentStepText;
          lastNonEmptyText = currentStepText;
        }
        return;
      }

      if (type === "thought") {
        if (!thinkingNotifiedForStep) {
          thinkingNotifiedForStep = true;
          if (Date.now() - lastProgressAt > 8000) {
            writeProgress("thinking…", { minIntervalMs: 0 });
          }
        }
        return;
      }

      if (type === "plan" && Array.isArray(obj.entries) && obj.entries.length > 0) {
        const summary = obj.entries
          .slice(0, 4)
          .map((e) => (typeof e === "string" ? e : e?.content || e?.title || ""))
          .filter(Boolean)
          .join("; ");
        if (summary) writeProgress(`plan: ${summary}`, { minIntervalMs: 250 });
        return;
      }

      if (type === "tool_call" && !obj.tool_call) {
        sawToolOrAssistant = true;
        flushPendingNarration();
        thinkingNotifiedForStep = false;
        finalStepText = "";
        currentStepText = "";
        const callId = typeof obj.toolCallId === "string" ? obj.toolCallId : "";
        const tool = obj.toolName || obj.title || obj.kind || "tool";
        const args = sanitizeArgs(obj.rawInput, tool);
        if (callId) activeCalls.set(callId, { tool, args });
        emitOrgOpsEvent(
          "tool.started",
          {
            tool,
            ...(args ? { args } : {}),
            ...(callId ? { callId } : {}),
          },
          summarizeToolLine(tool, args, "started"),
        );
        if (obj.status === "completed" || obj.status === "failed" || obj.status === "error") {
          const out = extractAcpOutput(obj);
          if (obj.status === "completed") {
            emitOrgOpsEvent(
              "tool.executed",
              { tool, ...(args ? { args } : {}), ...(out !== undefined ? { output: out } : {}), ...(callId ? { callId } : {}) },
              summarizeToolLine(tool, args, "executed", out),
            );
          } else {
            emitOrgOpsEvent(
              "tool.failed",
              { tool, ...(args ? { args } : {}), error: out || "Tool call failed", ...(callId ? { callId } : {}) },
              summarizeToolLine(tool, args, "failed", out),
            );
          }
          if (callId) activeCalls.delete(callId);
        }
        return;
      }

      if (type === "tool_call_update") {
        sawToolOrAssistant = true;
        const callId = typeof obj.toolCallId === "string" ? obj.toolCallId : "";
        const prev = callId ? activeCalls.get(callId) : undefined;
        const tool = obj.toolName || prev?.tool || obj.title || obj.kind || "tool";
        const args = sanitizeArgs(obj.rawInput, tool) || prev?.args;
        const status = typeof obj.status === "string" ? obj.status.toLowerCase() : "";

        if (status === "completed") {
          if (callId) activeCalls.delete(callId);
          const output = extractAcpOutput(obj);
          emitOrgOpsEvent(
            "tool.executed",
            {
              tool,
              ...(args ? { args } : {}),
              ...(output !== undefined ? { output } : {}),
              ...(callId ? { callId } : {}),
            },
            summarizeToolLine(tool, args, "executed", output),
          );
        } else if (status === "failed" || status === "error" || status === "cancelled" || status === "denied") {
          if (callId) activeCalls.delete(callId);
          const errText = extractAcpOutput(obj) || `Tool ${status}`;
          emitOrgOpsEvent(
            "tool.failed",
            {
              tool,
              ...(args ? { args } : {}),
              error: errText,
              ...(callId ? { callId } : {}),
            },
            summarizeToolLine(tool, args, "failed", errText),
          );
        }
        return;
      }

      if (type === "end") {
        const text = textFromContent(obj.text ?? obj.result);
        if (text && text.trim()) resultText = text;
        return;
      }

      if (type === "error") {
        const msg = compact(obj.message || obj.error || obj, 600);
        if (msg) streamError = streamError ? `${streamError}\n${msg}` : msg;
        return;
      }

      // 2. Grok Build 2.0 Cursor-compatible `stream-json` & `streaming-messages-json` events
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

      if (type === "tool_call" && obj.tool_call) {
        sawToolOrAssistant = true;
        flushPendingNarration();
        thinkingNotifiedForStep = false;
        const callId = typeof obj.call_id === "string" ? obj.call_id : "";
        const info = extractCursorToolCall(obj);
        if (!info) return;

        if (subtype === "started") {
          finalStepText = "";
          currentStepText = "";
          if (callId) activeCalls.set(callId, { tool: info.tool, args: info.args });
          emitOrgOpsEvent(
            "tool.started",
            { tool: info.tool, ...(info.args ? { args: info.args } : {}), ...(callId ? { callId } : {}) },
            summarizeToolLine(info.tool, info.args, "started"),
          );
        } else if (subtype === "completed") {
          const prev = callId ? activeCalls.get(callId) : undefined;
          if (callId) activeCalls.delete(callId);
          const args = info.args || prev?.args;
          if (info.failed) {
            emitOrgOpsEvent(
              "tool.failed",
              { tool: info.tool, ...(args ? { args } : {}), error: info.error || "Tool call failed", ...(callId ? { callId } : {}) },
              summarizeToolLine(info.tool, args, "failed", info.error),
            );
          } else {
            emitOrgOpsEvent(
              "tool.executed",
              { tool: info.tool, ...(args ? { args } : {}), ...(info.output !== undefined ? { output: info.output } : {}), ...(callId ? { callId } : {}) },
              summarizeToolLine(info.tool, args, "executed", info.output),
            );
          }
        }
        return;
      }

      if (type === "assistant") {
        const blocks = Array.isArray(obj.message?.content) ? obj.message.content : null;
        if (blocks) {
          const textParts = [];
          const toolUses = [];
          for (const block of blocks) {
            if (!block || typeof block !== "object") continue;
            if (block.type === "text" && typeof block.text === "string") {
              textParts.push(block.text);
            } else if (block.type === "tool_use" || block.type === "server_tool_use") {
              toolUses.push(block);
            }
          }
          const combinedText = textParts.join("");
          if (toolUses.length > 0) {
            sawToolOrAssistant = true;
            if (combinedText.trim()) flushNarration(combinedText);
            finalStepText = "";
            currentStepText = "";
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
            return;
          }
          if (combinedText) {
            sawToolOrAssistant = true;
            const hasModelCallId = typeof obj.model_call_id === "string" && obj.model_call_id.length > 0;
            const hasTimestamp = typeof obj.timestamp_ms === "number";
            if (hasModelCallId) {
              if (combinedText.trim()) {
                finalStepText = combinedText;
                lastNonEmptyText = combinedText;
                pendingNarration = combinedText;
              }
              currentStepText = "";
            } else if (!hasTimestamp) {
              if (combinedText.trim()) {
                finalStepText = combinedText;
                lastNonEmptyText = combinedText;
              }
              currentStepText = "";
            } else {
              currentStepText += combinedText;
            }
          }
          return;
        }
        const text = textFromContent(obj.content ?? obj.text);
        if (text) {
          sawToolOrAssistant = true;
          finalStepText = text;
          lastNonEmptyText = text;
        }
        return;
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
        return;
      }

      if (type === "result") {
        const text = textFromContent(obj.result ?? obj.text ?? obj.response ?? obj.final);
        if (text && text.trim()) resultText = text;
        if (obj.is_error && Array.isArray(obj.errors) && obj.errors.length > 0) {
          streamError = compact(obj.errors.join("; "), 600);
        }
        return;
      }

      if (type === "retry" || type === "connection") {
        const detail = compact(obj.reason || obj.message || obj.error || subtype || type, 300);
        writeProgress(`${type}: ${detail}`, { minIntervalMs: 0 });
      }
    }

    const args = [
      "--prompt-file",
      promptFilePath,
      "--yolo",
      "--no-auto-update",
      ...(!hasExplicitFormatFlag(extraArgs) ? ["--output-format", outputFormat] : []),
      ...(sessionFlag && sessionUuid ? [sessionFlag, sessionUuid] : []),
      ...extraArgs,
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
        stderr: `Could not start Grok Build (${bin}): ${err.message}\n`,
        output: "",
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

      const out = sawStreamJson
        ? (finalStepText || currentStepText || lastNonEmptyText || resultText).trim()
        : plainLines.join("\n").trim();

      const combinedErr = [stderr, streamError].filter(Boolean).join("\n");
      const exitCode = code ?? (signal ? 128 + (constants.signals[signal] ?? 15) : 1);
      resolve({
        code: exitCode,
        enoent: false,
        signal,
        stderr: combinedErr,
        output: out,
        sawToolOrAssistant,
      });
    });
  });
}

async function runWithBinFallback(promptFilePath, sessionFlag, sessionUuid) {
  const candidates = resolveBinCandidates();
  let lastResult;
  for (const candidate of candidates) {
    lastResult = await runOnce(candidate, promptFilePath, sessionFlag, sessionUuid);
    if (!lastResult.enoent) return lastResult;
  }
  return lastResult;
}

const message = loadMessage();
const manageSessions = Boolean(sessionKey) && !stateless && !hasExplicitSessionFlag(extraArgs);
const sessionUuid = manageSessions ? deriveSessionUuid(sessionKey) : "";
const promptFile = preparePromptFile(message);

let result;
try {
  if (manageSessions) {
    result = await runWithBinFallback(promptFile.path, "--resume", sessionUuid);
    if (
      !stopping &&
      result.code !== 0 &&
      !result.sawToolOrAssistant &&
      /(?:not found|no (?:such )?(?:conversation|session)|does not exist|couldn'?t (?:find|load|start) session|unknown session)/i.test(result.stderr)
    ) {
      result = await runWithBinFallback(promptFile.path, "--session-id", sessionUuid);
    }
  } else {
    result = await runWithBinFallback(promptFile.path, "", "");
  }
} finally {
  promptFile.cleanup();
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
  if (result.signal) process.stderr.write(`grok terminated by ${result.signal}\n`);
}

process.exitCode = result.code;
