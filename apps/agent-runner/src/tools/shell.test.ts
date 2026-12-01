import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execute } from "./shell";
import type { ExecuteContext } from "./types";

function createTestContext(workspacePath: string, injectionEnv: Record<string, string>): ExecuteContext {
  return {
    agent: {
      name: "tester",
      workspacePath,
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    },
    triggerEvent: {
      id: "evt-1",
      type: "message.created",
      payload: {},
      source: "human:admin",
      channelId: "chan-1",
    },
    channelId: "chan-1",
    injectionEnv,
    apiFetch: async () => new Response("{}", { status: 200 }),
    emitEvent: async () => {},
    emitAudit: async () => {},
  };
}

describe("shell tool", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    for (const dir of createdDirs.splice(0, createdDirs.length)) {
      rmSync(dir, { recursive: true, force: true });
    }
    delete process.env.OPENAI_API_KEY;
    delete process.env.ORGOPS_SHELL_TIMEOUT_KILL_GRACE_MS;
  });

  it("does not leak host provider keys without injected secret", async () => {
    process.env.OPENAI_API_KEY = "host-key";
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = createTestContext(workspace, {});
    const result = (await execute(ctx, "shell_run", {
      cmd: 'node -e "process.stdout.write(process.env.OPENAI_API_KEY || \\"__missing__\\")"',
      cwd: workspace,
    })) as { stdout: string; stderr: string; exitCode: number };
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("__missing__");
  });

  it("shell_run exposes the turn's channel as ORGOPS_CHANNEL_ID", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = createTestContext(workspace, {});
    const result = (await execute(ctx, "shell_run", {
      cmd: 'node -e "process.stdout.write(process.env.ORGOPS_CHANNEL_ID || \\"__missing__\\")"',
      cwd: workspace,
    })) as { stdout: string; exitCode: number };
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("chan-1");
  });

  it("shell_run without a channel sets no ORGOPS_CHANNEL_ID", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = { ...createTestContext(workspace, {}), channelId: undefined };
    const result = (await execute(ctx, "shell_run", {
      cmd: 'node -e "process.stdout.write(process.env.ORGOPS_CHANNEL_ID || \\"__missing__\\")"',
      cwd: workspace,
    })) as { stdout: string; exitCode: number };
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("__missing__");
  });

  it("passes provider keys from injected env", async () => {
    process.env.OPENAI_API_KEY = "host-key";
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = createTestContext(workspace, { OPENAI_API_KEY: "agent-key" });
    const result = (await execute(ctx, "shell_run", {
      cmd: 'node -e "process.stdout.write(process.env.OPENAI_API_KEY || \\"__missing__\\")"',
      cwd: workspace,
    })) as { stdout: string; stderr: string; exitCode: number };
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("agent-key");
  });

  it("records shell_run process events as delivered so they never wake the agent again", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = createTestContext(workspace, {});
    const emitted: Array<{ type: string; status?: string }> = [];
    const posted: Array<{ path: string; status?: string }> = [];
    ctx.emitEvent = async (event) => {
      emitted.push(event as { type: string; status?: string });
    };
    ctx.apiFetch = async (path, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      posted.push({ path, status: body.status });
      return new Response("{}", { status: 200 });
    };
    await execute(ctx, "shell_run", { cmd: 'node -e "console.log(1)"', cwd: workspace });
    // The tool result already carries the output, so a restarted runner must not treat these
    // lifecycle events as new work.
    expect(emitted.find((event) => event.type === "process.started")?.status).toBe("DELIVERED");
    expect(posted.find((call) => call.path.endsWith("/output"))?.status).toBe("DELIVERED");
    expect(posted.find((call) => call.path.endsWith("/exit"))?.status).toBe("DELIVERED");

    emitted.length = 0;
    posted.length = 0;
    await execute(ctx, "shell_start", { cmd: 'node -e "console.log(1)"', cwd: workspace });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(emitted.find((event) => event.type === "process.started")?.status).toBeUndefined();
    expect(posted.find((call) => call.path.endsWith("/exit"))?.status).toBeUndefined();
  });

  it("captures a fast command that exits while process registration is pending", async () => {
    process.env.ORGOPS_SHELL_TIMEOUT_KILL_GRACE_MS = "0";
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = createTestContext(workspace, {});
    ctx.apiFetch = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response("{}", { status: 200 });
    };
    ctx.emitEvent = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    };

    const result = (await execute(ctx, "shell_run", {
      cmd: 'node -e "process.stdout.write(\\"fast\\")"',
      cwd: workspace,
      timeoutMs: 1_000,
    })) as { stdout: string; stderr: string; exitCode: number };

    expect(result).toEqual({ stdout: "fast", stderr: "", exitCode: 0 });
  });

  it("swallows transient API failures while reporting output chunks and exit status", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "orgops-shell-test-"));
    createdDirs.push(workspace);
    const ctx = createTestContext(workspace, {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const warn = console.warn;
    console.warn = () => {};
    try {
      ctx.apiFetch = async (path) => {
        if (path.endsWith("/output") || path.endsWith("/exit")) {
          throw new TypeError("fetch failed");
        }
        return new Response("{}", { status: 200 });
      };

      const result = (await execute(ctx, "shell_run", {
        cmd: 'node -e "process.stdout.write(\\"ok\\")"',
        cwd: workspace,
      })) as { stdout: string; stderr: string; exitCode: number };

      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(result).toEqual({ stdout: "ok", stderr: "", exitCode: 0 });
      expect(unhandled).toEqual([]);
    } finally {
      console.warn = warn;
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
