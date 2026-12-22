#!/usr/bin/env node
// Glue between the OrgOps command harness and Google Antigravity CLI (`agy`):
// keeps one Antigravity conversation per OrgOps session, streams live tool/subagent/progress
// events into the OrgOps channel, redacts secrets, handles GOOGLE_API_KEY -> GEMINI_API_KEY
// with session-scoped --settings '{"modelProvider":"gemini"}', and prints only the clean final reply.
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
const agentName = process.env.ORGOPS_WRAPPED_AGENT_NAME || "Antigravity";
const triggerEventId = process.env.ORGOPS_WRAPPED_TRIGGER_EVENT_ID || "";
const sessionKey = process.env.ORGOPS_WRAPPED_SESSION_ID || "";
const workspaceDir = process.env.ORGOPS_WRAPPED_WORKSPACE_PATH || process.cwd();
const stateless = process.env.ANTIGRAVITY_STATELESS === "1";
const useAccountAuth = process.env.ANTIGRAVITY_USE_ACCOUNT_AUTH === "1";
const disableSlashCommands = process.env.ANTIGRAVITY_DISABLE_SLASH_COMMANDS === "1";
const canEmitOrgOpsEvents = Boolean(apiBaseUrl && runnerToken && channelId);
const progressPrefix = process.env.ANTIGRAVITY_PROGRESS_PREFIX ?? "⏳ Antigravity";
const extraArgs = process.argv.slice(2);

const hasExplicitSettingsFlag = extraArgs.some(
  (arg) => arg === "--settings" || arg.startsWith("--settings="),
);

// Map GOOGLE_API_KEY -> GEMINI_API_KEY and pass session-scoped --settings '{"modelProvider":"gemini"}'
// so headless API-key auth never mutates the user's ~/.gemini/antigravity-cli/settings.json.
let useGeminiApiKeySettings = false;
if (!useAccountAuth) {
  const apiKey = (childEnv.GEMINI_API_KEY || childEnv.GOOGLE_API_KEY || "").trim();
  if (apiKey) {
    childEnv.GEMINI_API_KEY = apiKey;
    useGeminiApiKeySettings = !hasExplicitSettingsFlag;
  }
}

