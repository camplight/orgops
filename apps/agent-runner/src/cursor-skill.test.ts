import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWrappedAgentTurn } from "./wrapped-runtime";
import type { Agent, Event } from "./types";

// Runs the recipe documented in skills/cursor/SKILL.md through the real command
// harness, with a fake `cursor-agent` that emits real stream-json events.
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const skillDoc = readFileSync(join(projectRoot, "skills/cursor/SKILL.md"), "utf8");

function documentedConfig() {
  const blocks = [...skillDoc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
  const create = blocks.find((block) => block.wrappedConfig?.kind === "cursor");
  if (!create) throw new Error("SKILL.md has no agents_create example for kind cursor");
  return create.wrappedConfig;
}

const FAKE_CURSOR = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const state = process.env.FAKE_CURSOR_STATE;
const argv = process.argv.slice(2);
const sep = argv.indexOf("--");
const opts = sep === -1 ? argv : argv.slice(0, sep);
const message = sep === -1 ? "" : argv.slice(sep + 1).join(" ");
const flag = (name) => (opts.includes(name) ? opts[opts.indexOf(name) + 1] : undefined);
const log = (entry) => appendFileSync(join(state, "calls.jsonl"), JSON.stringify(entry) + "\\n");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
log({ argv, opts, message, envMessagePresent: "ORGOPS_WRAPPED_MESSAGE" in process.env });

if (message === "sleep") {
  process.on("SIGTERM", () => {
    log({ terminated: true });
    process.exit(143);
  });
  setInterval(() => {}, 1000);
} else {
  let chatId = flag("--resume");
  if (chatId) {
    const file = join(state, chatId + ".json");
    if (!existsSync(file)) {
      process.stderr.write("Error: chat not found: " + chatId + "\\n");
      process.exit(1);
    }
  } else {
    chatId = randomUUID();
  }

  const file = join(state, chatId + ".json");
  const history = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  history.push(message);
  writeFileSync(file, JSON.stringify(history));

  emit({ type: "system", subtype: "init", model: "sonnet-4-thinking", session_id: chatId });

  if (message === "tools") {
    const secret = process.env.FAKE_SECRET_TOKEN || "";
    emit({ type: "assistant", model_call_id: "mc1", message: { role: "assistant", content: [{ type: "text", text: "Checking files with " + secret }] } });
    emit({
      type: "tool_call",
      subtype: "started",
      call_id: "c1",
      tool_call: { shellToolCall: { args: { command: "echo hi " + secret } } },
    });
    emit({
      type: "tool_call",
      subtype: "completed",
      call_id: "c1",
      tool_call: { shellToolCall: { args: { command: "echo hi " + secret }, result: { success: { exitCode: 0, stdout: "hi " + secret } } } },
    });
    emit({
      type: "tool_call",
      subtype: "started",
      call_id: "c2",
      tool_call: { readToolCall: { args: { path: "missing.txt" } } },
    });
    emit({
      type: "tool_call",
      subtype: "completed",
      call_id: "c2",
      tool_call: { readToolCall: { args: { path: "missing.txt" }, result: { failure: { error: "ENOENT" } } } },
    });
    emit({ type: "assistant", model_call_id: "mc2", message: { role: "assistant", content: [{ type: "text", text: "Clean final answer." }] } });
    emit({ type: "result", subtype: "success", session_id: chatId, result: "Checking files with " + secret + "Clean final answer." });
  } else {
    const reply = "turn " + history.length + ": " + message;
    emit({ type: "assistant", model_call_id: "mc1", message: { role: "assistant", content: [{ type: "text", text: reply }] } });
    emit({ type: "result", subtype: "success", session_id: chatId, result: reply });
  }
}
`;

let dir: string;
let server: Server | undefined;
let apiUrl = "";
let postedEvents: any[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orgops-cursor-skill-"));
  mkdirSync(join(dir, "state"));
  mkdirSync(join(dir, "workspace"));
  writeFileSync(join(dir, "cursor-agent"), FAKE_CURSOR);
  chmodSync(join(dir, "cursor-agent"), 0o755);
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
    CURSOR_AGENT_BIN: join(dir, "cursor-agent"),
    FAKE_CURSOR_STATE: join(dir, "state"),
    ORGOPS_API_URL: apiUrl,
    ORGOPS_RUNNER_TOKEN: "runner-secret-token-1234",
    ...extraEnv,
  };
  return {
    name: "CursorCoder",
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
  return { reply, failed, error, emitted };
}

type Call = { argv?: string[]; opts?: string[]; message?: string; envMessagePresent?: boolean; terminated?: boolean };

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

describe.skipIf(process.platform === "win32")("cursor skill recipe", () => {
  it("persists one Cursor chat per channel, resumes on later turns, and recovers stale sessions", async () => {
    const agent = agentFrom(documentedConfig());

    expect((await turn(agent, "chan-1", "remember PELICAN")).reply).toBe("turn 1: remember PELICAN");
    expect((await turn(agent, "chan-1", "what word?")).reply).toBe("turn 2: what word?");
    expect((await turn(agent, "chan-2", "what word?")).reply).toBe("turn 1: what word?");

    const [first, second, other] = calls();
    expect(valueOf(first.opts, "--resume")).toBeUndefined();
    const resumedId = valueOf(second.opts, "--resume");
    expect(resumedId).toBeTruthy();
    expect(valueOf(other.opts, "--resume")).toBeUndefined();
    expect(first.envMessagePresent).toBe(false);

    // Delete the server-side session file to simulate a stale chat ID; next turn recovers cleanly.
    rmSync(join(dir, "state", `${resumedId}.json`));
    expect((await turn(agent, "chan-1", "after reset")).reply).toBe("turn 1: after reset");
    const all = calls();
    expect(valueOf(all.at(-2)?.opts, "--resume")).toBe(resumedId);
    expect(valueOf(all.at(-1)?.opts, "--resume")).toBeUndefined();
  });

  it("streams live tool events, redacts secrets, and outputs only the clean final answer", async () => {
    const secret = "sk-super-secret-value-9876543210";
    const agent = agentFrom(documentedConfig(), {}, { FAKE_SECRET_TOKEN: secret });

    const { reply, error } = await turn(agent, "chan-stream", "tools");

    expect(error).toBeUndefined();
    expect(reply).toBe("Clean final answer.");

    const types = postedEvents.map((e) => e.body.type);
    expect(types).toEqual(["tool.started", "tool.executed", "tool.started", "tool.failed"]);
    expect(postedEvents[0].headers["x-orgops-runner-token"]).toBe("runner-secret-token-1234");
    expect(postedEvents[0].body.payload.tool).toBe("shell");
    expect(postedEvents[0].body.payload.args.command).toContain("[REDACTED]");
    expect(postedEvents[1].body.payload.output).toContain("[REDACTED]");
    expect(postedEvents[3].body.payload.tool).toBe("read");
    expect(postedEvents[3].body.payload.error).toContain("ENOENT");
    expect(JSON.stringify(postedEvents)).not.toContain(secret);
  });

  it("passes prompts starting with dashes safely after -- and forwards runtime.args", async () => {
    const agent = agentFrom(documentedConfig(), { args: ["--model", "sonnet-4-thinking"] });
    const text = "--model=evil $(touch pwned) `id`; \"quoted\"";

    const { reply } = await turn(agent, "chan-flags", text);

    expect(reply).toBe(`turn 1: ${text}`);
    expect(calls()[0].opts).toEqual(expect.arrayContaining(["--model", "sonnet-4-thinking", "--output-format", "stream-json"]));
    expect(calls()[0].message).toBe(text);
    expect(existsSync(join(dir, "workspace/pwned"))).toBe(false);
  });

  it("stops cursor-agent when the runner times out the turn", async () => {
    const config = documentedConfig();
    expect(config.runtime.command).toMatch(/^exec node /);
    const agent = agentFrom(config, { timeoutMs: 1500 });

    expect((await turn(agent, "chan-timeout", "sleep")).failed.timedOut).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls().at(-1)).toEqual({ terminated: true });
  }, 15_000);
});
