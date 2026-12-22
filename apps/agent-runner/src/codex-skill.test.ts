import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runWrappedAgentTurn } from "./wrapped-runtime";
import type { Agent, Event } from "./types";

// Runs the recipe documented in skills/codex/SKILL.md through the real command
// harness, with a fake `codex` that emits real `codex exec --json` JSONL events.
const projectRoot = fileURLToPath(new URL("../../..", import.meta.url));
const skillDoc = readFileSync(join(projectRoot, "skills/codex/SKILL.md"), "utf8");

function documentedConfig() {
  const blocks = [...skillDoc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => JSON.parse(match[1]));
  const create = blocks.find((block) => block.wrappedConfig?.kind === "codex");
  if (!create) throw new Error("SKILL.md has no agents_create example for kind codex");
  return create.wrappedConfig;
}

const FAKE_CODEX = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { join } = require("node:path");
const state = process.env.FAKE_CODEX_STATE;
const argv = process.argv.slice(2);
const message = readFileSync(0, "utf8");
const log = (entry) => appendFileSync(join(state, "calls.jsonl"), JSON.stringify(entry) + "\\n");
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

const isResume = argv[0] === "exec" && argv[1] === "resume";
let resumeId;
if (isResume) {
  // Expected shape: exec resume [options...] <threadId> -
  resumeId = argv[argv.length - 2];
}
log({ argv, isResume, resumeId, message, envMessagePresent: "ORGOPS_WRAPPED_MESSAGE" in process.env });

