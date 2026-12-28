import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  getMeaningfulEvents,
  refreshChannelFullMemory,
  refreshChannelRecentMemory,
  refreshCrossChannelFullMemory,
} from "./context-maintenance";
import type { Agent, Event } from "./types";

const generateMock = vi.fn();
vi.mock("@orgops/llm", () => ({
  generate: (...args: unknown[]) => generateMock(...args),
}));

const agent: Agent = {
  name: "worker",
  workspacePath: "/tmp/worker",
  modelId: "openai:gpt-4o-mini",
  desiredState: "RUNNING",
  runtimeState: "RUNNING",
};

describe("context-boundary memory maintenance", () => {
  beforeEach(() => {
    generateMock.mockReset();
  });

  it("does not summarize lifecycle markers as channel content", () => {
    const events = [
      {
        id: "compact",
        type: "agent.context.compacted",
        source: "agent:worker",
        channelId: "channel",
        payload: { targetAgentName: "worker", summary: "summary", cutoffAt: 10 },
        createdAt: 20,
      },
      {
        id: "message",
        type: "message.created",
        source: "human:admin",
        channelId: "channel",
        payload: { text: "new work" },
        createdAt: 30,
      },
    ] satisfies Event[];
    expect(getMeaningfulEvents(events).map((event) => event.id)).toEqual([
      "message",
    ]);
  });

  it("does not read events for a deleted channel", async () => {
    const apiFetch = vi.fn(async (path: string) => {
      if (path.startsWith("/api/channels/")) {
        return new Response(JSON.stringify({ error: "Not found" }), { status: 404 });
      }
      throw new Error(`Unexpected API call GET ${path}`);
    });

    await expect(refreshChannelRecentMemory({
      agent,
      channelId: "deleted-channel",
      apiFetch,
      getEnv: async () => ({}),
    })).resolves.toBeNull();
    await expect(refreshChannelFullMemory({
      agent,
      channelId: "deleted-channel",
      apiFetch,
      getEnv: async () => ({}),
    })).resolves.toBeNull();
    expect(apiFetch).toHaveBeenCalledTimes(2);
  });

  it("chunks the entire current recent window and excludes future delivery", async () => {
    const now = Date.now();
    const events: Event[] = Array.from({ length: 121 }, (_, index) => ({
      id: `event-${index}`,
      type: "message.created",
      source: "human:admin",
      channelId: "channel",
      payload: { text: `message ${index}` },
      createdAt: now - 1_000 + index,
    }));
    events.push({
      id: "future",
      type: "message.created",
      source: "human:admin",
      channelId: "channel",
      payload: { text: "not yet" },
      createdAt: now + 122,
      deliverAt: now + 60_000,
    });
    generateMock
      .mockResolvedValueOnce({ text: "first chunk" })
      .mockResolvedValueOnce({ text: "complete current window" });
    let writtenBody: Record<string, unknown> | null = null;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return Response.json({ id: "channel", archivedAt: null });
      }
      if (path.startsWith("/api/memory/channel/recent?")) {
        return Response.json({ record: null });
      }
      if (path.includes("typePrefix=agent.context.")) return Response.json([]);
      if (path.startsWith("/api/events?")) return Response.json(events);
      if (path === "/api/billing/usage") return Response.json({ ok: true });
      if (path === "/api/memory/channel/recent" && init?.method === "PUT") {
        writtenBody = JSON.parse(String(init.body));
        return Response.json({ record: { ...writtenBody, version: 1, createdAt: now, updatedAt: now } });
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });

    await refreshChannelRecentMemory({
      agent,
      channelId: "channel",
      apiFetch,
      getEnv: async () => ({}),
    });

    expect(generateMock).toHaveBeenCalledTimes(2);
    const prompts = generateMock.mock.calls.map((call) => JSON.stringify(call[1])).join("\n");
    expect(prompts).toContain("message 0");
    expect(prompts).toContain("message 120");
    expect(prompts).not.toContain("not yet");
    expect(writtenBody).toMatchObject({
      summaryText: "complete current window",
      lastProcessedEventId: "event-120",
    });
  });

  it("throws MemorySummaryEmptyError and does not advance full memory when summarization returns empty output", async () => {
    generateMock.mockResolvedValue({
      text: "   ",
      finishReason: "length",
      usage: { inputTokens: 1200, outputTokens: 12288, reasoningTokens: 12288 },
    });
    let wrote = false;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return Response.json({ id: "channel", archivedAt: null });
      }
      if (path.startsWith("/api/memory/channel/full?")) return Response.json({ record: null });
      if (path.includes("typePrefix=agent.context.")) return Response.json([]);
      if (path.startsWith("/api/events?")) {
        return Response.json([{
          id: "message",
          type: "message.created",
          source: "human:admin",
          channelId: "channel",
          payload: { text: "must not be skipped" },
          createdAt: 100,
        }]);
      }
      if (path === "/api/billing/usage") return Response.json({ ok: true });
      if (path === "/api/memory/channel/full" && init?.method === "PUT") {
        wrote = true;
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });

    await expect(
      refreshChannelFullMemory({
        agent,
        channelId: "channel",
        apiFetch,
        getEnv: async () => ({}),
      }),
    ).rejects.toMatchObject({
      code: "MEMORY_SUMMARY_EMPTY",
      details: {
        purpose: "memory.channel.full",
        channelId: "channel",
        outputTokens: 12288,
        reasoningTokens: 12288,
        finishReason: "length",
      },
    });
    expect(wrote).toBe(false);
  });

  it("seeds rebuilt full memory from compact summary and only later events", async () => {
    generateMock.mockImplementation(async (_model, messages) => {
      const prompt = JSON.stringify(messages);
      expect(prompt).toContain("Compacted whole-channel memory");
      expect(prompt).toContain("new work");
      expect(prompt).not.toContain("old work");
      return { text: "Updated memory with new work" };
    });
    let writtenBody: Record<string, unknown> | null = null;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return Response.json({ id: "channel", archivedAt: null });
      }
      if (path.startsWith("/api/memory/channel/full?")) {
        return Response.json({ record: null });
      }
      if (path.includes("typePrefix=agent.context.")) {
        return Response.json([
          {
            id: "compact",
            type: "agent.context.compacted",
            source: "agent:worker",
            channelId: "channel",
            payload: {
              targetAgentName: "worker",
              summary: "Compacted whole-channel memory",
              cutoffAt: 100,
              cutoffEventId: "old-cutoff",
            },
            createdAt: 150,
          },
        ]);
      }
      if (path.startsWith("/api/events?")) {
        expect(path).toContain("after=100");
        return Response.json([
          {
            id: "new-message",
            type: "message.created",
            source: "human:admin",
            channelId: "channel",
            payload: { text: "new work" },
            createdAt: 200,
          },
        ]);
      }
      if (path === "/api/billing/usage") return Response.json({ ok: true });
      if (path === "/api/memory/channel/full" && init?.method === "PUT") {
        writtenBody = JSON.parse(String(init.body));
        return Response.json({
          record: {
            ...writtenBody,
            version: 1,
            createdAt: 210,
            updatedAt: 210,
          },
        });
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });

    const record = await refreshChannelFullMemory({
      agent,
      channelId: "channel",
      apiFetch,
      getEnv: async () => ({}),
    });
    expect(record?.summaryText).toBe("Updated memory with new work");
    expect(writtenBody).toMatchObject({
      lastProcessedAt: 200,
      lastProcessedEventId: "new-message",
    });
  });

  it("does not commit cross memory when channel memory changes during summarization", async () => {
    generateMock.mockResolvedValue({ text: "stale cross summary" });
    let channelReadCount = 0;
    let wrote = false;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return Response.json({ id: "channel", archivedAt: null });
      }
      if (path.startsWith("/api/memory/cross/full?")) {
        return Response.json({ record: null });
      }
      if (path.startsWith("/api/memory/channel/full?")) {
        channelReadCount += 1;
        return Response.json({
          records: [
            {
              agentName: "worker",
              channelId: "channel",
              summaryText:
                channelReadCount === 1 ? "initial channel memory" : "updated channel memory",
              lastProcessedAt: channelReadCount === 1 ? 100 : 200,
              version: channelReadCount,
              createdAt: 100,
              updatedAt: channelReadCount === 1 ? 100 : 200,
            },
          ],
        });
      }
      if (path.includes("typePrefix=agent.context.")) return Response.json([]);
      if (path === "/api/billing/usage") return Response.json({ ok: true });
      if (path === "/api/memory/cross/full" && init?.method === "PUT") {
        wrote = true;
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });

    expect(
      await refreshCrossChannelFullMemory({
        agent,
        channelIds: ["channel"],
        apiFetch,
        getEnv: async () => ({}),
      }),
    ).toBeNull();
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(channelReadCount).toBe(2);
    expect(wrote).toBe(false);
  });

  it("stops full memory watermark before an interleaved future event", async () => {
    const now = Date.now();
    generateMock.mockResolvedValue({ text: "summarized due prefix" });
    let writtenBody: Record<string, unknown> | null = null;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return Response.json({ id: "channel", archivedAt: null });
      }
      if (path.startsWith("/api/memory/channel/full?")) return Response.json({ record: null });
      if (path.includes("typePrefix=agent.context.")) return Response.json([]);
      if (path.startsWith("/api/events?")) {
        return Response.json([
          {
            id: "due-1",
            type: "message.created",
            source: "human:admin",
            channelId: "channel",
            payload: { text: "first" },
            createdAt: now - 30,
          },
          {
            id: "future",
            type: "message.created",
            source: "human:admin",
            channelId: "channel",
            payload: { text: "later" },
            createdAt: now - 20,
            deliverAt: now + 60_000,
          },
          {
            id: "due-2",
            type: "message.created",
            source: "human:admin",
            channelId: "channel",
            payload: { text: "second" },
            createdAt: now - 10,
          },
        ]);
      }
      if (path === "/api/billing/usage") return Response.json({ ok: true });
      if (path === "/api/memory/channel/full" && init?.method === "PUT") {
        writtenBody = JSON.parse(String(init.body));
        return Response.json({
          record: { ...writtenBody, version: 1, createdAt: now, updatedAt: now },
        });
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });

    await refreshChannelFullMemory({
      agent,
      channelId: "channel",
      apiFetch,
      getEnv: async () => ({}),
    });

    const prompts = generateMock.mock.calls.map((call) => JSON.stringify(call[1])).join("\n");
    expect(prompts).toContain("first");
    expect(prompts).not.toContain("second");
    expect(prompts).not.toContain("later");
    expect(writtenBody).toMatchObject({
      lastProcessedAt: now - 30,
      lastProcessedEventId: "due-1",
    });
  });

  it("uses CAS expectedVersion when seeding empty full memory", async () => {
    let writtenBody: Record<string, unknown> | null = null;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return Response.json({ id: "channel", archivedAt: null });
      }
      if (path.startsWith("/api/memory/channel/full?")) {
        return Response.json({
          record: {
            agentName: "worker",
            channelId: "channel",
            summaryText: "stale",
            lastProcessedAt: 0,
            version: 4,
            createdAt: 1,
            updatedAt: 1,
          },
        });
      }
      if (path.includes("typePrefix=agent.context.")) {
        return Response.json([
          {
            id: "compact",
            type: "agent.context.compacted",
            source: "agent:worker",
            channelId: "channel",
            payload: {
              targetAgentName: "worker",
              summary: "boundary summary",
              cutoffAt: 50,
              cutoffEventId: "cutoff",
            },
            createdAt: 60,
          },
        ]);
      }
      if (path.startsWith("/api/events?")) return Response.json([]);
      if (path === "/api/memory/channel/full" && init?.method === "PUT") {
        writtenBody = JSON.parse(String(init.body));
        return Response.json({
          record: { ...writtenBody, version: 5, createdAt: 70, updatedAt: 70 },
        });
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });

    await refreshChannelFullMemory({
      agent,
      channelId: "channel",
      apiFetch,
      getEnv: async () => ({}),
    });

    expect(writtenBody).toMatchObject({
      expectedVersion: 4,
      lastProcessedAt: 50,
      lastProcessedEventId: "cutoff",
      summaryText: "boundary summary",
    });
  });

  it("bounds memory summarization maxTokens by default and via ORGOPS_MEMORY_SUMMARY_MAX_TOKENS", async () => {
    const now = Date.now();
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/memory/channel/recent?")) return Response.json({ record: null });
      if (path.startsWith("/api/channels/")) return Response.json({ id: "channel" });
      if (path.includes("type=agent.context.")) return Response.json([]);
      if (path.startsWith("/api/events?")) {
        return Response.json([
          {
            id: "msg-1",
            type: "message.created",
            source: "human:admin",
            channelId: "channel",
            payload: { text: "hello" },
            createdAt: now,
          },
        ]);
      }
      if (path === "/api/memory/channel/recent" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        return Response.json({ record: { ...body, version: 1, createdAt: now, updatedAt: now } });
      }
      if (path === "/api/billing/llm-usage" && init?.method === "POST") {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });
    generateMock.mockResolvedValue({ text: "concise summary" });

    delete process.env.ORGOPS_MEMORY_SUMMARY_MAX_TOKENS;
    await refreshChannelRecentMemory({
      agent,
      channelId: "channel",
      apiFetch,
      getEnv: async () => ({}),
    });
    expect(generateMock.mock.calls[0]?.[2]).toMatchObject({ maxTokens: 12288 });

    vi.stubEnv("ORGOPS_MEMORY_SUMMARY_MAX_TOKENS", "2048");
    try {
      await refreshChannelRecentMemory({
        agent,
        channelId: "channel",
        apiFetch,
        getEnv: async () => ({}),
      });
      expect(generateMock.mock.calls[1]?.[2]).toMatchObject({ maxTokens: 2048 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("skips redundant channel.recent LLM calls when window events are unchanged, and refreshes when events enter or age out", async () => {
    const now = Date.now();
    const channelId = "dedupe-recent-channel";
    let stored: Record<string, unknown> | null = null;
    let version = 0;
    let windowEvents: Event[] = [
      {
        id: "e1",
        type: "message.created",
        source: "human:admin",
        channelId,
        payload: { text: "first" },
        createdAt: now - 5_000,
      },
      {
        id: "e2",
        type: "message.created",
        source: "human:admin",
        channelId,
        payload: { text: "second" },
        createdAt: now - 1_000,
      },
    ];
    let putCount = 0;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/memory/channel/recent?")) {
        return Response.json({ record: stored });
      }
      if (path.startsWith("/api/channels/")) return Response.json({ id: channelId });
      if (path.includes("type=agent.context.")) return Response.json([]);
      if (path.startsWith("/api/events?")) return Response.json(windowEvents);
      if (path === "/api/memory/channel/recent" && init?.method === "PUT") {
        putCount += 1;
        version += 1;
        const body = JSON.parse(String(init.body));
        stored = { ...body, version, createdAt: now, updatedAt: now + version };
        return Response.json({ record: stored });
      }
      if (path === "/api/billing/llm-usage" && init?.method === "POST") {
        return Response.json({ ok: true });
      }
      throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
    });
    generateMock.mockResolvedValue({ text: "window summary" });

    // First pass summarizes [e1, e2]
    await refreshChannelRecentMemory({ agent, channelId, apiFetch, getEnv: async () => ({}) });
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(putCount).toBe(1);

    // Second pass with identical window skips both LLM and PUT
    await refreshChannelRecentMemory({ agent, channelId, apiFetch, getEnv: async () => ({}) });
    expect(generateMock).toHaveBeenCalledTimes(1);
    expect(putCount).toBe(1);

    // Older event e1 ages out of the 10-minute window (lastProcessedEventId e2 unchanged) -> must re-summarize
    windowEvents = [windowEvents[1]!];
    await refreshChannelRecentMemory({ agent, channelId, apiFetch, getEnv: async () => ({}) });
    expect(generateMock).toHaveBeenCalledTimes(2);
    expect(putCount).toBe(2);

    // New event e3 enters -> must re-summarize
    windowEvents = [
      ...windowEvents,
      {
        id: "e3",
        type: "message.created",
        source: "human:admin",
        channelId,
        payload: { text: "third" },
        createdAt: now,
      },
    ];
    await refreshChannelRecentMemory({ agent, channelId, apiFetch, getEnv: async () => ({}) });
    expect(generateMock).toHaveBeenCalledTimes(3);
    expect(putCount).toBe(3);

    // Window empties -> clears once, then skips subsequent empty passes
    windowEvents = [];
    await refreshChannelRecentMemory({ agent, channelId, apiFetch, getEnv: async () => ({}) });
    expect(putCount).toBe(4);
    await refreshChannelRecentMemory({ agent, channelId, apiFetch, getEnv: async () => ({}) });
    expect(putCount).toBe(4);
  });

  it.each([409, 500])("handles empty recent-window write status %i without overwriting a concurrent writer", async (status) => {
    const winner = { agentName: "worker", channelId: "empty-race", summaryText: "newer", lastProcessedAt: 100, version: 59 };
    let reads = 0;
    let writes = 0;
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) return Response.json({ id: "empty-race", archivedAt: null });
      if (path.startsWith("/api/events?")) return Response.json([]);
      if (path.startsWith("/api/memory/channel/recent?")) return Response.json({ record: ++reads === 1 ? null : winner });
      if (init?.method === "PUT") {
        writes++;
        expect(JSON.parse(String(init.body)).expectedVersion).toBeNull();
        throw new Error(`API /api/memory/channel/recent failed: ${status}`);
      }
      throw new Error(`Unexpected API call ${path}`);
    });
    const refresh = refreshChannelRecentMemory({ agent, channelId: "empty-race", apiFetch, getEnv: async () => ({}) });
    if (status === 409) {
      await expect(refresh).resolves.toEqual(winner);
      expect(reads).toBe(2);
    } else {
      await expect(refresh).rejects.toThrow("failed: 500");
      expect(reads).toBe(1);
    }
    expect(writes).toBe(1);
  });

  it("uses the stored recent-memory version after a context boundary invalidates its contents", async () => {
    const writes: Record<string, unknown>[] = [];
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) return Response.json({ id: "boundary-recent", archivedAt: null });
      if (path.startsWith("/api/memory/channel/recent?")) return Response.json({ record: {
        agentName: "worker", channelId: "boundary-recent", summaryText: "stale", lastProcessedAt: 10, version: 59,
      } });
      if (path.includes("typePrefix=agent.context.")) return Response.json([{
        id: "clear", type: "agent.context.cleared", source: "agent:worker", channelId: "boundary-recent",
        payload: { targetAgentName: "worker", cutoffAt: 50 }, createdAt: 60,
      }]);
      if (path.startsWith("/api/events?")) return Response.json([]);
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        return Response.json({ record: { ...body, version: 60 } });
      }
      throw new Error(`Unexpected API call ${path}`);
    });
    await refreshChannelRecentMemory({ agent, channelId: "boundary-recent", apiFetch, getEnv: async () => ({}) });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ expectedVersion: 59, summaryText: "", lastProcessedAt: 0 });
  });

  it("caps oversized event payloads before sending them to memory summarization", async () => {
    const now = Date.now();
    const hugeText = `HEAD_MARKER_${"x".repeat(60_000)}_TAIL_MARKER`;
    let capturedPrompt = "";
    generateMock.mockImplementation(async (_model: string, messages: Array<{ content: string }>) => {
      capturedPrompt = messages[1]?.content ?? "";
      return { text: "summarized oversized event", usage: {} };
    });
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) {
        return new Response(JSON.stringify({ id: "chan-big", archivedAt: null }), { status: 200 });
      }
      if (path.startsWith("/api/memory/channel/full") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({ record: null }), { status: 200 });
      }
      if (path.startsWith("/api/memory/channel/full") && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        return new Response(
          JSON.stringify({
            record: { ...body, version: 1, createdAt: now, updatedAt: now },
          }),
          { status: 200 },
        );
      }
      if (path.startsWith("/api/events") && path.includes("agent.context.")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path.startsWith("/api/events")) {
        return new Response(
          JSON.stringify([
            {
              id: "evt-huge",
              type: "message.created",
              source: "human:admin",
              channelId: "chan-big",
              payload: { text: hugeText },
              createdAt: now,
            },
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    await refreshChannelFullMemory({
      agent,
      channelId: "chan-big",
      apiFetch,
      getEnv: async () => ({}),
    });
    expect(capturedPrompt.length).toBeLessThan(15_000);
    expect(capturedPrompt).toContain("HEAD_MARKER_");
    expect(capturedPrompt).toContain("_TAIL_MARKER");
    expect(capturedPrompt).toContain("[truncated ");
  });

  it("chunks cross-channel memory inputs by character budget and preserves existing summary on empty output", async () => {
    vi.stubEnv("ORGOPS_CROSS_CHANNEL_CHUNK_MAX_CHARS", "500");
    try {
      const channelRecords = [
        {
          agentName: "worker",
          channelId: "chan-1",
          summaryText: `CHAN1_${"a".repeat(300)}`,
          lastProcessedAt: 100,
          version: 1,
          createdAt: 100,
          updatedAt: 100,
        },
        {
          agentName: "worker",
          channelId: "chan-2",
          summaryText: `CHAN2_${"b".repeat(300)}`,
          lastProcessedAt: 200,
          version: 1,
          createdAt: 200,
          updatedAt: 200,
        },
        {
          agentName: "worker",
          channelId: "chan-3",
          summaryText: `CHAN3_${"c".repeat(300)}`,
          lastProcessedAt: 300,
          version: 1,
          createdAt: 300,
          updatedAt: 300,
        },
      ];
      generateMock
        .mockResolvedValueOnce({ text: "partial-1" })
        .mockResolvedValueOnce({ text: "partial-2" })
        .mockResolvedValueOnce({ text: "final-cross-summary" });
      let writtenBody: Record<string, unknown> | null = null;
      const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
        if (path.startsWith("/api/memory/cross/full?")) return Response.json({ record: null });
        if (path.startsWith("/api/memory/channel/full?")) return Response.json({ records: channelRecords });
        if (path.includes("typePrefix=agent.context.")) return Response.json([]);
        if (path === "/api/billing/usage") return Response.json({ ok: true });
        if (path === "/api/memory/cross/full" && init?.method === "PUT") {
          writtenBody = JSON.parse(String(init.body));
          return Response.json({ record: { ...writtenBody, version: 1, createdAt: 400, updatedAt: 400 } });
        }
        throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
      });

      const saved = await refreshCrossChannelFullMemory({
        agent,
        channelIds: ["chan-1", "chan-2", "chan-3"],
        apiFetch,
        getEnv: async () => ({}),
      });

      expect(generateMock).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(generateMock.mock.calls[0]?.[1])).toContain("CHAN1_");
      expect(JSON.stringify(generateMock.mock.calls[0]?.[1])).not.toContain("CHAN2_");
      expect(JSON.stringify(generateMock.mock.calls[1]?.[1])).toContain("partial-1");
      expect(JSON.stringify(generateMock.mock.calls[1]?.[1])).toContain("CHAN2_");
      expect(JSON.stringify(generateMock.mock.calls[2]?.[1])).toContain("partial-2");
      expect(JSON.stringify(generateMock.mock.calls[2]?.[1])).toContain("CHAN3_");
      expect(saved?.summaryText).toBe("final-cross-summary");

      // If summarization returns empty text on reasoning exhaustion, reject without overwriting.
      generateMock.mockReset();
      generateMock.mockResolvedValueOnce({
        text: "",
        finishReason: "length",
        usage: { inputTokens: 25000, outputTokens: 12288, reasoningTokens: 12288 },
      });
      writtenBody = null;
      await expect(
        refreshCrossChannelFullMemory({
          agent,
          channelIds: ["chan-1", "chan-2", "chan-3"],
          apiFetch,
          getEnv: async () => ({}),
        }),
      ).rejects.toMatchObject({
        code: "MEMORY_SUMMARY_EMPTY",
        details: {
          purpose: "memory.cross.full",
          outputTokens: 12288,
          reasoningTokens: 12288,
        },
      });
      expect(writtenBody).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("uses the stored full-memory version when a context boundary invalidates its contents and new events exist", async () => {
    const writes: Record<string, unknown>[] = [];
    generateMock.mockResolvedValue({ text: "rebuilt full memory after clear" });
    const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
      if (path.startsWith("/api/channels/")) return Response.json({ id: "boundary-full", archivedAt: null });
      if (path.startsWith("/api/memory/channel/full?")) {
        return Response.json({
          record: {
            agentName: "worker",
            channelId: "boundary-full",
            summaryText: "stale",
            lastProcessedAt: 10,
            version: 17,
          },
        });
      }
      if (path.includes("typePrefix=agent.context.")) {
        return Response.json([
          {
            id: "clear",
            type: "agent.context.cleared",
            source: "agent:worker",
            channelId: "boundary-full",
            payload: { targetAgentName: "worker", cutoffAt: 50 },
            createdAt: 60,
          },
        ]);
      }
      if (path.startsWith("/api/events?")) {
        return Response.json([
          {
            id: "msg-after-clear",
            type: "message.created",
            source: "human:admin",
            channelId: "boundary-full",
            payload: { text: "fresh context" },
            createdAt: 70,
          },
        ]);
      }
      if (path === "/api/billing/usage") return Response.json({ ok: true });
      if (init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        return Response.json({ record: { ...body, version: 18 } });
      }
      throw new Error(`Unexpected API call ${path}`);
    });

    await refreshChannelFullMemory({
      agent,
      channelId: "boundary-full",
      apiFetch,
      getEnv: async () => ({}),
    });

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      expectedVersion: 17,
      summaryText: "rebuilt full memory after clear",
      lastProcessedAt: 70,
      lastProcessedEventId: "msg-after-clear",
    });
  });
});
