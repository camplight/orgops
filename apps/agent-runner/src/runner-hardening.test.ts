import { afterEach, describe, expect, it, vi } from "vitest";
import { pullInjectedEventMessages } from "./channel-injection";
import { createChannelLoopManager } from "./channel-loop";
import { shouldHandleEventForAgent } from "./event-routing";
import { createRunnerApi, runnerApiTimeoutMs } from "./runner/api";
import { createRunnerState } from "./runner/state";
import type { Agent, Event } from "./types";

const agent: Agent = {
  name: "forge",
  workspacePath: "/tmp",
  modelId: "openai:gpt-4o-mini",
  desiredState: "RUNNING",
  runtimeState: "RUNNING",
};

const event = (id: string, type: string, createdAt: number): Event => ({
  id,
  type,
  source: "human:admin",
  channelId: "chan-1",
  payload: { text: id },
  createdAt,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("mid-turn injection respects turn isolation", () => {
  it("leaves isolated events for their own turn and does not mark them seen", async () => {
    const pending = [
      event("evt-review", "review.requested", 1),
      event("evt-msg", "message.created", 2),
    ];
    const seenEventIds = new Set<string>();
    const injected = await pullInjectedEventMessages({
      apiFetch: async () => new Response(JSON.stringify(pending), { status: 200 }),
      agent,
      channelId: "chan-1",
      seenEventIds,
      shouldInclude: () => true,
      shouldIsolate: (candidate) => candidate.type === "review.requested",
    });
    expect(injected?.events.map((e) => e.id)).toEqual(["evt-msg"]);
    expect(seenEventIds.has("evt-msg")).toBe(true);
    expect(seenEventIds.has("evt-review")).toBe(false);
  });

  it("still injects everything when nothing is isolated", async () => {
    const injected = await pullInjectedEventMessages({
      apiFetch: async () =>
        new Response(JSON.stringify([event("evt-a", "message.created", 1)]), { status: 200 }),
      agent,
      channelId: "chan-1",
      seenEventIds: new Set(),
      shouldInclude: shouldHandleEventForAgent,
    });
    expect(injected?.events.map((e) => e.id)).toEqual(["evt-a"]);
  });
});

describe("channel loop during drain and on handler failure", () => {
  it("starts no new batch while the runner drains and leaves queued events alone", async () => {
    let draining = false;
    const processed: string[][] = [];
    const manager = createChannelLoopManager({
      isDraining: () => draining,
      processBatch: async (_agent, _channelId, events) => {
        processed.push(events.map((e) => e.id));
        draining = true; // SIGTERM arrives while the first turn runs
        await sleep(20);
      },
      shouldIsolateTurn: () => true,
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    manager.enqueue(agent, [event("evt-1", "message.created", 1)]);
    await sleep(5);
    manager.enqueue(agent, [event("evt-2", "message.created", 2)]);
    expect(await manager.awaitIdle(Date.now() + 500)).toBe(true);
    expect(processed).toEqual([["evt-1"]]);
    expect(manager.isChannelBusy(agent.name, "chan-1")).toBe(false);
  });

  it("keeps the worker alive when onBatchError itself throws", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const processed: string[] = [];
    try {
      const manager = createChannelLoopManager({
        isDraining: () => false,
        shouldIsolateTurn: () => true,
        processBatch: async (_agent, _channelId, events) => {
          processed.push(events[0]!.id);
          if (events[0]!.id === "evt-1") throw new Error("turn failed");
        },
        onBatchError: async () => {
          throw new Error("API down while reporting the failure");
        },
      });
      manager.enqueue(agent, [event("evt-1", "message.created", 1), event("evt-2", "message.created", 2)]);
      expect(await manager.awaitIdle(Date.now() + 500)).toBe(true);
      await sleep(10);
    } finally {
      process.off("unhandledRejection", unhandled);
    }
    expect(processed).toEqual(["evt-1", "evt-2"]);
    expect(unhandled).not.toHaveBeenCalled();
    expect(errorLog).toHaveBeenCalledWith(
      expect.stringContaining("runner.batch_error_handler_failed"),
      expect.any(Error),
    );
  });
});

describe("runner API deadline", () => {
  it("aborts a request that never answers", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    globalThis.fetch = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    ) as unknown as typeof fetch;
    const api = createRunnerApi({
      apiUrl: "http://localhost:8787",
      runnerToken: "test-token",
      heartbeatIntervalMs: 5_000,
      runnerIdFile: "/tmp/orgops-runner-id-test",
      runnerState: createRunnerState(),
      apiTimeoutMs: 30,
    });
    await expect(api.apiFetch("/api/runners/heartbeat")).rejects.toThrow(/timed out|timeout|aborted/i);
  });

  it("does not cut off a response body that streams past the deadline", async () => {
    let fetchSignal: AbortSignal | undefined;
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(encoder.encode("part-1,"));
          await sleep(80);
          controller.enqueue(encoder.encode("part-2"));
          controller.close();
        },
      });
      return new Response(body, { status: 200 });
    }) as unknown as typeof fetch;
    const api = createRunnerApi({
      apiUrl: "http://localhost:8787",
      runnerToken: "test-token",
      heartbeatIntervalMs: 5_000,
      runnerIdFile: "/tmp/orgops-runner-id-test",
      runnerState: createRunnerState(),
      apiTimeoutMs: 30,
    });
    const res = await api.apiFetch("/api/files/large");
    expect(await res.text()).toBe("part-1,part-2");
    expect(fetchSignal?.aborted).toBe(false);
  });

  it("keeps a caller-provided signal", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const api = createRunnerApi({
      apiUrl: "http://localhost:8787",
      runnerToken: "test-token",
      heartbeatIntervalMs: 5_000,
      runnerIdFile: "/tmp/orgops-runner-id-test",
      runnerState: createRunnerState(),
    });
    const controller = new AbortController();
    await api.apiFetch("/api/x", { signal: controller.signal });
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal).toBe(controller.signal);
  });

  it("reads ORGOPS_RUNNER_API_TIMEOUT_MS with a 60 s default", () => {
    expect(runnerApiTimeoutMs({})).toBe(60_000);
    expect(runnerApiTimeoutMs({ ORGOPS_RUNNER_API_TIMEOUT_MS: "1500" })).toBe(1500);
    expect(runnerApiTimeoutMs({ ORGOPS_RUNNER_API_TIMEOUT_MS: "0" })).toBe(0);
    expect(runnerApiTimeoutMs({ ORGOPS_RUNNER_API_TIMEOUT_MS: "abc" })).toBe(60_000);
  });
});
