import { beforeEach, describe, expect, it, vi } from "vitest";

const refreshMocks = vi.hoisted(() => ({
  refreshChannelRecentMemory: vi.fn(),
  refreshChannelFullMemory: vi.fn(),
  refreshCrossChannelRecentMemory: vi.fn(),
  refreshCrossChannelFullMemory: vi.fn(),
}));

vi.mock("./context-maintenance", () => refreshMocks);

import { createMaintenanceLoop } from "./maintenance-loop";
import type { Agent } from "./types";

describe("maintenance loop", () => {
  beforeEach(() => {
    for (const mock of Object.values(refreshMocks)) {
      mock.mockReset();
    }
    delete process.env.OPENAI_API_KEY;
  });

  it("uses host provider key fallback for realtime memory refreshes", async () => {
    process.env.OPENAI_API_KEY = "host-openai-key";
    let seenEnv: Record<string, string> | undefined;
    refreshMocks.refreshChannelRecentMemory.mockImplementation(
      async (input: { getEnv: () => Promise<Record<string, string>> }) => {
        seenEnv = await input.getEnv();
        return null;
      },
    );
    const getPackageSecretsEnv = vi.fn(async () => ({ TAVILY_API_KEY: "scoped-tool-key" }));
    const loop = createMaintenanceLoop({
      listChannels: async () => [
        {
          id: "chan-1",
          name: "voice",
          participants: [{ subscriberType: "AGENT", subscriberId: "voice-agent" }],
        },
      ],
      getPackageSecretsEnv,
      apiFetch: vi.fn(),
      channelRecentMemoryIntervalMs: 60_000,
      channelFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
    });
    const agent = { name: "voice-agent", modelId: "openai:gpt-realtime" } as Agent;

    loop.schedule(agent);
    await loop.awaitInFlight();

    expect(seenEnv).toMatchObject({
      OPENAI_API_KEY: "host-openai-key",
      TAVILY_API_KEY: "scoped-tool-key",
    });
  });

  it("does not use host provider key fallback for non-realtime memory refreshes", async () => {
    process.env.OPENAI_API_KEY = "host-openai-key";
    let seenEnv: Record<string, string> | undefined;
    refreshMocks.refreshChannelRecentMemory.mockImplementation(
      async (input: { getEnv: () => Promise<Record<string, string>> }) => {
        seenEnv = await input.getEnv();
        return null;
      },
    );
    const loop = createMaintenanceLoop({
      listChannels: async () => [
        {
          id: "chan-1",
          name: "chat",
          participants: [{ subscriberType: "AGENT", subscriberId: "chat-agent" }],
        },
      ],
      getPackageSecretsEnv: vi.fn(async () => ({})),
      apiFetch: vi.fn(),
      channelRecentMemoryIntervalMs: 60_000,
      channelFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
    });
    const agent = { name: "chat-agent", modelId: "openai:gpt-5.2" } as Agent;

    loop.schedule(agent);
    await loop.awaitInFlight();

    expect(seenEnv).toEqual({});
  });

  it("does not retry failing channel memory refreshes on every pass", async () => {
    refreshMocks.refreshChannelRecentMemory.mockRejectedValue(
      new Error("model does not support chat completions"),
    );
    refreshMocks.refreshChannelFullMemory.mockRejectedValue(
      new Error("model does not support chat completions"),
    );
    refreshMocks.refreshCrossChannelRecentMemory.mockResolvedValue(null);
    refreshMocks.refreshCrossChannelFullMemory.mockResolvedValue(null);
    const getPackageSecretsEnv = vi.fn(async () => ({}));
    const loop = createMaintenanceLoop({
      listChannels: async () => [
        {
          id: "chan-1",
          name: "voice",
          participants: [{ subscriberType: "AGENT", subscriberId: "voice-agent" }],
        },
      ],
      getPackageSecretsEnv,
      apiFetch: vi.fn(),
      channelRecentMemoryIntervalMs: 60_000,
      channelFullMemoryIntervalMs: 60_000,
      crossRecentMemoryIntervalMs: 60_000,
      crossFullMemoryIntervalMs: 60_000,
    });
    const agent = { name: "voice-agent" } as Agent;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    for (let pass = 0; pass < 3; pass += 1) {
      loop.schedule(agent);
      await loop.awaitInFlight();
    }

    warn.mockRestore();
    expect(refreshMocks.refreshChannelRecentMemory).toHaveBeenCalledTimes(1);
    expect(refreshMocks.refreshChannelFullMemory).toHaveBeenCalledTimes(1);
  });

  it("skips archived channels", async () => {
    refreshMocks.refreshChannelRecentMemory.mockResolvedValue(null);
    refreshMocks.refreshChannelFullMemory.mockResolvedValue(null);
    const loop = createMaintenanceLoop({
      listChannels: async () => [
        {
          id: "gone",
          name: "archived",
          archivedAt: Date.now(),
          participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
        },
        {
          id: "live",
          name: "chat",
          archivedAt: null,
          participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
        },
      ],
      getPackageSecretsEnv: vi.fn(async () => ({})),
      apiFetch: vi.fn(),
      channelRecentMemoryIntervalMs: 60_000,
      channelFullMemoryIntervalMs: 60_000,
      crossRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    loop.schedule({ name: "worker" } as Agent);
    await loop.awaitInFlight();

    expect(refreshMocks.refreshChannelRecentMemory).toHaveBeenCalledTimes(1);
    expect(refreshMocks.refreshChannelRecentMemory.mock.calls[0]?.[0]).toMatchObject({
      channelId: "live",
    });
    expect(refreshMocks.refreshChannelFullMemory.mock.calls[0]?.[0]).toMatchObject({
      channelId: "live",
    });
  });

  it("skips agent.lifecycle.* channels for summarization while preserving cross-memory secret audit channel", async () => {
    refreshMocks.refreshChannelRecentMemory.mockResolvedValue(null);
    refreshMocks.refreshChannelFullMemory.mockResolvedValue(null);
    refreshMocks.refreshCrossChannelRecentMemory.mockImplementation(
      async (input: { getEnv: () => Promise<Record<string, string>> }) => {
        await input.getEnv();
        return null;
      },
    );
    const getPackageSecretsEnv = vi.fn(async () => ({}));
    const loop = createMaintenanceLoop({
      listChannels: async () => [
        {
          id: "lifecycle-id",
          name: "agent.lifecycle.worker",
          participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
        },
        {
          id: "work-id",
          name: "general",
          participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
        },
      ],
      getPackageSecretsEnv,
      apiFetch: vi.fn(),
      channelRecentMemoryIntervalMs: 60_000,
      channelFullMemoryIntervalMs: 60_000,
      crossRecentMemoryIntervalMs: 60_000,
      crossFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    loop.schedule({ name: "worker" } as Agent);
    await loop.awaitInFlight();

    expect(refreshMocks.refreshChannelRecentMemory).toHaveBeenCalledTimes(1);
    expect(refreshMocks.refreshChannelRecentMemory.mock.calls[0]?.[0]).toMatchObject({
      channelId: "work-id",
    });
    expect(refreshMocks.refreshCrossChannelRecentMemory).toHaveBeenCalledTimes(1);
    expect(refreshMocks.refreshCrossChannelRecentMemory.mock.calls[0]?.[0]).toMatchObject({
      channelIds: ["work-id"],
    });
    expect(getPackageSecretsEnv).toHaveBeenCalledWith("worker", "lifecycle-id");
  });

  it("records memory maintenance failures, applies backoff, and stops the agent after consecutive failures", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
      refreshMocks.refreshChannelRecentMemory.mockResolvedValue(null);
      refreshMocks.refreshChannelFullMemory.mockResolvedValue(null);
      refreshMocks.refreshCrossChannelRecentMemory.mockResolvedValue(null);
      const emptyError = Object.assign(
        new Error("Memory summarization (memory.cross.full) for worker returned empty text"),
        {
          code: "MEMORY_SUMMARY_EMPTY",
          details: {
            agentName: "worker",
            modelId: "openrouter:moonshotai/kimi-k3",
            purpose: "memory.cross.full",
            maxTokens: 12288,
            finishReason: "length",
            inputTokens: 28000,
            outputTokens: 12288,
            reasoningTokens: 12288,
          },
        },
      );
      refreshMocks.refreshCrossChannelFullMemory.mockRejectedValue(emptyError);

      const emitEvent = vi.fn<(event: unknown) => Promise<void>>(async () => undefined);
      const stopAgent = vi.fn<(agentName: string) => Promise<void>>(async () => undefined);
      const loop = createMaintenanceLoop({
        listChannels: async () => [
          {
            id: "lifecycle-id",
            name: "agent.lifecycle.worker",
            participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
          },
          {
            id: "work-id",
            name: "general",
            participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
          },
        ],
        getPackageSecretsEnv: vi.fn(async () => ({})),
        apiFetch: vi.fn(),
        emitEvent,
        stopAgent,
        channelRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
        channelFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
        crossRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
        crossFullMemoryIntervalMs: 1_000,
        maxConsecutiveFailures: 3,
        failureBackoffBaseMs: 10_000,
      });
      const agent = { name: "worker", modelId: "openrouter:moonshotai/kimi-k3" } as Agent;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      // Attempt 1 fails -> recorded, backoff = 10s, agent NOT stopped yet
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(refreshMocks.refreshCrossChannelFullMemory).toHaveBeenCalledTimes(1);
      expect(stopAgent).not.toHaveBeenCalled();
      expect(emitEvent).toHaveBeenCalledTimes(1);
      expect(emitEvent.mock.calls[0]?.[0]).toMatchObject({
        type: "audit.memory.maintenance.failed",
        channelId: "lifecycle-id",
        payload: {
          agentName: "worker",
          purpose: "memory.cross.full",
          errorCode: "MEMORY_SUMMARY_EMPTY",
          outputTokens: 12288,
          reasoningTokens: 12288,
          consecutiveFailures: 1,
          stoppedAgent: false,
        },
      });

      // Within 10s backoff -> skipped even though interval (1s) passed
      vi.advanceTimersByTime(5_000);
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(refreshMocks.refreshCrossChannelFullMemory).toHaveBeenCalledTimes(1);

      // After 10s backoff -> Attempt 2 fails, backoff = 20s, agent still NOT stopped
      vi.advanceTimersByTime(6_000);
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(refreshMocks.refreshCrossChannelFullMemory).toHaveBeenCalledTimes(2);
      expect(stopAgent).not.toHaveBeenCalled();

      // After 20s backoff -> Attempt 3 fails -> hits threshold, stops agent & records stoppedAgent=true
      vi.advanceTimersByTime(21_000);
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(refreshMocks.refreshCrossChannelFullMemory).toHaveBeenCalledTimes(3);
      expect(stopAgent).toHaveBeenCalledTimes(1);
      expect(stopAgent).toHaveBeenCalledWith("worker");
      expect(emitEvent).toHaveBeenCalledTimes(3);
      expect(emitEvent.mock.calls[2]?.[0]).toMatchObject({
        type: "audit.memory.maintenance.failed",
        payload: {
          consecutiveFailures: 3,
          maxConsecutiveFailures: 3,
          stoppedAgent: true,
        },
      });

      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resets consecutive failure count after a successful refresh or agent restart", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-28T12:00:00Z"));
      refreshMocks.refreshCrossChannelFullMemory
        .mockRejectedValueOnce(new Error("transient 502"))
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("transient 503"));

      const emitEvent = vi.fn<(event: unknown) => Promise<void>>(async () => undefined);
      const stopAgent = vi.fn<(agentName: string) => Promise<void>>(async () => undefined);
      const loop = createMaintenanceLoop({
        listChannels: async () => [
          {
            id: "work-id",
            name: "general",
            participants: [{ subscriberType: "AGENT", subscriberId: "worker" }],
          },
        ],
        getPackageSecretsEnv: vi.fn(async () => ({})),
        apiFetch: vi.fn(),
        emitEvent,
        stopAgent,
        channelRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
        channelFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
        crossRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
        crossFullMemoryIntervalMs: 1_000,
        maxConsecutiveFailures: 2,
        failureBackoffBaseMs: 5_000,
      });
      const agent = { name: "worker" } as Agent;
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      // Fail once (count = 1)
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(stopAgent).not.toHaveBeenCalled();

      // Succeed after backoff (resets count to 0)
      vi.advanceTimersByTime(6_000);
      loop.schedule(agent);
      await loop.awaitInFlight();

      // Fail once again -> count is 1 (not 2), so agent is NOT stopped
      vi.advanceTimersByTime(2_000);
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(stopAgent).not.toHaveBeenCalled();
      expect(emitEvent).toHaveBeenCalledTimes(2);
      expect(emitEvent.mock.calls[1]?.[0]).toMatchObject({
        payload: { consecutiveFailures: 1, stoppedAgent: false },
      });

      // clearAgent resets backoff & failure count when an agent restarts
      loop.clearAgent("worker");
      refreshMocks.refreshCrossChannelFullMemory.mockResolvedValueOnce(null);
      loop.schedule(agent);
      await loop.awaitInFlight();
      expect(refreshMocks.refreshCrossChannelFullMemory).toHaveBeenCalledTimes(4);

      warn.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