// Collect secret env values so we never echo credentials into channel trace events.
const secretValues = [];
for (const [key, value] of Object.entries(childEnv)) {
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
    .replace(/\b(AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|xai-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|key_[A-Za-z0-9_-]{16,})\b/g, "[REDACTED]");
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

function sessionFilePath() {
  if (!sessionKey || stateless) return "";
  const hash = createHash("sha256").update(sessionKey).digest("hex").slice(0, 24);
  return join(workspaceDir, ".orgops-antigravity-sessions", `${hash}.conversation`);
}

function readSavedConversationId() {
  const file = sessionFilePath();
  if (!file || !existsSync(file)) return "";
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
}

function saveConversationId(conversationId) {
  const file = sessionFilePath();
  if (!file || !conversationId) return;
  try {
    mkdirSync(join(workspaceDir, ".orgops-antigravity-sessions"), { recursive: true });
    writeFileSync(file, `${conversationId}\n`, "utf8");
  } catch {
    // Non-fatal: turn still succeeds even if session file cannot be persisted.
  }
}

function clearSavedConversationId() {
  const file = sessionFilePath();
  if (!file) return;
  try {
    unlinkSync(file);
  } catch {
    // Ignore missing file.
  }
}

function hasExplicitSessionFlag(args) {
  return args.some(
    (arg) =>
      arg === "--conversation" ||
      arg.startsWith("--conversation=") ||
      arg === "--continue" ||
      arg === "-c" ||
      arg === "--resume" ||
      arg === "-r",
  );
}

function resolveBinCandidates() {
  if (process.env.ANTIGRAVITY_BIN) return [process.env.ANTIGRAVITY_BIN];
  const home = childEnv.HOME || homedir();
  const candidates = ["agy"];
  for (const candidate of [
    join(home, ".local", "bin", "agy"),
    join(home, ".antigravity", "bin", "agy"),
    "/usr/local/bin/agy",
  ]) {
    if (existsSync(candidate) && !candidates.includes(candidate)) {
      candidates.push(candidate);
    }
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

function normalizeToolName(raw) {
  if (!raw || typeof raw !== "string") return "tool";
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase();
}

function sanitizeArgs(rawArgs, toolName) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return undefined;
  const out = {};
  const priorityKeys = [
    "CommandLine", "command", "Cwd", "cwd", "workingDirectory", "working_directory",
    "TargetFile", "AbsolutePath", "FilePath", "file_path", "Path", "path",
    "SearchPath", "Query", "query", "Pattern", "pattern", "Glob", "glob",
    "Url", "url", "Description", "description", "Name", "name",
  ];
  const skipKeys = new Set([
    "CodeContent", "FileContent", "Content", "content", "ReplacementContent",
    "TargetContent", "ReplacementChunks", "file_text", "fileText", "new_string", "old_string",
  ]);
  for (const key of priorityKeys) {
    if (rawArgs[key] !== undefined && rawArgs[key] !== "" && rawArgs[key] !== null) {
      const val = rawArgs[key];
      const normKey =
        key === "CommandLine"
          ? "command"
          : key === "TargetFile" || key === "AbsolutePath" || key === "FilePath"
            ? "path"
            : key.toLowerCase();
      out[normKey] = typeof val === "string" ? compact(val, 400) : val;
    }
  }
  if (Object.keys(out).length === 0) {
    for (const [key, val] of Object.entries(rawArgs)) {
      if (skipKeys.has(key) || val === undefined || val === null || val === "") continue;
      out[key] = compact(val, 300);
      if (Object.keys(out).length >= 6) break;
    }
  }
  if (/(?:write|edit|replace)/i.test(toolName)) {
    delete out.content;
    delete out.codecontent;
    delete out.filecontent;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function summarizeToolLine(tool, args, phase, outputOrError) {
  const detail =
    args?.command || args?.path || args?.pattern || args?.query || args?.url || args?.description || "";
  if (phase === "started") {
    return detail ? `running ${tool}: ${compact(detail, 260)}` : `running ${tool}`;
  }
  if (phase === "failed") {
    return `${tool} failed: ${compact(outputOrError || "error", 300)}`;
  }
  return outputOrError ? `${tool} done: ${compact(outputOrError, 260)}` : `${tool} done`;
}

let activeChild = null;
let stopping = false;

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    stopping = true;
    activeChild?.kill(sig);
  });
}

function runOnce(bin, message, resumeConversationId) {
  return new Promise((resolve) => {
    const startedSteps = new Map();
    const completedSteps = new Set();
    const responseBuffers = new Map();
    let activeResponseStep = null;
    let finalStepText = "";
    let lastNonEmptyText = "";
    let pendingNarration = "";
    let resultText = "";
    let resultError = "";
    let resultStatus = "";
    let observedConversationId = "";
    let sawStreamJson = false;
    let sawToolOrAssistant = false;
    let plainLines = [];
    let stderr = "";
    let carry = "";

    function flushPendingNarration() {
      if (pendingNarration.trim()) {
        writeProgress(pendingNarration, { minIntervalMs: 0, prefix: "💬 Antigravity" });
        pendingNarration = "";
      }
    }

    function maybeCapture(obj) {
      if (!obj || typeof obj !== "object" || typeof obj.event !== "string") return false;
      sawStreamJson = true;

      if (typeof obj.conversation_id === "string" && obj.conversation_id) {
        observedConversationId = obj.conversation_id;
      }

      if (obj.event === "init") {
        const init = obj.init || {};
        const model = typeof init.model === "string" && init.model ? ` (${init.model})` : "";
        const agentLabel = typeof init.agent === "string" && init.agent ? ` [${init.agent}]` : "";
        writeProgress(`started${model}${agentLabel}`, { minIntervalMs: 0 });
        return true;
      }

      if (obj.event === "step_update" && obj.step_update && typeof obj.step_update === "object") {
        const step = obj.step_update;
        if (typeof step.conversation_id === "string" && step.conversation_id) {
          observedConversationId = step.conversation_id;
        }
        const stepIdx = step.step_index ?? `step-${startedSteps.size}`;
        const state = String(step.state || "").toUpperCase();
        const stepType = String(step.step_type || "").toLowerCase();

        if (stepType === "agent_response") {
          sawToolOrAssistant = true;
          const delta = typeof step.text_delta === "string" ? step.text_delta : "";
          const prev = responseBuffers.get(stepIdx) || "";
          const next = prev + delta;
          responseBuffers.set(stepIdx, next);
          activeResponseStep = stepIdx;
          if (next.trim()) {
            finalStepText = next;
            lastNonEmptyText = next;
            pendingNarration = next;
          }
          return true;
        }

        if (stepType === "tool" || step.tool_info) {
          sawToolOrAssistant = true;
          flushPendingNarration();
          finalStepText = "";

          const info = step.tool_info || {};
          const tool = normalizeToolName(info.name || step.tool_name || "tool");
          const callId = `step-${stepIdx}`;
          const args = sanitizeArgs(info.parameters, tool);

          if (!startedSteps.has(stepIdx)) {
            startedSteps.set(stepIdx, { tool, args, callId });
            emitOrgOpsEvent(
              "tool.started",
              { tool, ...(args ? { args } : {}), callId },
              summarizeToolLine(tool, args, "started"),
            );
          }

          if (state === "DONE" && !completedSteps.has(stepIdx)) {
            completedSteps.add(stepIdx);
            const prev = startedSteps.get(stepIdx);
            const effectiveTool = prev?.tool || tool;
            const effectiveArgs = args || prev?.args;
            const errObj = info.error;
            if (errObj) {
              const errMsg = compact(
                typeof errObj === "string" ? errObj : errObj.message || errObj.type || errObj,
                600,
              );
              emitOrgOpsEvent(
                "tool.failed",
                {
                  tool: effectiveTool,
                  ...(effectiveArgs ? { args: effectiveArgs } : {}),
                  error: errMsg || "Tool call failed",
                  callId,
                },
                summarizeToolLine(effectiveTool, effectiveArgs, "failed", errMsg),
              );
            } else {
              const output = info.output !== undefined ? compact(info.output, 600) : undefined;
              emitOrgOpsEvent(
                "tool.executed",
                {
                  tool: effectiveTool,
                  ...(effectiveArgs ? { args: effectiveArgs } : {}),
                  ...(output ? { output } : {}),
                  callId,
                },
                summarizeToolLine(effectiveTool, effectiveArgs, "executed", output),
              );
            }
          }
          return true;
        }

        if (
          step.subagent_info &&
          Array.isArray(step.subagent_info.subagents) &&
          step.subagent_info.subagents.length > 0
        ) {
          sawToolOrAssistant = true;
          flushPendingNarration();
          finalStepText = "";

          const firstSub = step.subagent_info.subagents[0] || {};
          const tool = `subagent_${normalizeToolName(firstSub.type_name || firstSub.role || "worker")}`;
          const callId = `step-${stepIdx}`;
          const args = sanitizeArgs(
            { role: firstSub.role, count: step.subagent_info.subagents.length },
            tool,
          );
          if (!startedSteps.has(stepIdx)) {
            startedSteps.set(stepIdx, { tool, args, callId });
            emitOrgOpsEvent(
              "tool.started",
              { tool, ...(args ? { args } : {}), callId },
              summarizeToolLine(tool, args, "started"),
            );
          }
          if (state === "DONE" && !completedSteps.has(stepIdx)) {
            completedSteps.add(stepIdx);
            emitOrgOpsEvent(
              "tool.executed",
              { tool, ...(args ? { args } : {}), callId },
              summarizeToolLine(tool, args, "executed"),
            );
          }
          return true;
        }

        if (stepType === "checkpoint" && state === "DONE") {
          writeProgress("checkpoint", { minIntervalMs: 0 });
        }
        return true;
      }

      if (obj.event === "result" && obj.result && typeof obj.result === "object") {
        const res = obj.result;
        if (typeof res.conversation_id === "string" && res.conversation_id) {
          observedConversationId = res.conversation_id;
        }
        if (typeof res.status === "string") resultStatus = res.status.toUpperCase();
        if (typeof res.response === "string" && res.response.trim()) {
          resultText = res.response;
        }
        if (typeof res.error === "string" && res.error.trim()) {
          resultError = res.error.trim();
        }
        return true;
      }

      return true;
    }

    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--dangerously-skip-permissions",
      ...(disableSlashCommands ? ["--disable-slash-commands"] : []),
      ...(useGeminiApiKeySettings ? ["--settings", JSON.stringify({ modelProvider: "gemini" })] : []),
      ...(resumeConversationId ? ["--conversation", resumeConversationId] : []),
      ...extraArgs,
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
        if (!trimmed) continue;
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
        stderr: `Could not start Antigravity CLI (${bin}): ${err.message}\n`,
        output: "",
        observedConversationId: "",
        sawToolOrAssistant: false,
        resultError: "",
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

      const activeStepText =
        activeResponseStep !== null ? responseBuffers.get(activeResponseStep) || "" : "";
      const out = sawStreamJson
        ? (finalStepText || resultText || activeStepText || lastNonEmptyText).trim()
        : plainLines.join("\n").trim();

      let exitCode = code ?? (signal ? 128 + (constants.signals[signal] ?? 15) : 1);
      if (exitCode === 0 && resultStatus && resultStatus !== "SUCCESS") {
        exitCode = 1;
      }
      if (resultError && !stderr.includes(resultError)) {
        stderr = stderr ? `${stderr.trimEnd()}\n${resultError}\n` : `${resultError}\n`;
      }

      resolve({
        code: exitCode,
        enoent: false,
        signal,
        stderr,
        output: out,
        observedConversationId,
        sawToolOrAssistant,
        resultError,
      });
    });

    // Send prompt as a single stream-json user event on stdin, then close stdin so agy exits after the turn.
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify({ event: "user", message: { content: message } })}\n`);
  });
}

async function runWithBinFallback(message, resumeConversationId) {
  const candidates = resolveBinCandidates();
  let lastResult;
  for (const candidate of candidates) {
    lastResult = await runOnce(candidate, message, resumeConversationId);
    if (!lastResult.enoent) return lastResult;
  }
  return lastResult;
}

const message = loadMessage();
const manageSessions = Boolean(sessionKey) && !stateless && !hasExplicitSessionFlag(extraArgs);
const savedConversationId = manageSessions ? readSavedConversationId() : "";

let result = await runWithBinFallback(message, savedConversationId);

// If resuming a saved conversation failed before any work happened because it is gone/corrupt, retry fresh once.
if (
  !stopping &&
  savedConversationId &&
  result.code !== 0 &&
  !result.sawToolOrAssistant &&
  /(?:not found|no (?:such )?(?:chat|session|conversation)|invalid (?:chat|session|conversation)|cannot resume|does not exist)/i.test(
    `${result.stderr}\n${result.resultError}`,
  )
) {
  clearSavedConversationId();
  result = await runWithBinFallback(message, "");
}

if (manageSessions && result.code === 0 && result.observedConversationId) {
  saveConversationId(result.observedConversationId);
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
  if (result.signal) process.stderr.write(`agy terminated by ${result.signal}\n`);
}

process.exitCode = result.code;
