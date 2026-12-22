import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TURN_CANCEL_EVENT_TYPE, createTurnCancellations } from "./turn-cancel";
import { createTurnExecutor } from "./turn-executor";
import {
  ensureWrappedAgentReady,
  parseWrappedRuntimeOutput,
  runWrappedAgentTurn,
  stopWrappedAgentRuntime,
} from "./wrapped-runtime";
import type { Agent, Event } from "./types";

describe("wrapped runtime", () => {
  it("extracts OpenClaw-style payload text from JSON output", () => {
    const output = JSON.stringify({ payloads: [{ text: "hello" }, { text: "world" }] });
    expect(parseWrappedRuntimeOutput(output, "", "json-payloads")).toBe("hello\n\nworld");
  });

  it("extracts OpenClaw-style payload text from stdout when stderr has diagnostics", () => {
    const output = JSON.stringify({ payloads: [{ text: "hello" }], meta: { durationMs: 10 } });
    expect(parseWrappedRuntimeOutput(output, "gateway warning", "json-payloads")).toBe("hello");
  });

  it("extracts OpenClaw agent result payload text from JSON output", () => {
    const output = JSON.stringify({
      runId: "run-1",
      status: "ok",
      result: {
        payloads: [{ text: "nested hello", mediaUrl: null }],
        meta: { durationMs: 10 },
      },
    });
    expect(parseWrappedRuntimeOutput(output, "", "json-payloads")).toBe("nested hello");
  });

  it("runs a command recipe and emits a message event", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command:
            'node -e "process.stdout.write(JSON.stringify({payloads:[{text:process.env.ORGOPS_WRAPPED_MESSAGE}]}))"',
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-1",
      type: "message.created",
      payload: { text: "hello wrapped" },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    expect(
      emitted.some(
        (outbound) =>
          (outbound as any).type === "wrapper.setup.skipped" &&
          (outbound as any).payload?.targetAgentName === "wrapped-test",
      ),
    ).toBe(true);
    expect(
      emitted.some(
        (outbound) =>
          (outbound as any).type === "message.created" &&
          (outbound as any).source === "agent:wrapped-test" &&
          (outbound as any).payload?.text === "hello wrapped",
      ),
    ).toBe(true);
  });

  it("passes the wrapped workspace path to command recipes", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-workspace-wrapped-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "openclaw-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "custom",
        runtime: {
          command:
            'node -e "process.stdout.write(JSON.stringify({payloads:[{text:process.env.ORGOPS_WRAPPED_WORKSPACE_PATH}]}))"',
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-1",
      type: "message.created",
      payload: { text: "hello wrapped" },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );

      expect(
        emitted.some(
          (outbound) =>
            (outbound as any).type === "message.created" &&
            (outbound as any).payload?.text === workspacePath,
        ),
      ).toBe(true);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("uses Node's cross-platform shell for wrapped commands", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-shell-wrapped-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "shell-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "custom",
        runtime: {
          command:
            'node -e "process.stdout.write(JSON.stringify({payloads:[{text:\\"first\\"}]}))" && node -e "process.stdout.write(JSON.stringify({payloads:[{text:\\"second\\"}]}))"',
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-1",
      type: "message.created",
      payload: { text: "hello wrapped" },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );

      expect(
        emitted.some(
          (outbound) =>
            (outbound as any).type === "message.created" &&
            (outbound as any).payload?.text === "first",
        ),
      ).toBe(true);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("creates configured command cwd before spawning", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-cwd-wrapped-"));
    const emitted: unknown[] = [];
    const setupCwd = join(workspacePath, "missing", "wrapper");
    const agent: Agent = {
      name: "cwd-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        setup: {
          command: 'node -e "process.stdout.write(process.cwd())"',
          cwd: setupCwd,
        },
      },
    };

    try {
      await ensureWrappedAgentReady(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
      );

      expect(
        emitted.some(
          (outbound) =>
            (outbound as any).type === "wrapper.setup.completed" &&
            (outbound as any).payload?.stdout === realpathSync(setupCwd),
        ),
      ).toBe(true);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("starts configured wrapper sidecars", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-sidecar-wrapped-"));
    const emitted: unknown[] = [];
    const processRequests: Array<{ path: string; body: any }> = [];
    const agent: Agent = {
      name: "sidecar-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        sidecars: [
          {
            name: "gateway",
            command: 'node -e "setInterval(() => {}, 1000)"',
            restart: false,
          },
        ],
      },
    };

    try {
      await ensureWrappedAgentReady(
        {
          projectRoot: workspacePath,
          api: {
            apiFetch: async (path: string, init?: RequestInit) => {
              processRequests.push({
                path,
                body: init?.body ? JSON.parse(String(init.body)) : null,
              });
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            ensureLifecycleChannel: async () => "lifecycle-channel",
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
      );

      expect(
        emitted.some(
          (outbound) =>
            (outbound as any).type === "wrapper.sidecar.started" &&
            (outbound as any).payload?.targetAgentName === "sidecar-test" &&
            (outbound as any).payload?.name === "gateway" &&
            typeof (outbound as any).payload?.processId === "string",
        ),
      ).toBe(true);
      expect(
        processRequests.some(
          (request) =>
            request.path === "/api/processes" &&
            request.body?.agentName === "sidecar-test" &&
            request.body?.channelId === "lifecycle-channel" &&
            request.body?.cmd === 'node -e "setInterval(() => {}, 1000)"',
        ),
      ).toBe(true);
    } finally {
      await stopWrappedAgentRuntime(agent.name);
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("passes attachment payloads to wrapped runtime message input", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-attachments-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-attachments-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command:
            'node -e "process.stdout.write(JSON.stringify({payloads:[{text:process.env.ORGOPS_WRAPPED_MESSAGE}]}))"',
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-attachments",
      type: "message.created",
      payload: {
        text: "please inspect attached screenshot",
        attachments: [{ fileId: "img-123", mime: "image/png", name: "screen.png" }],
      },
      source: "human:alice",
      channelId: "chan-attachments",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    const wrappedReply = emitted.find(
      (outbound) =>
        (outbound as any).type === "message.created" &&
        (outbound as any).source === "agent:wrapped-attachments-test",
    ) as { payload?: { text?: string } } | undefined;
    expect(wrappedReply?.payload?.text).toContain('"attachments"');
    expect(wrappedReply?.payload?.text).toContain('"img-123"');
    expect(wrappedReply?.payload?.text).toContain('"orgops.pending.events"');
  });

  it("streams wrapped runtime output via process output events", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-stream-"));
    const emitted: unknown[] = [];
    const apiRequests: Array<{ path: string; body: any }> = [];
    const agent: Agent = {
      name: "wrapped-stream-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command:
            'node -e "process.stdout.write(\\"stream-a\\"); setTimeout(() => process.stderr.write(\\"stream-b\\"), 20); setTimeout(() => process.exit(0), 40)"',
          parse: "text",
        },
      },
    };
    const event: Event = {
      id: "evt-stream",
      type: "message.created",
      payload: { text: "stream test" },
      source: "human:alice",
      channelId: "chan-stream",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            apiFetch: async (path: string, init?: RequestInit) => {
              apiRequests.push({
                path,
                body: init?.body ? JSON.parse(String(init.body)) : null,
              });
              return new Response(JSON.stringify({ ok: true }), { status: 200 });
            },
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    expect(apiRequests.some((request) => request.path === "/api/processes")).toBe(true);
    expect(
      apiRequests.some((request) => request.path.includes("/api/processes/") && request.path.endsWith("/output")),
    ).toBe(true);
    expect(
      apiRequests.some((request) => request.path.includes("/api/processes/") && request.path.endsWith("/exit")),
    ).toBe(true);
    expect(
      apiRequests.some((request) => request.body?.source === "system:process-runner"),
    ).toBe(true);
    expect(
      emitted.some((outbound) => (outbound as any).type === "message.created"),
    ).toBe(true);
  });

  it("downloads attached files for wrapped runtime when tempPath is absent", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-attachment-download-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-attachment-download-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command:
            'node -e "process.stdout.write(JSON.stringify({payloads:[{text:process.env.ORGOPS_WRAPPED_MESSAGE}]}))"',
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-download",
      type: "message.created",
      payload: {
        text: "inspect this image",
        attachments: [
          {
            fileId: "img-777",
            name: "capture.png",
            mime: "image/png",
          },
        ],
      },
      source: "human:alice",
      channelId: "chan-download",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            apiFetch: async (path: string) => {
              if (path === "/api/files/img-777") {
                return new Response(new Uint8Array([1, 2, 3, 4]));
              }
              if (path === "/api/processes") {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              if (path.includes("/api/processes/") && path.endsWith("/output")) {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              if (path.includes("/api/processes/") && path.endsWith("/exit")) {
                return new Response(JSON.stringify({ ok: true }), { status: 200 });
              }
              throw new Error(`Unexpected path: ${path}`);
            },
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );

      const wrappedReply = emitted.find(
        (outbound) =>
          (outbound as any).type === "message.created" &&
          (outbound as any).source === "agent:wrapped-attachment-download-test",
      ) as { payload?: { text?: string } } | undefined;
      const replyText = wrappedReply?.payload?.text ?? "";
      expect(replyText).toContain('"fileId": "img-777"');
      expect(replyText).toContain('"downloadedByRunner": true');
      const tempPathMatch = replyText.match(/"tempPath":\s*"([^"]+)"/);
      expect(tempPathMatch?.[1]).toBeTruthy();
      const hydratedPath = tempPathMatch?.[1] ?? "";
      expect(existsSync(hydratedPath)).toBe(true);
      expect(readFileSync(hydratedPath)).toEqual(Buffer.from([1, 2, 3, 4]));
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it("filters wrapped secret env using allowedKeys and deniedKeys", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-secrets-filter-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-secret-filter-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        secrets: {
          allowedKeys: ["OPENAI_*", "TAVILY_API_KEY"],
          deniedKeys: ["TAVILY_*"],
        },
        runtime: {
          command:
            `node -e "process.stdout.write(JSON.stringify({payloads:[{text:[process.env.OPENAI_API_KEY||'',process.env.ANTHROPIC_API_KEY||'',process.env.TAVILY_API_KEY||''].join('|')}]}))"`,
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-filter",
      type: "message.created",
      payload: { text: "filter secrets" },
      source: "human:alice",
      channelId: "chan-filter",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({
              OPENAI_API_KEY: "openai-visible",
              ANTHROPIC_API_KEY: "anthropic-hidden",
              TAVILY_API_KEY: "tavily-hidden",
            }),
          },
        },
        agent,
        [event],
      );
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    const wrappedReply = emitted.find(
      (outbound) =>
        (outbound as any).type === "message.created" &&
        (outbound as any).source === "agent:wrapped-secret-filter-test",
    ) as { payload?: { text?: string } } | undefined;
    const replyText = wrappedReply?.payload?.text ?? "";
    expect(replyText).toBe("openai-visible||");
  });

  it("injects OrgOps API auth env vars into wrapped runtime commands", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-api-auth-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-api-auth-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command:
            `node -e "process.stdout.write(JSON.stringify({payloads:[{text:[process.env.ORGOPS_API_URL||'',process.env.ORGOPS_RUNNER_TOKEN||''].join('|')}]}))"`,
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-api-auth",
      type: "message.created",
      payload: { text: "api env" },
      source: "human:alice",
      channelId: "chan-api-auth",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          runtimeAuth: {
            apiBaseUrl: "http://localhost:8787",
            runnerToken: "scoped-runner-token",
          },
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    const wrappedReply = emitted.find(
      (outbound) =>
        (outbound as any).type === "message.created" &&
        (outbound as any).source === "agent:wrapped-api-auth-test",
    ) as { payload?: { text?: string } } | undefined;
    expect(wrappedReply?.payload?.text).toBe("http://localhost:8787|scoped-runner-token");
  });

  // Windows has no signals for a command to end itself with.
  it.skipIf(process.platform === "win32")("includes signal termination details when wrapped runtime is killed by signal", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-signal-fail-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-signal-fail-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command: 'kill -TERM $$',
          parse: "text",
        },
      },
    };
    const event: Event = {
      id: "evt-signal-fail",
      type: "message.created",
      payload: { text: "signal fail test" },
      source: "human:alice",
      channelId: "chan-signal-fail",
      createdAt: Date.now(),
    };

    try {
      await expect(
        runWrappedAgentTurn(
          {
            projectRoot: workspacePath,
            api: {
              emitEvent: async (outbound: unknown) => {
                emitted.push(outbound);
              },
              getPackageSecretsEnv: async () => ({}),
            },
          },
          agent,
          [event],
        ),
      ).rejects.toThrow(/terminated by signal SIGTERM/);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    const failedEvent = emitted.find((outbound) => (outbound as any).type === "wrapper.turn.failed") as
      | { payload?: Record<string, unknown> }
      | undefined;
    expect(failedEvent?.payload?.signal).toBe("SIGTERM");
    expect(failedEvent?.payload?.terminationReason).toBe("terminated by signal SIGTERM");
  });

  it("uses runtime timeout override and reports timeout reason", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-timeout-fail-"));
    const emitted: unknown[] = [];
    const agent: Agent = {
      name: "wrapped-timeout-fail-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command: 'node -e "setInterval(() => {}, 1000)"',
          parse: "text",
          timeoutMs: 150,
        },
      },
    };
    const event: Event = {
      id: "evt-timeout-fail",
      type: "message.created",
      payload: { text: "timeout fail test" },
      source: "human:alice",
      channelId: "chan-timeout-fail",
      createdAt: Date.now(),
    };

    try {
      await expect(
        runWrappedAgentTurn(
          {
            projectRoot: workspacePath,
            api: {
              emitEvent: async (outbound: unknown) => {
                emitted.push(outbound);
              },
              getPackageSecretsEnv: async () => ({}),
            },
          },
          agent,
          [event],
        ),
      ).rejects.toThrow(/timed out/);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    const failedEvent = emitted.find((outbound) => (outbound as any).type === "wrapper.turn.failed") as
      | { payload?: Record<string, unknown> }
      | undefined;
    expect(failedEvent?.payload?.timedOut).toBe(true);
    expect(String(failedEvent?.payload?.terminationReason ?? "")).toContain("timed out");
  });

  it("waits killGraceMs between SIGTERM and SIGKILL so a command can clean up", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-kill-grace-"));
    const savedFile = join(workspacePath, "saved.txt");
    const scriptFile = join(workspacePath, "slow-shutdown.cjs");
    // Cleanup takes 2.5 s, longer than the old fixed 2 s grace.
    writeFileSync(
      scriptFile,
      `process.on("SIGTERM", () => setTimeout(() => { require("fs").writeFileSync(${JSON.stringify(savedFile)}, "saved"); process.exit(0); }, 2500));\nsetInterval(() => {}, 1000);\n`,
    );
    const agent: Agent = {
      name: "wrapped-kill-grace-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command: `node ${JSON.stringify(scriptFile)}`,
          parse: "text",
          timeoutMs: 300,
          killGraceMs: 4000,
        },
      },
    };
    const event: Event = {
      id: "evt-kill-grace",
      type: "message.created",
      payload: { text: "kill grace test" },
      source: "human:alice",
      channelId: "chan-kill-grace",
      createdAt: Date.now(),
    };
    try {
      await expect(
        runWrappedAgentTurn(
          {
            projectRoot: workspacePath,
            api: { emitEvent: async () => {}, getPackageSecretsEnv: async () => ({}) },
          },
          agent,
          [event],
        ),
      ).rejects.toThrow(/timed out/);
      expect(existsSync(savedFile)).toBe(true);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  }, 15_000);

  it("delivers large wrapped messages via ORGOPS_WRAPPED_MESSAGE_FILE without overflowing env", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-big-"));
    const emitted: unknown[] = [];
    const hugeText = `BEGIN_${"A".repeat(40_000)}_END`;
    const agent: Agent = {
      name: "wrapped-big-test",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "test",
        runtime: {
          command:
            'node -e "const fs=require(\'node:fs\'); const full=fs.readFileSync(process.env.ORGOPS_WRAPPED_MESSAGE_FILE,\'utf8\'); process.stdout.write(JSON.stringify({payloads:[{text:JSON.stringify({len:full.length,starts:full.startsWith(\'BEGIN_\'),ends:full.endsWith(\'_END\'),truncated:process.env.ORGOPS_WRAPPED_MESSAGE_TRUNCATED,envLen:(process.env.ORGOPS_WRAPPED_MESSAGE||\'\').length})}]}))"',
          parse: "json-payloads",
        },
      },
    };
    const event: Event = {
      id: "evt-big-1",
      type: "message.created",
      payload: { text: hugeText },
      source: "human:alice",
      channelId: "chan-big",
      createdAt: Date.now(),
    };

    try {
      await runWrappedAgentTurn(
        {
          projectRoot: workspacePath,
          api: {
            emitEvent: async (outbound: unknown) => {
              emitted.push(outbound);
            },
            getPackageSecretsEnv: async () => ({}),
          },
        },
        agent,
        [event],
      );
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }

    const msg = emitted.find((outbound) => (outbound as any).type === "message.created") as
      | { payload?: { text?: string } }
      | undefined;
    const summary = JSON.parse(msg?.payload?.text ?? "{}");
    expect(summary.len).toBe(hugeText.length);
    expect(summary.starts).toBe(true);
    expect(summary.ends).toBe(true);
    expect(summary.truncated).toBe("1");
    expect(summary.envLen).toBeLessThan(500);
  });

  it("cancels a running WRAPPED turn via turnCancellations and emits cancelled completion", async () => {
    const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-cancel-exec-"));
    const emitted: Array<{ type?: string; payload?: Record<string, unknown> }> = [];
    const pidFile = join(workspacePath, "started.pid");
    const agent: Agent = {
      name: "wrapped-cancel-exec",
      workspacePath,
      modelId: "wrapped:none",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
      mode: "WRAPPED",
      wrappedConfig: {
        kind: "cursor",
        runtime: {
          command: `node -e "require('node:fs').writeFileSync(process.env.TEST_PID_FILE, String(process.pid)); setInterval(() => {}, 1000)"`,
          env: { TEST_PID_FILE: pidFile },
          parse: "text",
        },
      },
    };
    const triggerEvent: Event = {
      id: "evt-wrapped-cancel-1",
      type: "message.created",
      payload: { text: "long running wrapped task" },
      source: "human:boris",
      channelId: "chan-wrapped-cancel",
      createdAt: Date.now(),
    };
    const turnCancellations = createTurnCancellations();
    const executeTurn = createTurnExecutor({
      projectRoot: workspacePath,
      skillRoots: [],
      llmCallTimeoutMs: 10_000,
      turnCancellations,
      api: {
        apiFetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
        emitEvent: async (event) => {
          emitted.push(event as { type?: string; payload?: Record<string, unknown> });
        },
        listChannels: async () => [],
        getChannelRecord: async () => ({ id: "chan-wrapped-cancel", participants: [] }),
        getChannelParticipationValidationError: async () => null,
        getPackageSecretsEnv: async () => ({}),
        ensureLifecycleChannel: async () => "lifecycle",
      },
    });

    try {
      const turnPromise = executeTurn(agent, [triggerEvent]);
      const deadline = Date.now() + 5000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(existsSync(pidFile)).toBe(true);

      const requested = turnCancellations.request({
        id: "evt-stop-1",
        type: TURN_CANCEL_EVENT_TYPE,
        source: "human:boris",
        channelId: "chan-wrapped-cancel",
        payload: {
          targetAgentName: agent.name,
          triggerEventId: triggerEvent.id,
          requestedBy: "human:boris",
        },
      });
      expect(requested).toBe(true);

      const result = await turnPromise;
      expect(result.handledEventIds).toEqual([triggerEvent.id]);
      expect(emitted.some((e) => e.type === "message.created")).toBe(false);
      expect(emitted.some((e) => e.type === "wrapper.turn.failed")).toBe(false);
      expect(
        emitted.some(
          (e) =>
            e.type === "wrapper.turn.completed" &&
            e.payload?.cancelled === true &&
            e.payload?.emittedMessage === false,
        ),
      ).toBe(true);
      expect(
        emitted.some(
          (e) =>
            e.type === "agent.turn.completed" &&
            e.payload?.runtime === "wrapped" &&
            e.payload?.cancelled === true &&
            e.payload?.noReply === true,
        ),
      ).toBe(true);
    } finally {
      rmSync(workspacePath, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "kills detached descendant sessions (setsid) when a wrapped command turn is cancelled",
    async () => {
      const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-cancel-setsid-"));
      const childPidFile = join(workspacePath, "detached.pid");
      const agent: Agent = {
        name: "wrapped-cancel-setsid",
        workspacePath,
        modelId: "wrapped:none",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
        mode: "WRAPPED",
        wrappedConfig: {
          kind: "cursor",
          runtime: {
            command: `node -e "const { spawn } = require('node:child_process'); const fs = require('node:fs'); const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' }); fs.writeFileSync(process.env.TEST_PID_FILE, String(child.pid)); setInterval(() => {}, 1000);"`,
            env: { TEST_PID_FILE: childPidFile },
            parse: "text",
          },
        },
      };
      const triggerEvent: Event = {
        id: "evt-wrapped-setsid-1",
        type: "message.created",
        payload: { text: "spawn detached tool" },
        source: "human:boris",
        channelId: "chan-wrapped-setsid",
        createdAt: Date.now(),
      };
      const controller = new AbortController();
      let detachedPid = 0;

      try {
        const turnPromise = runWrappedAgentTurn(
          {
            projectRoot: workspacePath,
            api: {
              emitEvent: async () => {},
              getPackageSecretsEnv: async () => ({}),
            },
          },
          agent,
          [triggerEvent],
          { abortSignal: controller.signal },
        );
        const deadline = Date.now() + 5000;
        while (!existsSync(childPidFile) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(existsSync(childPidFile)).toBe(true);
        detachedPid = Number(readFileSync(childPidFile, "utf8").trim());
        expect(detachedPid).toBeGreaterThan(0);

        controller.abort(new Error("user stopped wrapped turn"));
        await expect(turnPromise).rejects.toThrow("user stopped wrapped turn");

        const exitDeadline = Date.now() + 3000;
        let alive = true;
        while (Date.now() < exitDeadline) {
          try {
            process.kill(detachedPid, 0);
            await new Promise((resolve) => setTimeout(resolve, 50));
          } catch {
            alive = false;
            break;
          }
        }
        expect(alive).toBe(false);
      } finally {
        if (detachedPid > 0) {
          try {
            process.kill(detachedPid, "SIGKILL");
          } catch {}
        }
        rmSync(workspacePath, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "suppresses output when a cancelled wrapped command traps SIGTERM and exits 0",
    async () => {
      const workspacePath = mkdtempSync(join(tmpdir(), "orgops-wrapped-cancel-trap-"));
      const readyFile = join(workspacePath, "ready");
      const emitted: Array<{ type?: string; payload?: Record<string, unknown> }> = [];
      const agent: Agent = {
        name: "wrapped-cancel-trap",
        workspacePath,
        modelId: "wrapped:none",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
        mode: "WRAPPED",
        wrappedConfig: {
          kind: "custom",
          runtime: {
            command: `node -e "process.on('SIGTERM', () => { process.stdout.write('held-back reply'); process.exit(0); }); require('node:fs').writeFileSync(process.env.TEST_READY_FILE, 'ok'); setInterval(() => {}, 1000)"`,
            env: { TEST_READY_FILE: readyFile },
            parse: "text",
          },
        },
      };
      const triggerEvent: Event = {
        id: "evt-wrapped-trap-1",
        type: "message.created",
        payload: { text: "trap sigterm" },
        source: "human:boris",
        channelId: "chan-wrapped-trap",
        createdAt: Date.now(),
      };
      const turnCancellations = createTurnCancellations();
      const executeTurn = createTurnExecutor({
        projectRoot: workspacePath,
        skillRoots: [],
        llmCallTimeoutMs: 10_000,
        turnCancellations,
        api: {
          apiFetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
          emitEvent: async (event) => {
            emitted.push(event as { type?: string; payload?: Record<string, unknown> });
          },
          listChannels: async () => [],
          getChannelRecord: async () => ({ id: "chan-wrapped-trap", participants: [] }),
          getChannelParticipationValidationError: async () => null,
          getPackageSecretsEnv: async () => ({}),
          ensureLifecycleChannel: async () => "lifecycle",
        },
      });

      try {
        const turnPromise = executeTurn(agent, [triggerEvent]);
        const deadline = Date.now() + 5000;
        while (!existsSync(readyFile) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(existsSync(readyFile)).toBe(true);

        expect(
          turnCancellations.request({
            id: "evt-stop-trap",
            type: TURN_CANCEL_EVENT_TYPE,
            source: "human:boris",
            channelId: "chan-wrapped-trap",
            payload: {
              targetAgentName: agent.name,
              triggerEventId: triggerEvent.id,
              requestedBy: "human:boris",
            },
          }),
        ).toBe(true);

        await turnPromise;
        expect(emitted.some((e) => e.type === "message.created")).toBe(false);
        expect(
          emitted.some(
            (e) =>
              e.type === "agent.turn.completed" &&
              e.payload?.cancelled === true &&
              e.payload?.noReply === true,
          ),
        ).toBe(true);
      } finally {
        rmSync(workspacePath, { recursive: true, force: true });
      }
    },
  );
});
