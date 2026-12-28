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
    expect(generateMock.mock.calls[0]?.[2]).not.toHaveProperty("maxTokens");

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

  it("accumulates checkpointed deltas across cross-channel chunks, reconciles once, resumes after failure, and merges single-channel updates incrementally", async () => {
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
      let storedCross: Record<string, unknown> | null = null;
      const writes: Record<string, unknown>[] = [];
      const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
        if (path.startsWith("/api/memory/cross/full?")) {
          return Response.json({ record: storedCross });
        }
        if (path.startsWith("/api/memory/channel/full?")) {
          return Response.json({ records: channelRecords });
        }
        if (path.includes("typePrefix=agent.context.")) return Response.json([]);
        if (path === "/api/billing/usage") return Response.json({ ok: true });
        if (path === "/api/memory/cross/full" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          writes.push(body);
          const nextVersion = ((storedCross?.version as number | undefined) ?? 0) + 1;
          storedCross = {
            ...body,
            version: nextVersion,
            createdAt: (storedCross?.createdAt as number | undefined) ?? 400,
            updatedAt: 400 + nextVersion,
          };
          return Response.json({ record: storedCross });
        }
        throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
      });

      // Cold start: 3 chunks -> 3 delta calls (each checkpointed) + 1 final reconcile = 4 calls.
      // Default maxTokens is omitted unless ORGOPS_MEMORY_SUMMARY_MAX_TOKENS is configured.
      generateMock
        .mockResolvedValueOnce({ text: "delta-1" })
        .mockResolvedValueOnce({ text: "delta-2" })
        .mockResolvedValueOnce({ text: "delta-3" })
        .mockResolvedValueOnce({ text: "reconciled-v1" });

      const saved = await refreshCrossChannelFullMemory({
        agent,
        channelIds: ["chan-1", "chan-2", "chan-3"],
        apiFetch,
        getEnv: async () => ({}),
      });

      expect(generateMock).toHaveBeenCalledTimes(4);
      expect(generateMock.mock.calls[0]?.[2]).not.toHaveProperty("maxTokens");
      expect(JSON.stringify(generateMock.mock.calls[0]?.[1])).toContain("CHAN1_");
      expect(JSON.stringify(generateMock.mock.calls[0]?.[1])).not.toContain("CHAN2_");
      expect(JSON.stringify(generateMock.mock.calls[1]?.[1])).toContain("delta-1");
      expect(JSON.stringify(generateMock.mock.calls[1]?.[1])).toContain("CHAN2_");
      expect(JSON.stringify(generateMock.mock.calls[2]?.[1])).toContain("delta-2");
      expect(JSON.stringify(generateMock.mock.calls[2]?.[1])).toContain("CHAN3_");
      expect(JSON.stringify(generateMock.mock.calls[3]?.[1])).toContain("delta-3");
      // Checkpoints kept committed summaryText frozen ("") while saving pending deltas.
      expect(writes).toHaveLength(4);
      expect(writes[0]).toMatchObject({ summaryText: "", pendingDeltaText: "delta-1" });
      expect(writes[1]).toMatchObject({ summaryText: "", pendingDeltaText: "delta-2" });
      expect(writes[2]).toMatchObject({ summaryText: "", pendingDeltaText: "delta-3" });
      expect(writes[3]).toMatchObject({
        summaryText: "reconciled-v1",
        pendingDeltaText: "",
        pendingWatermarks: {},
      });
      expect(saved?.summaryText).toBe("reconciled-v1");
      expect(Object.keys((saved?.channelWatermarks as Record<string, unknown>) ?? {}).sort()).toEqual([
        "chan-1",
        "chan-2",
        "chan-3",
      ]);

      // Steady state: only chan-2 changes -> single fast-path call with ONLY chan-2.
      generateMock.mockReset();
      writes.length = 0;
      channelRecords[1] = {
        ...channelRecords[1]!,
        summaryText: `CHAN2_UPDATED_${"b".repeat(300)}`,
        lastProcessedAt: 500,
        version: 2,
        updatedAt: 500,
      };
      generateMock.mockResolvedValueOnce({ text: "reconciled-v2" });

      const updated = await refreshCrossChannelFullMemory({
        agent,
        channelIds: ["chan-1", "chan-2", "chan-3"],
        apiFetch,
        getEnv: async () => ({}),
      });
      expect(generateMock).toHaveBeenCalledTimes(1);
      const fastPrompt = JSON.stringify(generateMock.mock.calls[0]?.[1]);
      expect(fastPrompt).toContain("reconciled-v1");
      expect(fastPrompt).toContain("CHAN2_UPDATED_");
      expect(fastPrompt).not.toContain("CHAN1_");
      expect(fastPrompt).not.toContain("CHAN3_");
      expect(updated?.summaryText).toBe("reconciled-v2");
      expect(writes).toHaveLength(1);

      // Failure mid-batch: chan-1 and chan-3 update; chunk 1 checkpoints, chunk 2 returns empty ->
      // throws MEMORY_SUMMARY_EMPTY without touching committed summaryText, then next run resumes at chan-3.
      generateMock.mockReset();
      writes.length = 0;
      channelRecords[0] = {
        ...channelRecords[0]!,
        summaryText: `CHAN1_V2_${"a".repeat(300)}`,
        lastProcessedAt: 600,
        version: 2,
        updatedAt: 600,
      };
      channelRecords[2] = {
        ...channelRecords[2]!,
        summaryText: `CHAN3_V2_${"c".repeat(300)}`,
        lastProcessedAt: 700,
        version: 2,
        updatedAt: 700,
      };
      generateMock
        .mockResolvedValueOnce({ text: "delta-chan1-v2" })
        .mockResolvedValueOnce({
          text: "",
          finishReason: "length",
          usage: { inputTokens: 25000, outputTokens: 12288, reasoningTokens: 12288 },
        });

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
      // Chunk 1 checkpoint was saved while committed summaryText stayed "reconciled-v2".
      expect(writes).toHaveLength(1);
      const checkpointed = storedCross as Record<string, unknown> | null;
      expect(checkpointed?.summaryText).toBe("reconciled-v2");
      expect(checkpointed?.pendingDeltaText).toBe("delta-chan1-v2");

      // Resume pass: skips chan-1 (already checkpointed in pendingWatermarks), processes only chan-3, reconciles.
      generateMock.mockReset();
      writes.length = 0;
      generateMock
        .mockResolvedValueOnce({ text: "delta-chan1-and-chan3" })
        .mockResolvedValueOnce({ text: "reconciled-v3" });

      const resumed = await refreshCrossChannelFullMemory({
        agent,
        channelIds: ["chan-1", "chan-2", "chan-3"],
        apiFetch,
        getEnv: async () => ({}),
      });
      expect(generateMock).toHaveBeenCalledTimes(2);
      const resumePrompt = JSON.stringify(generateMock.mock.calls[0]?.[1]);
      expect(resumePrompt).toContain("delta-chan1-v2");
      expect(resumePrompt).toContain("CHAN3_V2_");
      expect(resumePrompt).not.toContain("CHAN1_V2_");
      expect(resumed?.summaryText).toBe("reconciled-v3");
      expect(resumed?.pendingDeltaText).toBe("");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("bootstraps legacy cross-channel rows by updatedAt and flushes oversized pending deltas mid-loop", async () => {
    vi.stubEnv("ORGOPS_CROSS_CHANNEL_CHUNK_MAX_CHARS", "500");
    vi.stubEnv("ORGOPS_CROSS_CHANNEL_DELTA_FLUSH_CHARS", "20");
    try {
      const channelRecords = [
        {
          agentName: "worker",
          channelId: "chan-old",
          summaryText: `OLD_${"a".repeat(300)}`,
          lastProcessedAt: 100,
          version: 1,
          createdAt: 100,
          updatedAt: 100,
        },
        {
          agentName: "worker",
          channelId: "chan-new-1",
          summaryText: `NEW1_${"b".repeat(300)}`,
          lastProcessedAt: 300,
          version: 2,
          createdAt: 100,
          updatedAt: 300,
        },
        {
          agentName: "worker",
          channelId: "chan-new-2",
          summaryText: `NEW2_${"c".repeat(300)}`,
          lastProcessedAt: 400,
          version: 2,
          createdAt: 100,
          updatedAt: 400,
        },
      ];
      let storedCross: Record<string, unknown> = {
        agentName: "worker",
        summaryText: "legacy-base-summary",
        lastProcessedAt: 200,
        inputSignature: "legacy-sig",
        channelWatermarks: {},
        pendingDeltaText: "",
        pendingWatermarks: {},
        version: 10,
        createdAt: 100,
        updatedAt: 200,
      };
      const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
        if (path.startsWith("/api/memory/cross/full?")) {
          return Response.json({ record: storedCross });
        }
        if (path.startsWith("/api/memory/channel/full?")) {
          return Response.json({ records: channelRecords });
        }
        if (path.includes("typePrefix=agent.context.")) return Response.json([]);
        if (path === "/api/billing/usage") return Response.json({ ok: true });
        if (path === "/api/memory/cross/full" && init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          storedCross = {
            ...body,
            version: (storedCross.version as number) + 1,
            createdAt: 100,
            updatedAt: 500,
          };
          return Response.json({ record: storedCross });
        }
        throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
      });

      // chan-old (updatedAt=100 <= 200) is bootstrapped; only chan-new-1 and chan-new-2 run.
      // Delta 1 (>20 chars) triggers an intermediate reconcile flush into baseSummary before chan-new-2!
      generateMock
        .mockResolvedValueOnce({ text: "delta-one-exceeds-flush-limit" })
        .mockResolvedValueOnce({ text: "flushed-base-after-new-1" })
        .mockResolvedValueOnce({ text: "delta-two" })
        .mockResolvedValueOnce({ text: "final-reconciled-after-flush" });

      const saved = await refreshCrossChannelFullMemory({
        agent,
        channelIds: ["chan-old", "chan-new-1", "chan-new-2"],
        apiFetch,
        getEnv: async () => ({}),
      });

      expect(generateMock).toHaveBeenCalledTimes(4);
      const allPrompts = generateMock.mock.calls.map((c) => JSON.stringify(c[1])).join("\n");
      expect(allPrompts).not.toContain("OLD_");
      expect(JSON.stringify(generateMock.mock.calls[0]?.[1])).toContain("NEW1_");
      expect(JSON.stringify(generateMock.mock.calls[2]?.[1])).toContain("flushed-base-after-new-1");
      expect(JSON.stringify(generateMock.mock.calls[2]?.[1])).toContain("NEW2_");
      expect(saved?.summaryText).toBe("final-reconciled-after-flush");
      expect(Object.keys((saved?.channelWatermarks as Record<string, unknown>) ?? {}).sort()).toEqual([
        "chan-new-1",
        "chan-new-2",
        "chan-old",
      ]);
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
