import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWrappedAgentTurn } from "./wrapped-runtime";
import type { Agent, Event } from "./types";

// Runs the recipe documented in skills/grok-build/SKILL.md through the real command
// harness, with a fake `grok` that supports --resume / --session-id / --prompt-file
// and emits both `streaming-json` and `stream-json` formats.
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const skillDoc = readFileSync(join(projectRoot, "skills/grok-build/SKILL.md"), "utf8");

function documentedConfig() {
  const blocks = [...skillDoc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
  const create = blocks.find((block) => block.wrappedConfig?.kind === "grok-build");
  if (!create) throw new Error("SKILL.md has no agents_create example for kind grok-build");
  return create.wrappedConfig;
}

const FAKE_GROK = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const state = process.env.FAKE_GROK_STATE;
const argv = process.argv.slice(2);
const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const log = (entry) => appendFileSync(join(state, "calls.jsonl"), JSON.stringify(entry) + "\\n");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const promptFile = flag("--prompt-file");
const message = promptFile ? readFileSync(promptFile, "utf8") : "";
const format = flag("--output-format") || "streaming-json";
log({ argv, message, format, envMessagePresent: "ORGOPS_WRAPPED_MESSAGE" in process.env });

const resume = flag("--resume");
const id = resume ?? flag("--session-id");
const file = join(state, id + ".json");

const waitForStop = (then) => {
  process.on("SIGTERM", () => {
    log({ terminated: true });
    then();
  });
  setInterval(() => {}, 1000);
};

if (resume && !existsSync(file)) {
  const missing = () => {
    emit({ type: "error", message: "Session not found: " + id });
    process.exit(1);
  };
  if (message === "slow") waitForStop(missing);
  else missing();
} else if (!resume && existsSync(file)) {
  emit({ type: "error", message: "Session ID already in use: " + id });
  process.exit(1);
} else if (message === "sleep") {
  waitForStop(() => process.exit(143));
} else {
  const history = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  history.push(message);
  writeFileSync(file, JSON.stringify(history));

  if (message === "fail") {
    emit({ type: "error", message: "Reached max turns (1)" });
    process.exit(1);
  }

  if (message === "tools" && format === "streaming-json") {
    const secret = process.env.FAKE_SECRET_TOKEN || "";
    emit({ type: "thought", data: "Inspecting workspace..." });
    emit({ type: "plan", entries: [{ content: "Read config" }, { content: "Run tests" }] });
    emit({ type: "text", data: "Running check with " + secret });
    emit({
      type: "tool_call",
      toolCallId: "call_1",
      toolName: "run_terminal_cmd",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "npm test --token=" + secret },
    });
    emit({
      type: "tool_call_update",
      toolCallId: "call_1",
      status: "completed",
      rawOutput: { stdout: "all green " + secret },
    });
    emit({
      type: "tool_call",
      toolCallId: "call_2",
      toolName: "read_file",
      kind: "read",
      status: "in_progress",
      rawInput: { path: "missing.ts" },
    });
    emit({
      type: "tool_call_update",
      toolCallId: "call_2",
      status: "failed",
      rawOutput: { error: "File not found" },
    });
    emit({ type: "text", data: "Final " });
    emit({ type: "text", data: "Grok answer." });
    emit({ type: "end", stopReason: "end_turn", sessionId: id });
  } else if (message === "tools" && format === "stream-json") {
    emit({ type: "system", subtype: "init", model: "grok-4.6", session_id: id });
    emit({
      type: "tool_call",
      subtype: "started",
      call_id: "c1",
      tool_call: { readToolCall: { args: { path: "README.md" } } },
    });
    emit({
      type: "tool_call",
      subtype: "completed",
      call_id: "c1",
      tool_call: { readToolCall: { args: { path: "README.md" }, result: { success: { totalLines: 12 } } } },
    });
    emit({ type: "assistant", model_call_id: "mc1", message: { role: "assistant", content: [{ type: "text", text: "Grok 2.0 stream-json reply." }] } });
    emit({ type: "result", subtype: "success", session_id: id, result: "Grok 2.0 stream-json reply." });
  } else {
    const reply = "turn " + history.length + ": " + message;
    emit({ type: "text", data: reply });
    emit({ type: "end", stopReason: "end_turn", sessionId: id });
  }
}
`;

let dir: string;
let server: Server | undefined;
let apiUrl = "";
let postedEvents: any[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orgops-grok-build-skill-"));
  mkdirSync(join(dir, "state"));
  mkdirSync(join(dir, "workspace"));
  writeFileSync(join(dir, "grok"), FAKE_GROK);
  chmodSync(join(dir, "grok"), 0o755);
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

function agentFrom(config: any, runtime: Record<string, unknown> = {}, extraEnv: Record<string, string> = {}): Agent {
  const env = {
    GROK_BUILD_BIN: join(dir, "grok"),
    FAKE_GROK_STATE: join(dir, "state"),
    ORGOPS_API_URL: apiUrl,
    ORGOPS_RUNNER_TOKEN: "runner-secret-token-5678",
    ...extraEnv,
  };
  return {
    name: "GrokCoder",
    workspacePath: join(dir, "workspace"),
    modelId: "wrapped:none",
    desiredState: "RUNNING",
    runtimeState: "RUNNING",
    mode: "WRAPPED",
    wrappedConfig: { ...config, runtime: { ...config.runtime, env, ...runtime } },
  };
}

async function turn(agent: Agent, channelId: string, text: string) {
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
      getPackageSecretsEnv: async () => ({}),
    },
  };
  const error = await runWrappedAgentTurn(ctx, agent, [event]).then(
    () => undefined,
    (caught: unknown) => caught,
  );
  const reply = emitted.find((outbound) => outbound.type === "message.created")?.payload?.text;
  const failed = emitted.find((outbound) => outbound.type === "wrapper.turn.failed")?.payload;
  return { reply, failed, error };
}

type Call = { argv?: string[]; message?: string; format?: string; envMessagePresent?: boolean; terminated?: boolean };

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
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe.skipIf(process.platform === "win32")("grok-build skill recipe", () => {
  it("starts one Grok Build UUID session per channel and resumes it on later turns", async () => {
    const agent = agentFrom(documentedConfig());

    expect((await turn(agent, "chan-1", "remember PELICAN")).reply).toBe("turn 1: remember PELICAN");
    expect((await turn(agent, "chan-1", "what word?")).reply).toBe("turn 2: what word?");
    expect((await turn(agent, "chan-2", "what word?")).reply).toBe("turn 1: what word?");

    const [missed, created, resumed, , other] = calls();
    const id = valueOf(created.argv, "--session-id");
    expect(id).toMatch(UUID);
    expect(valueOf(missed.argv, "--resume")).toBe(id);
    expect(valueOf(resumed.argv, "--resume")).toBe(id);
    expect(valueOf(other.argv, "--session-id")).not.toBe(id);
    expect(created.argv).toEqual(expect.arrayContaining(["--yolo", "--no-auto-update", "--output-format", "streaming-json"]));
    expect(created.envMessagePresent).toBe(false);
  });

  it("streams ACP streaming-json tool events, redacts secrets, and strips intermediate narration from stdout", async () => {
    const secret = "xai-super-secret-key-9876543210";
    const agent = agentFrom(documentedConfig(), {}, { FAKE_SECRET_TOKEN: secret });

    const { reply, error } = await turn(agent, "chan-stream", "tools");

    expect(error).toBeUndefined();
    expect(reply).toBe("Final Grok answer.");

    const types = postedEvents.map((e) => e.body.type);
    expect(types).toEqual(["tool.started", "tool.executed", "tool.started", "tool.failed"]);
    expect(postedEvents[0].body.payload.tool).toBe("run_terminal_cmd");
    expect(postedEvents[0].body.payload.args.command).toContain("[REDACTED]");
    expect(postedEvents[1].body.payload.output).toContain("[REDACTED]");
    expect(postedEvents[3].body.payload.tool).toBe("read_file");
    expect(postedEvents[3].body.payload.error).toContain("File not found");
    expect(JSON.stringify(postedEvents)).not.toContain(secret);
  });

  it("also parses Grok Build 2.0 stream-json format when GROK_OUTPUT_FORMAT=stream-json", async () => {
    const agent = agentFrom(documentedConfig(), {}, { GROK_OUTPUT_FORMAT: "stream-json" });

    const { reply, error } = await turn(agent, "chan-20", "tools");

    expect(error).toBeUndefined();
    expect(reply).toBe("Grok 2.0 stream-json reply.");
    expect(postedEvents.map((e) => [e.body.type, e.body.payload.tool])).toEqual([
      ["tool.started", "read"],
      ["tool.executed", "read"],
    ]);
  });

  it("passes the prompt via --prompt-file safely and forwards extra runtime.args", async () => {
    const agent = agentFrom(documentedConfig(), { args: ["--model", "grok-4.6"] });
    const text = "--model=evil $(touch pwned) `id`; \"quoted\"";

    const { reply } = await turn(agent, "chan-file", text);

    expect(reply).toBe(`turn 1: ${text}`);
    expect(calls()[1].argv).toEqual(expect.arrayContaining(["--model", "grok-4.6", "--prompt-file"]));
    expect(calls()[1].argv).not.toContain(text);
    expect(existsSync(join(dir, "workspace/pwned"))).toBe(false);
  });

  it("reports a failed resumed turn as it is, without starting a new session", async () => {
    const agent = agentFrom(documentedConfig());
    await turn(agent, "chan-fail", "hello");

    const { failed, error } = await turn(agent, "chan-fail", "fail");

    expect(error).toBeTruthy();
    expect(failed.stderr).toContain("Reached max turns");
    expect(calls().filter((call) => call.argv?.includes("--session-id"))).toHaveLength(1);
  });

  it("stops grok when the runner times out the turn", async () => {
    const config = documentedConfig();
    expect(config.runtime.command).toMatch(/^exec node /);
    const agent = agentFrom(config, { timeoutMs: 1500 });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

    expect((await turn(agent, "chan-t1", "slow")).failed.timedOut).toBe(true);
    await settle();
    expect(calls().filter((call) => call.argv?.includes("--session-id"))).toHaveLength(0);

    await turn(agent, "chan-t2", "hello");
    expect((await turn(agent, "chan-t2", "sleep")).failed.timedOut).toBe(true);
    await settle();
    expect(calls().at(-1)).toEqual({ terminated: true });
  }, 15_000);
});
