import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWrappedAgentTurn } from "./wrapped-runtime";
import type { Agent, Event } from "./types";

// Runs the recipe documented in skills/antigravity/SKILL.md through the real command
// harness, with a fake `agy` binary emitting real Antigravity stream-json NDJSON events.
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const skillDoc = readFileSync(join(projectRoot, "skills/antigravity/SKILL.md"), "utf8");

function documentedConfig() {
  const blocks = [...skillDoc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
  const create = blocks.find((block) => block.wrappedConfig?.kind === "antigravity");
  if (!create) throw new Error("SKILL.md has no agents_create example for kind antigravity");
  return create.wrappedConfig;
}

const FAKE_AGY = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const state = process.env.FAKE_AGY_STATE;
const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const log = (entry) => appendFileSync(join(state, "calls.jsonl"), JSON.stringify(entry) + "\\n");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const stdinRaw = readFileSync(0, "utf8").trim();
let message = "";
if (stdinRaw) {
  const parsed = JSON.parse(stdinRaw.split(/\\r?\\n/)[0]);
  message = parsed?.message?.content ?? "";
}
log({
  argv,
  message,
  envMessagePresent: "ORGOPS_WRAPPED_MESSAGE" in process.env,
  geminiKey: process.env.GEMINI_API_KEY || "",
});

if (message === "sleep") {
  process.on("SIGTERM", () => {
    log({ terminated: true });
    process.exit(143);
  });
  setInterval(() => {}, 1000);
} else {
  let convId = flag("--conversation");
  if (convId) {
    const file = join(state, convId + ".json");
    if (!existsSync(file)) {
      emit({
        event: "result",
        result: {
          conversation_id: convId,
          status: "ERROR",
          response: "",
          error: "conversation not found: " + convId,
        },
      });
      process.exit(1);
    }
  } else {
    convId = randomUUID();
  }

  const file = join(state, convId + ".json");
  const history = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  history.push(message);
  writeFileSync(file, JSON.stringify(history));

  emit({
    event: "init",
    conversation_id: convId,
    init: { cwd: process.cwd(), model: flag("--model") || "gemini-4-neon-high", permission_mode: "always-proceed" },
  });
  emit({
    event: "step_update",
    step_update: { conversation_id: convId, step_index: 0, state: "DONE", step_type: "user_input" },
  });

  if (message === "tools") {
    const secret = process.env.FAKE_SECRET_TOKEN || "";
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "Checking files with " + secret,
      },
    });
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { name: "run_command", parameters: { CommandLine: "echo hi " + secret } },
      },
    });
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "echo hi " + secret },
          output: "hi " + secret + "\\n",
        },
      },
    });
    // Fast tool arriving directly in DONE state with error
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 3,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        tool_info: {
          name: "read_file",
          parameters: { TargetFile: "missing.txt" },
          error: { type: "NOT_FOUND", message: "ENOENT missing.txt" },
        },
      },
    });
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 4,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "Clean ",
      },
    });
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 4,
        state: "DONE",
        step_type: "agent_response",
        text_delta: "final answer.",
      },
    });
    emit({
      event: "result",
      result: {
        conversation_id: convId,
        status: "SUCCESS",
        response: "Clean final answer.\\n",
        duration_seconds: 1.2,
        num_turns: 1,
      },
    });
  } else {
    const reply = "turn " + history.length + ": " + message;
    emit({
      event: "step_update",
      step_update: {
        conversation_id: convId,
        step_index: 1,
        state: "DONE",
        step_type: "agent_response",
        text_delta: reply,
      },
    });
    emit({
      event: "result",
      result: {
        conversation_id: convId,
        status: "SUCCESS",
        response: reply + "\\n",
        duration_seconds: 0.4,
        num_turns: history.length,
      },
    });
  }
}
`;

let dir: string;
let server: Server | undefined;
let apiUrl = "";
let postedEvents: any[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orgops-antigravity-skill-"));
  mkdirSync(join(dir, "state"));
  mkdirSync(join(dir, "workspace"));
  mkdirSync(join(dir, "home"));
  writeFileSync(join(dir, "agy"), FAKE_AGY);
  chmodSync(join(dir, "agy"), 0o755);
  postedEvents = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/api/events") {
        postedEvents.push({ headers: req.headers, body: JSON.parse(body) });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  apiUrl = typeof addr === "object" && addr ? `http://127.0.0.1:${addr.port}` : "";
});

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
  }
  rmSync(dir, { recursive: true, force: true });
});

function agentFrom(
  config: any,
  runtime: Record<string, unknown> = {},
  extraEnv: Record<string, string> = {},
): Agent {
  const env = {
    ANTIGRAVITY_BIN: join(dir, "agy"),
    ANTIGRAVITY_SETTINGS_PATH: join(dir, "home", ".gemini", "antigravity-cli", "settings.json"),
    FAKE_AGY_STATE: join(dir, "state"),
    ORGOPS_API_URL: apiUrl,
    ORGOPS_RUNNER_TOKEN: "runner-secret-token-1234",
    ...extraEnv,
  };
  return {
    name: "AntigravityCoder",
    workspacePath: join(dir, "workspace"),
    modelId: "wrapped:none",
    desiredState: "RUNNING",
    runtimeState: "RUNNING",
    mode: "WRAPPED",
    wrappedConfig: { ...config, runtime: { ...config.runtime, env, ...runtime } },
  };
}