if (message === "sleep") {
  process.on("SIGTERM", () => {
    log({ terminated: true });
    process.exit(143);
  });
  setInterval(() => {}, 1000);
} else {
  let threadId = resumeId;
  if (isResume) {
    const file = join(state, threadId + ".json");
    if (!existsSync(file)) {
      process.stderr.write("Error: session not found: " + threadId + "\\n");
      process.exit(1);
    }
  } else {
    threadId = randomUUID();
  }

  const file = join(state, threadId + ".json");
  const history = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  history.push(message);
  writeFileSync(file, JSON.stringify(history));

  emit({ type: "thread.started", thread_id: threadId });
  emit({ type: "turn.started" });

  if (message === "tools") {
    const secret = process.env.FAKE_SECRET_TOKEN || "";
    emit({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "Checking with " + secret } });
    emit({
      type: "item.started",
      item: { id: "item_1", type: "command_execution", command: "/bin/bash -lc 'echo " + secret + "'", aggregated_output: "", exit_code: null, status: "in_progress" },
    });
    emit({
      type: "item.completed",
      item: { id: "item_1", type: "command_execution", command: "/bin/bash -lc 'echo " + secret + "'", aggregated_output: "ok " + secret + "\\n", exit_code: 0, status: "completed" },
    });
    emit({
      type: "item.started",
      item: { id: "item_2", type: "mcp_tool_call", server: "trello", tool: "list_cards", arguments: { query: "nest" }, status: "in_progress" },
    });
    emit({
      type: "item.completed",
      item: { id: "item_2", type: "mcp_tool_call", server: "trello", tool: "list_cards", arguments: { query: "nest" }, error: { message: "401 unauthorized" }, status: "failed" },
    });
    emit({
      type: "item.completed",
      item: { id: "item_3", type: "file_change", changes: [{ path: "src/app.ts", kind: "update" }], status: "completed" },
    });
    emit({ type: "item.completed", item: { id: "item_4", type: "agent_message", text: "Clean Codex answer." } });
    emit({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 20 } });
  } else if (message === "fail") {
    emit({ type: "error", message: "Reconnecting... 1/5" });
    emit({ type: "turn.failed", error: { message: "Rate limit exceeded" } });
    process.exit(1);
  } else {
    const reply = "turn " + history.length + ": " + message;
    emit({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: reply } });
    emit({ type: "turn.completed", usage: { input_tokens: 50, output_tokens: 10 } });
  }
}
`;

let dir: string;
let server: Server | undefined;
let apiUrl = "";
let postedEvents: any[] = [];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "orgops-codex-skill-"));
  mkdirSync(join(dir, "state"));
  mkdirSync(join(dir, "workspace"));
  writeFileSync(join(dir, "codex"), FAKE_CODEX);
  chmodSync(join(dir, "codex"), 0o755);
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
    CODEX_BIN: join(dir, "codex"),
    FAKE_CODEX_STATE: join(dir, "state"),
    ORGOPS_API_URL: apiUrl,
    ORGOPS_RUNNER_TOKEN: "runner-secret-token-codex",
    ...extraEnv,
  };
  return {
    name: "CodexCoder",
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

type Call = { argv?: string[]; isResume?: boolean; resumeId?: string; message?: string; envMessagePresent?: boolean; terminated?: boolean };

function calls(): Call[] {
  const file = join(dir, "state/calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

describe.skipIf(process.platform === "win32")("codex skill recipe", () => {
  it("persists one Codex thread per channel, resumes on later turns, and recovers stale threads", async () => {
    const agent = agentFrom(documentedConfig());

    expect((await turn(agent, "chan-1", "remember PELICAN")).reply).toBe("turn 1: remember PELICAN");
    expect((await turn(agent, "chan-1", "what word?")).reply).toBe("turn 2: what word?");
    expect((await turn(agent, "chan-2", "what word?")).reply).toBe("turn 1: what word?");

    const [first, second, other] = calls();
    expect(first.isResume).toBe(false);
    expect(second.isResume).toBe(true);
    expect(second.resumeId).toBeTruthy();
    expect(other.isResume).toBe(false);
    expect(first.envMessagePresent).toBe(false);

    // Delete the server-side thread state to simulate a stale thread ID; next turn recovers cleanly.
    rmSync(join(dir, "state", `${second.resumeId}.json`));
    expect((await turn(agent, "chan-1", "after reset")).reply).toBe("turn 1: after reset");
    const all = calls();
    expect(all.at(-2)?.isResume).toBe(true);
    expect(all.at(-2)?.resumeId).toBe(second.resumeId);
    expect(all.at(-1)?.isResume).toBe(false);
  });

  it("streams live tool events, redacts secrets, and outputs only the clean final answer", async () => {
    const secret = "sk-codex-secret-value-9876543210";
    const agent = agentFrom(documentedConfig(), {}, { FAKE_SECRET_TOKEN: secret });

    const { reply, error } = await turn(agent, "chan-stream", "tools");

    expect(error).toBeUndefined();
    expect(reply).toBe("Clean Codex answer.");

    expect(postedEvents.map((e) => e.body.type)).toEqual([
      "tool.started",
      "tool.executed",
      "tool.started",
      "tool.failed",
      "tool.started",
      "tool.executed",
    ]);
    expect(postedEvents[0].headers["x-orgops-runner-token"]).toBe("runner-secret-token-codex");
    expect(postedEvents[0].body.payload.tool).toBe("shell");
    expect(postedEvents[0].body.payload.args.command).toContain("[REDACTED]");
    expect(postedEvents[1].body.payload.output).toContain("[REDACTED]");
    expect(postedEvents[2].body.payload.tool).toBe("mcp:trello/list_cards");
    expect(postedEvents[3].body.payload.error).toContain("401 unauthorized");
    expect(postedEvents[4].body.payload.tool).toBe("apply_patch");
    expect(postedEvents[5].body.payload.output).toContain("update src/app.ts");
    expect(JSON.stringify(postedEvents)).not.toContain(secret);
  });

  it("passes prompts via stdin safely and forwards runtime.args", async () => {
    const agent = agentFrom(documentedConfig(), { args: ["-m", "o3"] });
    const text = "--model=evil $(touch pwned) `id`; \"quoted\"";

    const { reply } = await turn(agent, "chan-flags", text);

    expect(reply).toBe(`turn 1: ${text}`);
    expect(calls()[0].argv).toEqual(expect.arrayContaining(["exec", "-m", "o3", "--json", "-"]));
    expect(calls()[0].message).toBe(text);
    expect(calls()[0].argv).not.toContain(text);
    expect(existsSync(join(dir, "workspace/pwned"))).toBe(false);
  });

  it("reads full prompt from ORGOPS_WRAPPED_MESSAGE_FILE when truncated", async () => {
    const big = "B".repeat(40_000);
    const agent = agentFrom(documentedConfig());

    const { reply, error } = await turn(agent, "chan-big", big);

    expect(error).toBeUndefined();
    expect(reply).toBe(`turn 1: ${big}`);
    expect(calls()[0].message).toBe(big);
  });

  it("surfaces turn.failed errors and stops codex on timeout", async () => {
    const config = documentedConfig();
    expect(config.runtime.command).toMatch(/^exec node /);
    const failAgent = agentFrom(config);
    const failRes = await turn(failAgent, "chan-fail", "fail");
    expect(failRes.error).toBeTruthy();
    expect(failRes.failed.stderr).toContain("Rate limit exceeded");

    const timeoutAgent = agentFrom(config, { timeoutMs: 1500 });
    expect((await turn(timeoutAgent, "chan-timeout", "sleep")).failed.timedOut).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(calls().at(-1)).toEqual({ terminated: true });
  }, 15_000);
});
