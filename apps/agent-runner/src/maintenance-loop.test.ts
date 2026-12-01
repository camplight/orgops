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

  it("serializes concurrent agent maintenance passes FIFO by default", async () => {
    const order: string[] = [];
    const releases: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    refreshMocks.refreshChannelRecentMemory.mockImplementation(
      async (input: { agent: Agent }) => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(input.agent.name);
        await new Promise<void>((resolve) => releases.push(resolve));
        active -= 1;
        return null;
      },
    );
    const loop = createMaintenanceLoop({
      listChannels: async () => [
        {
          id: "chan-1",
          name: "general",
          participants: [
            { subscriberType: "AGENT", subscriberId: "a1" },
            { subscriberType: "AGENT", subscriberId: "a2" },
            { subscriberType: "AGENT", subscriberId: "a3" },
          ],
        },
      ],
      getPackageSecretsEnv: vi.fn(async () => ({})),
      apiFetch: vi.fn(),
      channelRecentMemoryIntervalMs: 60_000,
      channelFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossRecentMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
      crossFullMemoryIntervalMs: Number.MAX_SAFE_INTEGER,
    });

    loop.schedule({ name: "a1" } as Agent);
    loop.schedule({ name: "a2" } as Agent);
    loop.schedule({ name: "a3" } as Agent);

    await vi.waitFor(() => expect(order).toEqual(["a1"]));
    releases.shift()!();
    await vi.waitFor(() => expect(order).toEqual(["a1", "a2"]));
    releases.shift()!();
    await vi.waitFor(() => expect(order).toEqual(["a1", "a2", "a3"]));
    releases.shift()!();
    await loop.awaitInFlight();
    expect(peak).toBe(1);
  });

  it("rejects invalid maxConcurrentPasses", () => {
    for (const maxConcurrentPasses of [0, -1, 1.5, NaN]) {
      expect(() =>
        createMaintenanceLoop({
          listChannels: async () => [],
          getPackageSecretsEnv: vi.fn(async () => ({})),
          apiFetch: vi.fn(),
          channelRecentMemoryIntervalMs: 60_000,
          channelFullMemoryIntervalMs: 60_000,
          crossRecentMemoryIntervalMs: 60_000,
          crossFullMemoryIntervalMs: 60_000,
          maxConcurrentPasses,
        }),
      ).toThrow();
    }
  });
});
