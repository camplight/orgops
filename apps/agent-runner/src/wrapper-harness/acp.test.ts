import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWrappedAgentTurn, stopAllWrappedRuntimes } from "../wrapped-runtime";
import { listWrapperHarnesses } from "./registry";
import type { Agent, Event } from "../types";

const tempDirs: string[] = [];

function createMockAcpServer(dir: string) {
  const scriptPath = join(dir, "mock-acp-agent.mjs");
  const script = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin });
let sessionCounter = 0;
let pendingPermissionResolve = null;
let lastCancelledSession = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id !== undefined && !msg.method && pendingPermissionResolve) {
    const fn = pendingPermissionResolve;
    pendingPermissionResolve = null;
    fn(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: false },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    sessionCounter += 1;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { sessionId: "acp-sess-" + sessionCounter },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    lastCancelledSession = msg.params?.sessionId ?? null;
    return;
  }

  if (msg.method === "session/prompt") {
    const sid = msg.params.sessionId;
    const textBlock = (msg.params.prompt || []).find((b) => b.type === "text");
    const text = textBlock?.text || "";

    if (text.includes("SLOW_TURN")) {
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: lastCancelledSession === sid ? "cancelled" : "end_turn" },
        });
      }, 5000);
      return;
    }

    if (text.includes("ASK_PERMISSION")) {
      const kind = text.includes("DESTRUCTIVE") ? "delete" : "read";
      send({
        jsonrpc: "2.0",
        id: "perm-1",
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: { kind, title: "Tool " + kind },
          options: [
            { optionId: "opt-allow", kind: "allow_once", name: "Allow once" },
            { optionId: "opt-deny", kind: "reject_once", name: "Reject once" },
          ],
        },
      });
      pendingPermissionResolve = (permResult) => {
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "perm=" + JSON.stringify(permResult.outcome) },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn" },
        });
      };
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Inspect workspace",
          status: "completed",
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "ACP(" + sid + "): " },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: text.toUpperCase() },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 42, outputTokens: 17, cachedReadTokens: 5 },
      },
    });
  }
});
`;
  writeFileSync(scriptPath, script, "utf8");
  return scriptPath;
}

afterEach(async () => {
  await stopAllWrappedRuntimes();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ACP wrapper harness (B4)", () => {
  it("registers acp alongside command harness", () => {
    expect(listWrapperHarnesses()).toContain("acp");
    expect(listWrapperHarnesses()).toContain("command");
  });

  it("initializes ACP process, reuses per-channel session, streams tool updates, and reports billing usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orgops-acp-test-"));
    tempDirs.push(dir);
    const scriptPath = createMockAcpServer(dir);

    const emitted: any[] = [];
    const billingPosts: any[] = [];
    const agent: Agent = {
      id: "agent-acp-1",
      name: "acp-coder",
      modelId: "wrapped:acp",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      workspacePath: dir,
      wrappedConfig: {
        kind: "claude-code-acp",
        harness: "acp",
        runtime: {
          command: process.execPath,
          args: [scriptPath],
        },
      },
    };

    const ctx = {
      projectRoot: dir,
      api: {
        emitEvent: async (ev: unknown) => {
          emitted.push(ev);
        },
        getPackageSecretsEnv: async () => ({}),
        apiFetch: async (path: string, init?: RequestInit) => {
          if (path === "/api/billing/usage") {
            billingPosts.push(JSON.parse(String(init?.body ?? "{}")));
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    };

    const event1: Event = {
      id: "ev-1",
      type: "message.created",
      source: "human:alice",
      channelId: "ch-1",
      payload: { text: "hello acp" },
      createdAt: 1,
    };
    await runWrappedAgentTurn(ctx, agent, [event1]);

    const reply1 = emitted.find((e) => e.type === "message.created");
    expect(reply1?.payload?.text).toBe("ACP(acp-sess-1): HELLO ACP");
    expect(emitted.some((e) => e.type === "wrapper.acp.tool_update")).toBe(true);
    expect(billingPosts).toHaveLength(1);
    expect(billingPosts[0]).toMatchObject({
      agentName: "acp-coder",
      channelId: "ch-1",
      inputTokens: 42,
      outputTokens: 17,
      cachedInputTokens: 5,
    });

    // Second turn on the same channel reuses acp-sess-1!
    emitted.length = 0;
    await runWrappedAgentTurn(ctx, agent, [
      { ...event1, id: "ev-2", payload: { text: "second" }, createdAt: 2 },
    ]);
    const reply2 = emitted.find((e) => e.type === "message.created");
    expect(reply2?.payload?.text).toBe("ACP(acp-sess-1): SECOND");

    // Different channel creates a separate ACP session (acp-sess-2)
    emitted.length = 0;
    await runWrappedAgentTurn(ctx, agent, [
      { ...event1, id: "ev-3", channelId: "ch-2", payload: { text: "other" }, createdAt: 3 },
    ]);
    const reply3 = emitted.find((e) => e.type === "message.created");
    expect(reply3?.payload?.text).toBe("ACP(acp-sess-2): OTHER");
  });

  it("enforces OrgOps permissionPolicy on session/request_permission callbacks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orgops-acp-perm-"));
    tempDirs.push(dir);
    const scriptPath = createMockAcpServer(dir);

    const emitted: any[] = [];
    const agent: Agent = {
      id: "agent-acp-2",
      name: "acp-safe",
      modelId: "wrapped:acp",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      workspacePath: dir,
      wrappedConfig: {
        kind: "custom-acp",
        harness: "acp",
        runtime: { command: process.execPath, args: [scriptPath] },
        acp: { permissionPolicy: "allow-safe" },
      },
    };

    const ctx = {
      projectRoot: dir,
      api: {
        emitEvent: async (ev: unknown) => {
          emitted.push(ev);
        },
        getPackageSecretsEnv: async () => ({}),
      },
    };

    // Safe read permission -> approved
    await runWrappedAgentTurn(ctx, agent, [
      {
        id: "ev-p1",
        type: "message.created",
        source: "human:alice",
        channelId: "ch-1",
        payload: { text: "ASK_PERMISSION READ" },
        createdAt: 1,
      },
    ]);
    expect(emitted.find((e) => e.type === "message.created")?.payload?.text).toContain("opt-allow");

    // Destructive delete permission -> denied under allow-safe
    emitted.length = 0;
    await runWrappedAgentTurn(ctx, agent, [
      {
        id: "ev-p2",
        type: "message.created",
        source: "human:alice",
        channelId: "ch-1",
        payload: { text: "ASK_PERMISSION DESTRUCTIVE" },
        createdAt: 2,
      },
    ]);
    expect(emitted.find((e) => e.type === "message.created")?.payload?.text).toContain("opt-deny");
    expect(
      emitted.some(
        (e) => e.type === "wrapper.acp.permission" && e.payload?.decision === "denied",
      ),
    ).toBe(true);
  });

  it("cancels an in-flight ACP turn via session/cancel when abortSignal aborts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orgops-acp-cancel-"));
    tempDirs.push(dir);
    const scriptPath = createMockAcpServer(dir);

    const agent: Agent = {
      id: "agent-acp-3",
      name: "acp-cancel",
      modelId: "wrapped:acp",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      workspacePath: dir,
      wrappedConfig: {
        kind: "custom-acp",
        harness: "acp",
        runtime: { command: process.execPath, args: [scriptPath] },
      },
    };

    const ctx = {
      projectRoot: dir,
      api: {
        emitEvent: async () => {},
        getPackageSecretsEnv: async () => ({}),
      },
    };

    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("user stopped turn")), 80);

    await expect(
      runWrappedAgentTurn(
        ctx,
        agent,
        [
          {
            id: "ev-c1",
            type: "message.created",
            source: "human:alice",
            channelId: "ch-1",
            payload: { text: "SLOW_TURN" },
            createdAt: 1,
          },
        ],
        { abortSignal: controller.signal },
      ),
    ).rejects.toThrow("user stopped turn");
  });
});