async function turn(agent: Agent, channelId: string, text: string, secrets: Record<string, string> = {}) {
  const emitted: any[] = [];
  const event: Event = {
    id: `evt-${Math.random()}`,
    type: "message.created",
    payload: { text },
    source: "human:alice",
    channelId,
    createdAt: Date.now(),
  };
  const ctx = {
    projectRoot,
    api: {
      emitEvent: async (outbound: unknown) => {
        emitted.push(outbound);
      },
      getPackageSecretsEnv: async () => secrets,
    },
  };
  const error = await runWrappedAgentTurn(ctx, agent, [event]).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const reply = emitted.find((outbound) => outbound.type === "message.created")?.payload?.text;
  const failed = emitted.find((outbound) => outbound.type === "wrapper.turn.failed")?.payload;
  return { reply, failed, error, emitted };
}

type Call = {
  argv?: string[];
  message?: string;
  envMessagePresent?: boolean;
  geminiKey?: string;
  terminated?: boolean;
};

function calls(): Call[] {
  const file = join(dir, "state/calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

const valueOf = (argv: string[] | undefined, name: string) =>
  argv && argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;

describe.skipIf(process.platform === "win32")("antigravity skill recipe", () => {
  it("persists one Antigravity conversation per channel, resumes on later turns, and recovers stale sessions", async () => {
    const agent = agentFrom(documentedConfig());

    expect((await turn(agent, "chan-1", "remember PELICAN")).reply).toBe("turn 1: remember PELICAN");
    expect((await turn(agent, "chan-1", "what word?")).reply).toBe("turn 2: what word?");
    expect((await turn(agent, "chan-2", "what word?")).reply).toBe("turn 1: what word?");

    const [first, second, other] = calls();
    expect(valueOf(first.argv, "--conversation")).toBeUndefined();
    const resumedId = valueOf(second.argv, "--conversation");
    expect(resumedId).toBeTruthy();
    expect(valueOf(other.argv, "--conversation")).toBeUndefined();
    expect(first.envMessagePresent).toBe(false);

    // Delete the server-side conversation file to simulate a stale ID; next turn recovers cleanly.
    rmSync(join(dir, "state", `${resumedId}.json`));
    expect((await turn(agent, "chan-1", "after reset")).reply).toBe("turn 1: after reset");
    const all = calls();
    expect(valueOf(all.at(-2)?.argv, "--conversation")).toBe(resumedId);
    expect(valueOf(all.at(-1)?.argv, "--conversation")).toBeUndefined();
  });

  it("maps GOOGLE_API_KEY to GEMINI_API_KEY and passes session-scoped --settings modelProvider=gemini", async () => {
    const agent = agentFrom(documentedConfig());
    const { reply, error } = await turn(agent, "chan-auth", "hi", {
      GOOGLE_API_KEY: "AIzaSyFakeTestKeyForAntigravity123456",
    });

    expect(error).toBeUndefined();
    expect(reply).toBe("turn 1: hi");
    expect(calls()[0].geminiKey).toBe("AIzaSyFakeTestKeyForAntigravity123456");
    expect(valueOf(calls()[0].argv, "--settings")).toBe('{"modelProvider":"gemini"}');
  });

  it("streams live tool events, redacts secrets, and outputs only the clean final answer", async () => {
    const secret = "AIzaSySuperSecretTokenValue9876543210";
    const agent = agentFrom(documentedConfig(), {}, { FAKE_SECRET_TOKEN: secret });

    const { reply, error } = await turn(agent, "chan-stream", "tools");

    expect(error).toBeUndefined();
    expect(reply).toBe("Clean final answer.");

    const types = postedEvents.map((e) => e.body.type);
    expect(types).toEqual(["tool.started", "tool.executed", "tool.started", "tool.failed"]);
    expect(postedEvents[0].headers["x-orgops-runner-token"]).toBe("runner-secret-token-1234");
    expect(postedEvents[0].body.payload.tool).toBe("run_command");
    expect(postedEvents[0].body.payload.args.command).toContain("[REDACTED]");
    expect(postedEvents[1].body.payload.output).toContain("[REDACTED]");
    expect(postedEvents[3].body.payload.tool).toBe("read_file");
    expect(postedEvents[3].body.payload.error).toContain("ENOENT");
    expect(JSON.stringify(postedEvents)).not.toContain(secret);
  });

  it("passes prompts starting with dashes or slashes safely via stdin stream-json and forwards runtime.args", async () => {
    const agent = agentFrom(documentedConfig(), { args: ["--model", "gemini-4-neon-xhigh"] });
    const text = "--model=evil /model $(touch pwned) `id`; \"quoted\"";

    const { reply } = await turn(agent, "chan-flags", text);

    expect(reply).toBe(`turn 1: ${text}`);
    expect(calls()[0].argv).toEqual(
      expect.arrayContaining([
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--dangerously-skip-permissions",
        "--model",
        "gemini-4-neon-xhigh",
      ]),
    );
    expect(calls()[0].message).toBe(text);
    expect(existsSync(join(dir, "workspace/pwned"))).toBe(false);
  });

  it("stops agy when the runner times out the turn", async () => {
    const config = documentedConfig();
    expect(config.runtime.command).toMatch(/^exec node /);
    const agent = agentFrom(config, { timeoutMs: 1500 });

    expect((await turn(agent, "chan-timeout", "sleep")).failed.timedOut).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls().at(-1)).toEqual({ terminated: true });
  }, 15_000);
});
