import { describe, expect, it, vi } from "vitest";
import { createRunnerTools } from "./tools";
import { executeTool } from "./tools";
import {
  boundCurrentEventMessages,
  reconcileLateInjectedMessages,
  buildModelMessages,
  filterEventsDueForPrompt,
  resolveAgentClassicMaxModelSteps,
  resolveAgentMemoryContextMode,
  resolveAgentLlmCallTimeoutMs,
  separateCurrentBatchFromHistory,
  shouldHandleEvent,
} from "./runner";
import { computeHistoryBudgetChars } from "./prompt-composer";
import { stopAllRunningProcesses } from "./tools/shell";
import type { Agent, Event } from "./types";

describe("agent runner", () => {
  it("excludes future scheduled events from prompt history", () => {
    const events = [
      {
        id: "due",
        type: "message.created",
        source: "human:alice",
        payload: { text: "due" },
        deliverAt: 999,
      },
      {
        id: "future",
        type: "agent.scheduled.trigger",
        source: "system:scheduler",
        payload: { text: "future" },
        deliverAt: 1001,
      },
    ];
    expect(filterEventsDueForPrompt(events, 1000).map((event) => event.id)).toEqual([
      "due",
    ]);
  });

  it("bounds oversized current event batches with payload-read references", () => {
    const events: Event[] = [
      {
        id: "large-1",
        type: "message.created",
        source: "human:alice",
        payload: { text: "x".repeat(10_000) },
      },
      {
        id: "large-2",
        type: "message.created",
        source: "human:alice",
        payload: { text: "y".repeat(10_000) },
      },
    ];
    const bounded = boundCurrentEventMessages(
      events,
      events.map((event) => ({
        role: "user" as const,
        content: JSON.stringify(event),
      })),
      1000,
    );
    expect(
      bounded.reduce((sum, message) => sum + String(message.content).length, 0),
    ).toBeLessThanOrEqual(1000);
    expect(String(bounded[0]?.content)).toContain("events_payload_read");
    expect(String(bounded[1]?.content)).toContain("events_payload_read");
    const minimum = boundCurrentEventMessages(
      [events[0]!],
      [{ role: "user", content: JSON.stringify(events[0]) }],
      0,
    );
    expect(String(minimum[0]?.content)).toContain("events_payload_read");
    expect(String(minimum[0]?.content)).toContain("large-1");
  });

  it("keeps the current batch verbatim and exactly once", () => {
    const current: Event[] = [
      {
        id: "current-1",
        type: "message.created",
        source: "human:alice",
        channelId: "channel",
        payload: { text: "first", nested: { exact: true } },
        createdAt: 20,
      },
      {
        id: "current-2",
        type: "domain.task.updated",
        source: "agent:peer",
        channelId: "channel",
        payload: { status: "ready" },
        createdAt: 21,
      },
    ];
    const older: Event = {
      id: "older",
      type: "message.created",
      source: "human:alice",
      channelId: "channel",
      payload: { text: "older" },
      createdAt: 10,
    };
    const separated = separateCurrentBatchFromHistory(current, [older, ...current]);
    expect(separated.eventHistory).toEqual([older]);
    const batch = JSON.parse(separated.currentBatchMessage.content);
    expect(batch.eventIds).toEqual(["current-1", "current-2"]);
  });

  it("exposes runner tools for LLM", () => {
    const tools = createRunnerTools({
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      event: {
        id: "evt-1",
        type: "message.created",
        payload: {},
        source: "test",
      },
      channelId: "chan-1",
      runTool: async () => ({ ok: true }),
      apiFetch: async () => new Response(),
      emitEvent: async () => {},
    });
    expect(Object.keys(tools).length).toBeGreaterThan(0);
    expect(Object.keys(tools)).toContain("shell_run");
    expect(Object.keys(tools)).toContain("memory_channel_recent_get");
    expect(Object.keys(tools)).toContain("memory_cross_full_get");
    expect(Object.keys(tools)).toContain("memory_channel_full_update");
    expect(Object.keys(tools)).toContain("memory_cross_recent_update");
    expect(Object.keys(tools)).toContain("agents_create");
    expect(Object.keys(tools)).toContain("agents_search");
    expect(Object.keys(tools)).toContain("agents_update");
    expect(Object.keys(tools)).toContain("agents_create_integration_key");
  });

  it("redacts one-time integration tokens from persisted tool events", async () => {
    const emitted: Event[] = [];
    const tools = createRunnerTools({
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      event: {
        id: "evt-1",
        type: "message.created",
        payload: {},
        source: "human:alice",
      },
      channelId: "chan-1",
      runTool: async () => ({
        ok: true,
        key: {
          token: "org_sk_abcdefghijklmnopqrstuvwxyz1234567890",
          tokenPrefix: "org_sk_abcde",
        },
      }),
      apiFetch: async () => new Response(),
      emitEvent: async (event) => {
        emitted.push(event as Event);
      },
    });

    const output = (await tools.agents_create_integration_key?.execute?.({
      name: "embed",
    })) as { key?: { token?: string; tokenPrefix?: string } };

    expect(output.key?.token).toBe("org_sk_abcdefghijklmnopqrstuvwxyz1234567890");
    const executed = emitted.find((event) => event.type === "tool.executed");
    expect(executed?.payload).toMatchObject({
      tool: "agents_create_integration_key",
      sensitiveOutputRedacted: true,
      output: {
        key: {
          token: "[REDACTED: one-time secret]",
          tokenPrefix: "org_sk_abcde",
        },
      },
    });
  });

  it("does not fail the triggering event when a tool returns an error", async () => {
    const requests: string[] = [];
    const tools = createRunnerTools({
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      event: {
        id: "human-msg",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
      },
      channelId: "chan-1",
      runTool: async () => ({ error: "Invalid arguments for tool" }),
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response("{}", { status: 200 });
      },
      emitEvent: async () => {},
    });

    const output = await tools.shell_run?.execute?.({ cmd: "true" });
    expect(output).toEqual({ error: "Invalid arguments for tool" });
    expect(requests.some((path) => path.endsWith("/fail"))).toBe(false);
  });

  it("caps persisted tool output so search results cannot recurse unbounded", async () => {
    const emitted: Event[] = [];
    const tools = createRunnerTools({
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      event: {
        id: "evt-1",
        type: "message.created",
        payload: {},
        source: "human:alice",
      },
      channelId: "chan-1",
      runTool: async () => ({ blob: "n".repeat(80_000) }),
      apiFetch: async () => new Response(),
      emitEvent: async (event) => {
        emitted.push(event as Event);
      },
    });

    const output = (await tools.shell_run?.execute?.({ cmd: "true" })) as { blob?: string };
    expect(output.blob?.length).toBe(80_000);
    const executed = emitted.find((event) => event.type === "tool.executed");
    const persisted = executed?.payload as { output?: { truncated?: boolean; omittedChars?: number } };
    expect(persisted.output?.truncated).toBe(true);
    expect(JSON.stringify(executed?.payload).length).toBeLessThan(80_000);
  });

  it("builds model messages from all channel events", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = [
      {
        id: "evt-1",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      {
        id: "evt-2",
        type: "tool.executed",
        payload: { tool: "shell_run" },
        source: "agent:tester",
        channelId: "chan-1",
      },
      {
        id: "evt-3",
        type: "message.created",
        payload: { text: "result" },
        source: "agent:other",
        channelId: "chan-1",
      },
      {
        id: "evt-4",
        type: "message.created",
        payload: { text: "done" },
        source: "agent:tester",
        channelId: "chan-1",
      },
    ];

    const messages = await buildModelMessages(agent, "system prompt", events);
    expect(messages).toHaveLength(5);
    expect(messages[0]).toEqual({ role: "system", content: "system prompt" });
    expect(messages.slice(1).map((message) => message.role)).toEqual([
      "user",
      "system",
      "user",
      "assistant",
    ]);

    const eventIds = messages
      .slice(1)
      .map((message) => JSON.parse(message.content as string).eventId);
    expect(eventIds).toEqual(["evt-1", "evt-2", "evt-3", "evt-4"]);
  });

  it("shows plain-text agents their own replies as plain assistant text", async () => {
    const agent: Agent = {
      name: "voice-agent",
      workspacePath: "/tmp",
      modelId: "openai:gpt-realtime",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = [
      { id: "e1", type: "message.created", source: "agent:voice-agent", channelId: "c", payload: { text: "Hello!" } },
      { id: "e2", type: "message.created", source: "agent:voice-agent-2", channelId: "c", payload: { text: "Hi" } },
    ];
    const messages = await buildModelMessages(agent, "system prompt", events);
    expect(messages[1]).toEqual({ role: "assistant", content: "Hello!" });
    expect(messages[2]?.role).toBe("user");
    expect(JSON.parse(String(messages[2]?.content)).source).toBe("agent:voice-agent-2");
  });

  it("includes image attachment parts when message payload references files", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = [
      {
        id: "evt-1",
        type: "message.created",
        payload: {
          text: "see screenshot",
          attachments: [{ fileId: "img-1", mime: "image/png" }],
        },
        source: "human:alice",
        channelId: "chan-1",
      },
    ];

    const messages = await buildModelMessages(agent, "system prompt", events, {
      apiFetch: async (path: string) => {
        expect(path).toBe("/api/files/img-1");
        return new Response(new Uint8Array([137, 80, 78, 71]), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      },
    });

    expect(messages).toHaveLength(2);
    expect(messages[1]?.role).toBe("user");
    expect(Array.isArray(messages[1]?.content)).toBe(true);
    const parts = messages[1]?.content as Array<{ type: string; text?: string }>;
    expect(parts[0]?.type).toBe("text");
    expect(parts[0]?.text).toContain('"eventId": "evt-1"');
    expect(parts[1]?.type).toBe("image");
  });

  it("resolves per-agent timeout and model-step overrides with sane defaults", () => {
    const baseAgent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };

    expect(resolveAgentLlmCallTimeoutMs(baseAgent)).toBe(10800000);
    expect(resolveAgentClassicMaxModelSteps(baseAgent)).toBe(100);
    expect(resolveAgentMemoryContextMode(baseAgent)).toBe("PER_CHANNEL_CROSS_CHANNEL");

    expect(
      resolveAgentLlmCallTimeoutMs({ ...baseAgent, llmCallTimeoutMs: 180_000 }),
    ).toBe(180000);
    expect(
      resolveAgentClassicMaxModelSteps({
        ...baseAgent,
        classicMaxModelSteps: 250,
      }),
    ).toBe(250);

    expect(
      resolveAgentLlmCallTimeoutMs({ ...baseAgent, llmCallTimeoutMs: 0 }),
    ).toBe(10800000);
    expect(
      resolveAgentClassicMaxModelSteps({
        ...baseAgent,
        classicMaxModelSteps: -1,
      }),
    ).toBe(100);
    expect(
      resolveAgentMemoryContextMode({
        ...baseAgent,
        memoryContextMode: "FULL_CHANNEL_EVENTS",
      }),
    ).toBe("FULL_CHANNEL_EVENTS");
    expect(
      resolveAgentMemoryContextMode({
        ...baseAgent,
        memoryContextMode: "OFF",
      }),
    ).toBe("OFF");
    expect(
      resolveAgentMemoryContextMode({
        ...baseAgent,
        memoryContextMode: "invalid" as any,
      }),
    ).toBe("PER_CHANNEL_CROSS_CHANNEL");
  });

  it("truncates oversized history to stay within model budget", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = Array.from({ length: 130 }, (_, index) => ({
      id: `evt-${index + 1}`,
      type: "message.created",
      payload: { text: `msg-${index + 1}` },
      source: "human:alice",
      channelId: "chan-1",
    }));

    const messages = await buildModelMessages(agent, "system prompt", events);
    expect(messages[0]).toEqual({ role: "system", content: "system prompt" });
    expect(messages[1]?.role).toBe("system");
    const truncationMeta = JSON.parse(String(messages[1]?.content));
    expect(truncationMeta.type).toBe("system.history.truncated");
    expect(truncationMeta.omittedCount).toBeGreaterThan(0);
    expect(truncationMeta.includedCount).toBeLessThan(events.length);
    const eventIds = messages
      .slice(2)
      .map((message) => JSON.parse(message.content as string).eventId);
    expect(eventIds[0]).toBe("evt-11");
    expect(eventIds[eventIds.length - 1]).toBe("evt-130");
  });

  it("keeps newest events when history arrives newest-first", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const eventsNewestFirst: Event[] = Array.from({ length: 130 }, (_, index) => ({
      id: `evt-${index + 1}`,
      type: "message.created",
      payload: { text: `msg-${index + 1}` },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: index + 1,
    })).reverse();

    const messages = await buildModelMessages(
      agent,
      "system prompt",
      eventsNewestFirst,
    );
    expect(messages[0]).toEqual({ role: "system", content: "system prompt" });
    expect(messages[1]?.role).toBe("system");
    const truncationMeta = JSON.parse(String(messages[1]?.content));
    expect(truncationMeta.type).toBe("system.history.truncated");
    const eventIds = messages
      .slice(2)
      .map((message) => JSON.parse(message.content as string).eventId);
    expect(eventIds[0]).toBe("evt-11");
    expect(eventIds[eventIds.length - 1]).toBe("evt-130");
    expect(truncationMeta.omittedBefore).toBe(11);
    expect(truncationMeta.howToReadOmitted).toContain('channelId: "chan-1", before: 11');
  });

  it("sizes the history budget from the model context window", () => {
    const small = computeHistoryBudgetChars({ contextWindowTokens: 32_000, system: "x".repeat(8_000) });
    expect(small).toBe((16_000 - 2_000) * 4);
    const large = computeHistoryBudgetChars({ contextWindowTokens: 1_000_000, system: "sys" });
    expect(large).toBe(120_000);
    const tiny = computeHistoryBudgetChars({ contextWindowTokens: 4_000, system: "x".repeat(40_000) });
    expect(tiny).toBe(0);
  });

  it("trims history to a caller-provided char budget", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-realtime",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = Array.from({ length: 50 }, (_, index) => ({
      id: `evt-${index + 1}`,
      type: "message.created",
      payload: { text: "y".repeat(1_000) },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: index + 1,
    }));
    const messages = await buildModelMessages(agent, "system prompt", events, {
      historyMaxChars: 10_000,
    });
    const truncationMeta = JSON.parse(String(messages[1]?.content));
    expect(truncationMeta.limits.maxChars).toBe(10_000);
    expect(truncationMeta.includedCount).toBeLessThan(events.length);
    expect(messages.length - 2).toBe(truncationMeta.includedCount);
    const keptChars = messages
      .slice(2)
      .reduce((sum, message) => sum + String(message.content).length, 0);
    expect(keptChars).toBeLessThanOrEqual(10_000);
  });

  it("keeps no raw history when the caller-provided budget is zero", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-realtime",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const messages = await buildModelMessages(
      agent,
      "system prompt",
      [
        {
          id: "evt-1",
          type: "message.created",
          payload: { text: "must not exceed budget" },
          source: "human:alice",
          channelId: "chan-1",
        },
      ],
      { historyMaxChars: 0 },
    );
    expect(messages).toHaveLength(2);
    expect(JSON.parse(String(messages[1]?.content))).toMatchObject({
      type: "system.history.truncated",
      includedCount: 0,
      omittedCount: 1,
    });
  });

  it("injects memory summaries as system messages", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = [
      {
        id: "evt-1",
        type: "message.created",
        payload: { text: "first" },
        source: "human:alice",
        channelId: "chan-1",
      },
    ];

    const messages = await buildModelMessages(agent, "system prompt", events, {
      systemContextMessages: [
        "Channel Recent Summary (last 10 minutes)\nA recent summary.",
        "Channel Full Memory\nA full summary.",
      ],
    });
    expect(messages[0]).toEqual({ role: "system", content: "system prompt" });
    expect(messages[1]).toEqual({
      role: "system",
      content: "Channel Recent Summary (last 10 minutes)\nA recent summary.",
    });
    expect(messages[2]).toEqual({
      role: "system",
      content: "Channel Full Memory\nA full summary.",
    });
    expect(messages[3]?.role).toBe("user");
    expect(JSON.parse(String(messages[3]?.content)).eventId).toBe("evt-1");
  });

  it("reconciles same turn when late injected channel events arrive", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const seenEventIds = new Set<string>(["evt-trigger"]);
    const retryMessages: Array<{ role: "system" | "user"; content: string }> = [];
    const apiFetch = async () =>
      new Response(
        JSON.stringify([
          {
            id: "evt-tool",
            type: "tool.started",
            source: "agent:tester",
            channelId: "chan-1",
            payload: { tool: "shell_run" },
            createdAt: 1,
          },
          {
            id: "evt-process-started",
            type: "process.started",
            source: "system:process-runner",
            channelId: "chan-1",
            payload: { processId: "proc-1", targetAgentName: "tester" },
            createdAt: 2,
          },
        ] satisfies Event[]),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );

    const hasLateMessages = await reconcileLateInjectedMessages({
      apiFetch,
      agent,
      channelId: "chan-1",
      seenEventIds,
      retryMessages,
      attempt: 1,
      maxAttempts: 3,
    });

    expect(hasLateMessages).toBe(true);
    expect(retryMessages).toHaveLength(2);
    expect(retryMessages[0]?.content).toContain('"type": "process.started"');
    expect(retryMessages[1]?.content).toContain("New channel events arrived");
    expect(seenEventIds.has("evt-process-started")).toBe(true);
    expect(seenEventIds.has("evt-tool")).toBe(true);

    const hasNewMessagesOnSecondPull = await reconcileLateInjectedMessages({
      apiFetch,
      agent,
      channelId: "chan-1",
      seenEventIds,
      retryMessages,
      attempt: 2,
      maxAttempts: 3,
    });
    expect(hasNewMessagesOnSecondPull).toBe(false);
  });

  it("does not keep tool result when matching start is truncated", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = Array.from({ length: 130 }, (_, index) => ({
      id: `evt-${index + 1}`,
      type: "message.created",
      payload: { text: `msg-${index + 1}` },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: index + 1,
    }));
    events[9] = {
      id: "evt-10",
      type: "tool.started",
      payload: { tool: "shell_run", args: { cmd: "echo hi" } },
      source: "agent:tester",
      channelId: "chan-1",
      createdAt: 10,
    };
    events[10] = {
      id: "evt-11",
      type: "tool.executed",
      payload: { tool: "shell_run", output: { ok: true } },
      source: "agent:tester",
      channelId: "chan-1",
      createdAt: 11,
    };

    const messages = await buildModelMessages(agent, "system prompt", events);
    const eventIds = messages
      .slice(2)
      .map((message) => JSON.parse(message.content as string).eventId);
    expect(eventIds).not.toContain("evt-11");
    expect(eventIds[0]).toBe("evt-12");
    expect(eventIds[eventIds.length - 1]).toBe("evt-130");
  });

  it("does not keep failed tool result when matching start is truncated", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };
    const events: Event[] = Array.from({ length: 130 }, (_, index) => ({
      id: `evt-${index + 1}`,
      type: "message.created",
      payload: { text: `msg-${index + 1}` },
      source: "human:alice",
      channelId: "chan-1",
      createdAt: index + 1,
    }));
    events[9] = {
      id: "evt-10",
      type: "tool.started",
      payload: { tool: "shell_start", args: { cmd: "bad" } },
      source: "agent:tester",
      channelId: "chan-1",
      createdAt: 10,
    };
    events[10] = {
      id: "evt-11",
      type: "tool.failed",
      payload: { tool: "shell_start", error: "boom" },
      source: "agent:tester",
      channelId: "chan-1",
      createdAt: 11,
    };

    const messages = await buildModelMessages(agent, "system prompt", events);
    const eventIds = messages
      .slice(2)
      .map((message) => JSON.parse(message.content as string).eventId);
    expect(eventIds).not.toContain("evt-11");
    expect(eventIds[0]).toBe("evt-12");
    expect(eventIds[eventIds.length - 1]).toBe("evt-130");
  });

  it("filters control/audit/self but accepts other agent channel events", async () => {
    const agent: Agent = {
      name: "tester",
      workspacePath: "/tmp",
      modelId: "openai:gpt-4o-mini",
      desiredState: "RUNNING",
      runtimeState: "RUNNING",
    };

    const controlEvent: Event = {
      id: "evt-control",
      type: "agent.control.start",
      payload: {},
      source: "system",
    };
    const auditEvent: Event = {
      id: "evt-audit",
      type: "telemetry.response.skipped",
      payload: { reason: "agent_requested_no_reply" },
      source: "agent:coordinator",
      channelId: "chan-1",
    };
    const channelCommandEvent: Event = {
      id: "evt-command",
      type: "channel.command.succeeded",
      payload: { command: { action: "chat.postMessage" } },
      source: "channel:slack:coordinator",
      channelId: "chan-1",
    };
    const channelCommandRequestedEvent: Event = {
      id: "evt-command-requested",
      type: "channel.command.requested",
      payload: { command: { action: "chat.postMessage" } },
      source: "agent:tester",
      channelId: "chan-1",
    };
    const ownEvent: Event = {
      id: "evt-own",
      type: "message.created",
      payload: { text: "self" },
      source: "agent:tester",
    };
    const processOutputEvent: Event = {
      id: "evt-process-output",
      type: "process.output",
      payload: { processId: "proc-1", stream: "STDOUT", text: "build..." },
      source: "system:process-runner",
      channelId: "chan-1",
    };
    const processStartedEvent: Event = {
      id: "evt-process-started",
      type: "process.started",
      payload: {
        processId: "proc-1",
        cmd: "sleep 1",
        targetAgentName: "tester",
      },
      source: "system:process-runner",
      channelId: "chan-1",
    };
    const processStartedEventTargetedElsewhere: Event = {
      id: "evt-process-started-other",
      type: "process.started",
      payload: {
        processId: "proc-1",
        cmd: "sleep 1",
        targetAgentName: "worker1",
      },
      source: "system:process-runner",
      channelId: "chan-1",
    };
    const processExitedEvent: Event = {
      id: "evt-process-exited",
      type: "process.exited",
      payload: { processId: "proc-1", exitCode: 0 },
      source: "system:process-runner",
      channelId: "chan-1",
    };
    const noopEvent: Event = {
      id: "evt-noop",
      type: "noop",
      payload: { reason: "waiting_for_mention" },
      source: "agent:coordinator",
      channelId: "chan-1",
    };
    const userEvent: Event = {
      id: "evt-user",
      type: "message.created",
      payload: { text: "hello" },
      source: "human:alice",
      channelId: "chan-1",
    };
    const otherAgentChannelEvent: Event = {
      id: "evt-agent-channel",
      type: "message.created",
      payload: { text: "agent chatter" },
      source: "agent:coordinator",
      channelId: "chan-1",
    };
    const addressedByMention: Event = {
      id: "evt-mention",
      type: "message.created",
      payload: { text: "@tester please take this task" },
      source: "agent:coordinator",
      channelId: "chan-1",
    };
    const agentThreadReply: Event = {
      id: "evt-thread-reply",
      type: "message.created",
      payload: { text: "done", inReplyTo: "evt-user" },
      source: "agent:coordinator",
      channelId: "chan-1",
      parentEventId: "evt-user",
    };
    const highHopCount: Event = {
      id: "evt-hop",
      type: "message.created",
      payload: { text: "@tester continue", hopCount: 3 },
      source: "agent:coordinator",
      channelId: "chan-1",
    };
    const targetedToOtherAgent: Event = {
      id: "evt-target-other",
      type: "agent.scheduled.trigger",
      payload: { text: "run later", targetAgentName: "worker1" },
      source: "system:scheduler",
      channelId: "chan-1",
    };
    const targetedToThisAgent: Event = {
      id: "evt-target-this",
      type: "agent.scheduled.trigger",
      payload: { text: "run later", targetAgentName: "tester" },
      source: "system:scheduler",
      channelId: "chan-1",
    };
    const genericTargetedToOtherAgent: Event = {
      id: "evt-generic-target-other",
      type: "message.created",
      payload: { text: "private work", targetAgentName: "worker1" },
      source: "agent:coordinator",
      channelId: "chan-1",
    };
    const genericTargetedToThisAgent: Event = {
      id: "evt-generic-target-this",
      type: "message.created",
      payload: { text: "private work", targetAgentName: "tester" },
      source: "agent:coordinator",
      channelId: "chan-1",
    };

    expect(await shouldHandleEvent(agent, controlEvent)).toBe(false);
    expect(await shouldHandleEvent(agent, auditEvent)).toBe(false);
    expect(await shouldHandleEvent(agent, channelCommandEvent)).toBe(true);
    expect(await shouldHandleEvent(agent, channelCommandRequestedEvent)).toBe(false);
    expect(await shouldHandleEvent(agent, ownEvent)).toBe(false);
    expect(await shouldHandleEvent(agent, processStartedEvent)).toBe(true);
    expect(await shouldHandleEvent(agent, processStartedEventTargetedElsewhere)).toBe(
      false,
    );
    expect(await shouldHandleEvent(agent, processOutputEvent)).toBe(true);
    expect(await shouldHandleEvent(agent, processExitedEvent)).toBe(true);
    expect(await shouldHandleEvent(agent, noopEvent)).toBe(false);
    expect(await shouldHandleEvent(agent, otherAgentChannelEvent)).toBe(true);
    expect(await shouldHandleEvent(agent, addressedByMention)).toBe(true);
    expect(await shouldHandleEvent(agent, agentThreadReply)).toBe(true);
    expect(await shouldHandleEvent(agent, highHopCount)).toBe(true);
    expect(await shouldHandleEvent(agent, targetedToOtherAgent)).toBe(false);
    expect(await shouldHandleEvent(agent, targetedToThisAgent)).toBe(true);
    expect(await shouldHandleEvent(agent, genericTargetedToOtherAgent)).toBe(false);
    expect(await shouldHandleEvent(agent, genericTargetedToThisAgent)).toBe(true);
    expect(await shouldHandleEvent(agent, userEvent)).toBe(true);
  });

  it("schedules internal self trigger event via events_schedule_self", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const before = Date.now();
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ id: "evt-scheduled" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    await executeTool(ctx, "events_schedule_self", {
      text: "remind me",
      delaySeconds: 30,
    });

    const after = Date.now();
    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toBe("/api/events");
    expect(requests[0]?.body.type).toBe("agent.scheduled.trigger");
    expect(requests[0]?.body.source).toBe("system:scheduler");
    expect(requests[0]?.body.channelId).toBe("chan-1");
    expect(requests[0]?.body.payload?.text).toBe("remind me");
    expect(requests[0]?.body.payload?.targetAgentName).toBe("tester");
    expect(requests[0]?.body.deliverAt).toBeGreaterThanOrEqual(before + 30_000);
    expect(requests[0]?.body.deliverAt).toBeLessThanOrEqual(after + 30_000);
  });

  it("gets channel recent memory via memory_channel_recent_get", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(
          JSON.stringify({
            record: {
              agentName: "tester",
              channelId: "chan-1",
              summaryText: "recent summary",
              lastProcessedAt: 123,
              version: 1,
              createdAt: 123,
              updatedAt: 123,
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(
      ctx,
      "memory_channel_recent_get",
      {},
    )) as {
      scope: string;
      mode: string;
      channelId: string;
      record?: { summaryText?: string };
    };

    expect(requests).toEqual([
      "/api/memory/channel/recent?agentName=tester&channelId=chan-1",
    ]);
    expect(result.scope).toBe("channel");
    expect(result.mode).toBe("recent");
    expect(result.channelId).toBe("chan-1");
    expect(result.record?.summaryText).toBe("recent summary");
  });

  it("gets cross full memory via memory_cross_full_get", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(
          JSON.stringify({
            record: {
              agentName: "tester",
              summaryText: "cross full summary",
              lastProcessedAt: 456,
              version: 1,
              createdAt: 456,
              updatedAt: 456,
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "memory_cross_full_get", {
      channelIds: ["chan-1", "chan-2"],
    })) as {
      scope: string;
      mode: string;
      channelIds: string[];
      record?: { summaryText?: string };
    };

    expect(requests).toEqual(["/api/memory/cross/full?agentName=tester"]);
    expect(result.scope).toBe("cross");
    expect(result.mode).toBe("full");
    expect(result.channelIds).toEqual(["chan-1", "chan-2"]);
    expect(result.record?.summaryText).toBe("cross full summary");
  });

  it("updates channel full memory via memory_channel_full_update", async () => {
    const requests: Array<{ path: string; method: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        requests.push({
          path,
          method,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              record: {
                agentName: "tester",
                channelId: "chan-1",
                summaryText: "old summary",
                lastProcessedAt: 777,
                version: 3,
                createdAt: 100,
                updatedAt: 200,
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            record: {
              agentName: "tester",
              channelId: "chan-1",
              summaryText: "new full summary",
              lastProcessedAt: 777,
              version: 4,
              createdAt: 100,
              updatedAt: 300,
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "memory_channel_full_update", {
      summaryText: "new full summary",
    })) as { record?: { summaryText?: string } };

    const putRequest = requests.find((request) => request.method === "PUT");
    expect(requests[0]?.path).toBe(
      "/api/memory/channel/full?agentName=tester&channelId=chan-1",
    );
    expect(putRequest?.path).toBe("/api/memory/channel/full");
    expect(putRequest?.body.agentName).toBe("tester");
    expect(putRequest?.body.channelId).toBe("chan-1");
    expect(putRequest?.body.summaryText).toBe("new full summary");
    expect(putRequest?.body.lastProcessedAt).toBe(777);
    expect(putRequest?.body.expectedVersion).toBe(3);
    expect(result.record?.summaryText).toBe("new full summary");
  });

  it("updates cross recent memory via memory_cross_recent_update", async () => {
    const requests: Array<{ path: string; method: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        requests.push({
          path,
          method,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              record: {
                agentName: "tester",
                summaryText: "old cross recent",
                inputSignature: "existing-input-signature",
                windowStartAt: 50,
                lastProcessedAt: 900,
                version: 2,
                createdAt: 100,
                updatedAt: 200,
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            record: {
              agentName: "tester",
              summaryText: "new cross recent",
              inputSignature: "existing-input-signature",
              windowStartAt: 50,
              lastProcessedAt: 900,
              version: 3,
              createdAt: 100,
              updatedAt: 300,
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "memory_cross_recent_update", {
      summaryText: "new cross recent",
      channelIds: ["chan-1", "chan-2"],
    })) as { channelIds?: string[]; record?: { summaryText?: string } };

    const putRequest = requests.find((request) => request.method === "PUT");
    expect(requests[0]?.path).toBe("/api/memory/cross/recent?agentName=tester");
    expect(putRequest?.path).toBe("/api/memory/cross/recent");
    expect(putRequest?.body.agentName).toBe("tester");
    expect(putRequest?.body.summaryText).toBe("new cross recent");
    expect(putRequest?.body.lastProcessedAt).toBe(900);
    expect(putRequest?.body.expectedVersion).toBe(2);
    expect(putRequest?.body.inputSignature).toBe("existing-input-signature");
    expect(result.channelIds).toEqual(["chan-1", "chan-2"]);
    expect(result.record?.summaryText).toBe("new cross recent");
  });

  it("allows zero-delay scheduling for immediate trigger", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const before = Date.now();
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ id: "evt-scheduled" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    await executeTool(ctx, "events_schedule_self", {
      text: "run now",
      delaySeconds: 0,
    });

    const after = Date.now();
    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toBe("/api/events");
    expect(requests[0]?.body.type).toBe("agent.scheduled.trigger");
    expect(requests[0]?.body.deliverAt).toBeGreaterThanOrEqual(before);
    expect(requests[0]?.body.deliverAt).toBeLessThanOrEqual(after);
  });

  it("schedules trigger events for other agents via events_scheduled_create", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const before = Date.now();
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [
                  { subscriberType: "AGENT", subscriberId: "tester" },
                  { subscriberType: "AGENT", subscriberId: "worker-a" },
                ],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ id: "evt-scheduled-other" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    await executeTool(ctx, "events_scheduled_create", {
      text: "follow up in 45s",
      targetAgentName: "worker-a",
      delaySeconds: 45,
    });

    const after = Date.now();
    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toBe("/api/events");
    expect(requests[0]?.body.type).toBe("agent.scheduled.trigger");
    expect(requests[0]?.body.source).toBe("system:scheduler");
    expect(requests[0]?.body.channelId).toBe("chan-1");
    expect(requests[0]?.body.payload?.text).toBe("follow up in 45s");
    expect(requests[0]?.body.payload?.targetAgentName).toBe("worker-a");
    expect(requests[0]?.body.deliverAt).toBeGreaterThanOrEqual(before + 45_000);
    expect(requests[0]?.body.deliverAt).toBeLessThanOrEqual(after + 45_000);
  });

  it("rejects events_scheduled_create when targetAgentName is missing", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_scheduled_create", {
      text: "follow up",
      delaySeconds: 10,
    })) as { error?: string };

    expect(typeof result.error).toBe("string");
    expect(result.error).toContain("targetAgentName");
    expect(requests).toEqual([]);
  });

  it("rejects scheduling when target agent is not a channel participant", async () => {
    const requests: Array<string> = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ id: "evt-should-not-create" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_scheduled_create", {
      text: "follow up",
      targetAgentName: "worker-a",
      delaySeconds: 30,
    })) as { error?: string };

    expect(typeof result.error).toBe("string");
    expect(result.error).toContain("not an AGENT participant");
    expect(requests).toEqual(["/api/channels"]);
  });

  it("emits custom channel events via events_emit", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ id: "evt-custom" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    await executeTool(ctx, "events_emit", {
      type: "custom.workflow.progressed",
      payload: { step: "diff-ready" },
    });

    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toBe("/api/events");
    expect(requests[0]?.body.type).toBe("custom.workflow.progressed");
    expect(requests[0]?.body.channelId).toBe("chan-1");
    expect(requests[0]?.body.source).toBe("agent:tester");
    expect(requests[0]?.body.payload).toEqual({ step: "diff-ready" });
  });

  it("accepts an events_emit payload sent as a JSON string, as some models do", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ id: "evt-custom" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const attachment = { fileId: "file-1", name: "avatar.png", mime: "image/png", size: 10 };
    const result = (await executeTool(ctx, "events_emit", {
      type: "message.created",
      payload: JSON.stringify({ text: "Here is the avatar.", attachments: [attachment] }),
    })) as { error?: string };

    expect(result.error).toBeUndefined();

    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toBe("/api/events");
    expect(requests[0]?.body.type).toBe("message.created");
    expect(requests[0]?.body.channelId).toBe("chan-1");
    expect(requests[0]?.body.source).toBe("agent:tester");
    expect(requests[0]?.body.payload).toMatchObject({ text: "Here is the avatar.", attachments: [attachment] });
  });

  it("rejects events_emit when agent is not a channel participant", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "worker-a" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ id: "evt-custom" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_emit", {
      type: "custom.workflow.progressed",
      payload: { step: "should-fail" },
      channelId: "chan-1",
    })) as { error?: string };

    expect(typeof result.error).toBe("string");
    expect(result.error).toContain("Event validation failed");
    expect(result.error).toContain("not an AGENT participant");
    expect(requests).toEqual(["/api/channels"]);
  });

  it("rejects reserved runtime event types via events_emit", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ id: "evt-custom" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    for (const reservedType of ["agent.turn.completed", "tool.executed"]) {
      const result = (await executeTool(ctx, "events_emit", {
        type: reservedType,
        payload: {},
      })) as { error?: string };
      expect(result.error).toContain("reserved for runtime bookkeeping/telemetry");
    }
    expect(requests).toHaveLength(0);
  });

  it("returns pending-timeout delivery hint when emitted event stays pending", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        requests.push({
          path,
          body: init?.body ? JSON.parse(String(init.body)) : {},
        });
        if (path === "/api/events") {
          return new Response(JSON.stringify({ id: "evt-custom", status: "PENDING" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        if (path === "/api/events/evt-custom") {
          return new Response(JSON.stringify({ id: "evt-custom", status: "PENDING" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
      validateEvent: () => ({ ok: true as const, matchedDefinitions: 1 }),
    };

    const result = (await executeTool(ctx, "events_emit", {
      type: "custom.workflow.progressed",
      payload: { step: "dispatch" },
      awaitDeliveryMs: 1,
    })) as { delivery?: { status?: string } };

    expect(requests.some((request) => request.path === "/api/events/evt-custom")).toBe(true);
    expect(result.delivery?.status).toBe("pending_timeout");
  });

  it("rejects events_emit when absolute deliverAt is stale", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-1",
                participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ id: "evt-custom" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const staleDeliverAt = Date.now() - 60_000;
    const result = (await executeTool(ctx, "events_emit", {
      type: "custom.workflow.progressed",
      payload: { step: "stale" },
      deliverAt: staleDeliverAt,
    })) as { error?: string };

    expect(typeof result.error).toBe("string");
    expect(result.error).toContain("deliverAt must be in the future");
    expect(requests).toEqual([]);
  });

  it("fails events_emit fast when composed validator rejects payload", async () => {
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async () =>
        new Response(
          JSON.stringify([
            {
              id: "chan-1",
              participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
            },
          ]),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        ),
      emitEvent: async () => {},
      emitAudit: async () => {},
      validateEvent: () => ({
        ok: false as const,
        type: "channel.command.requested",
        matchedDefinitions: 1,
        issues: [{ source: "skill:slack", message: "payload.command.payload.text: Required" }],
      }),
    };

    const result = (await executeTool(
      {
        ...ctx,
        apiFetch: async (path: string) => {
          if (path === "/api/channels") {
            return new Response(
              JSON.stringify([
                {
                  id: "chan-1",
                  participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
                },
              ]),
              {
                status: 200,
                headers: { "content-type": "application/json" },
              },
            );
          }
          return new Response(JSON.stringify({ id: "evt-custom" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        },
      },
      "events_emit",
      {
      type: "channel.command.requested",
      payload: {
        channel: { provider: "slack" },
        command: { action: "chat.postMessage", payload: {} },
      },
    },
    )) as { error?: string };
    expect(result.error).toContain("Event validation failed");
  });

  it("searches events globally via events_search", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify([{ id: "evt-1" }, { id: "evt-2" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
      listEventTypes: () => [
        { type: "slack.message.created", description: "slack msg", source: "skill:slack" },
      ],
    };

    const result = (await executeTool(ctx, "events_search", {
      typePrefix: "slack.",
      order: "desc",
      limit: 20,
    })) as { events: Array<{ id: string }> };

    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toContain("/api/events?");
    expect(requests[0]?.path).toContain("typePrefix=slack.");
    expect(requests[0]?.path).toContain("order=desc");
    expect(requests[0]?.path).toContain("limit=20");
    expect(requests[0]?.path).toContain("excludeTypePrefix=tool.");
    expect(result.events).toHaveLength(2);
  });

  it("does not exclude bookkeeping events when events_search asks for that family", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(
          JSON.stringify([
            {
              id: "tool-1",
              type: "tool.executed",
              payload: {
                tool: "events_search",
                output: { events: [{ id: "nested", payload: { text: "x".repeat(400) } }] },
              },
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
      listEventTypes: () => [
        { type: "tool.executed", description: "tool audit", source: "core" },
      ],
    };

    const result = (await executeTool(ctx, "events_search", {
      type: "tool.executed",
      all: true,
    })) as { events: Array<{ type?: string; payload?: { output?: unknown } }> };

    expect(requests[0]).toContain("type=tool.executed");
    expect(requests[0]).toContain("limit=50");
    expect(requests[0]).not.toContain("excludeTypePrefix=");
    expect(requests[0]).not.toContain("all=1");
    expect(result.events[0]?.type).toBe("tool.executed");
    expect(JSON.stringify(result.events[0]?.payload ?? {})).not.toContain("x".repeat(280));
  });

  it("lists future scheduled events via events_scheduled_list", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(JSON.stringify([{ id: "evt-scheduled" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_scheduled_list", {
      channelId: "chan-1",
      limit: 10,
    })) as { events: Array<{ id: string }> };

    expect(requests.length).toBe(1);
    expect(requests[0]).toContain("/api/events?");
    expect(requests[0]).toContain("scheduled=1");
    expect(requests[0]).toContain("channelId=chan-1");
    expect(result.events[0]?.id).toBe("evt-scheduled");
  });

  it("lists consumed scheduled history via events_scheduled_list pagination filters", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(JSON.stringify([{ id: "evt-consumed" }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_scheduled_list", {
      channelId: "chan-1",
      includeConsumed: true,
      status: "DELIVERED",
      after: 100,
      before: 200,
      order: "asc",
      limit: 5,
    })) as { events: Array<{ id: string }> };

    expect(requests.length).toBe(1);
    expect(requests[0]).toContain("scheduled=1");
    expect(requests[0]).toContain("includeConsumed=1");
    expect(requests[0]).toContain("status=DELIVERED");
    expect(requests[0]).toContain("after=100");
    expect(requests[0]).toContain("before=200");
    expect(requests[0]).toContain("order=asc");
    expect(requests[0]).toContain("limit=5");
    expect(result.events[0]?.id).toBe("evt-consumed");
  });

  it("updates scheduled events via events_scheduled_update", async () => {
    const requests: Array<{ path: string; method: string; body: any }> = [];
    const before = Date.now();
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const bodyText = init?.body ? String(init.body) : "";
        requests.push({
          path,
          method,
          body: bodyText ? JSON.parse(bodyText) : {},
        });
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              id: "evt-scheduled",
              type: "message.created",
              source: "agent:tester",
              channelId: "chan-1",
              payload: { text: "old text" },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify({ id: "evt-scheduled", payload: { text: "new text" } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_scheduled_update", {
      eventId: "evt-scheduled",
      delaySeconds: 60,
      text: "new text",
    })) as { eventId: string; event: { id: string } };
    const patchRequest = requests.find((request) => request.method === "PATCH");
    expect(requests.some((request) => request.method === "GET")).toBe(true);
    expect(patchRequest?.path).toBe("/api/events/evt-scheduled");
    expect(patchRequest?.body.payload?.text).toBe("new text");
    expect(patchRequest?.body.deliverAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(result.eventId).toBe("evt-scheduled");
    expect(result.event.id).toBe("evt-scheduled");
  });

  it("rejects events_scheduled_update when absolute deliverAt is stale", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(
          JSON.stringify({
            id: "evt-scheduled",
            type: "message.created",
            source: "agent:tester",
            channelId: "chan-1",
            payload: { text: "old text" },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const staleDeliverAt = Date.now() - 60_000;
    const result = (await executeTool(ctx, "events_scheduled_update", {
      eventId: "evt-scheduled",
      deliverAt: staleDeliverAt,
    })) as { error?: string };

    expect(typeof result.error).toBe("string");
    expect(result.error).toContain("deliverAt must be in the future");
    expect(requests).toEqual([]);
  });

  it("rejects events_scheduled_update payload that fails shape validation", async () => {
    const requests: Array<{ path: string; method: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const bodyText = init?.body ? String(init.body) : "";
        requests.push({
          path,
          method,
          body: bodyText ? JSON.parse(bodyText) : {},
        });
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              id: "evt-scheduled",
              type: "channel.command.requested",
              source: "agent:tester",
              channelId: "chan-1",
              payload: { channel: { provider: "slack" }, command: { action: "chat.postMessage" } },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(
          JSON.stringify({ id: "evt-scheduled", payload: { text: "bad payload" } }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
      validateEvent: () => ({
        ok: false as const,
        type: "channel.command.requested",
        matchedDefinitions: 1,
        issues: [{ source: "core", message: "payload.command.payload.text: Required" }],
      }),
    };

    const result = (await executeTool(ctx, "events_scheduled_update", {
      eventId: "evt-scheduled",
      payload: { text: "bad payload" },
    })) as { error?: string };
    expect(result.error).toContain("Event validation failed");
    expect(requests.some((request) => request.method === "PATCH")).toBe(false);
  });

  it("deletes scheduled events via events_scheduled_delete", async () => {
    const requests: Array<{ path: string; method: string }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({ path, method: init?.method ?? "GET" });
        return new Response(JSON.stringify({ ok: true, deleted: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_scheduled_delete", {
      eventId: "evt-scheduled",
    })) as { deleted?: boolean };
    expect(requests).toEqual([
      { path: "/api/events/evt-scheduled", method: "DELETE" },
    ]);
    expect(result.deleted).toBe(true);
  });

  it("returns a validation error for unknown events_search typePrefix", async () => {
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      emitEvent: async () => {},
      emitAudit: async () => {},
      listEventTypes: () => [
        { type: "message.created", description: "msg", source: "core" },
      ],
    };

    const result = (await executeTool(ctx, "events_search", {
      typePrefix: "not-real.",
    })) as { error?: string };

    expect(typeof result.error).toBe("string");
    expect(result.error).toContain("Unknown event typePrefix");
  });

  it("returns compact event type listings by default", async () => {
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      emitEvent: async () => {},
      emitAudit: async () => {},
      listEventTypes: () => [
        {
          type: "message.created",
          description: "message",
          source: "core",
          schemaKind: "event" as const,
          schema: { type: "object" },
          payloadExample: { text: "hi" },
        },
      ],
    };

    const result = (await executeTool(ctx, "events_event_types", {})) as {
      eventTypes?: Array<Record<string, unknown>>;
    };
    const first = result.eventTypes?.[0] ?? {};
    expect(first.type).toBe("message.created");
    expect(first.description).toBe("message");
    expect(first.source).toBe("core");
    expect("schema" in first).toBe(false);
    expect("payloadExample" in first).toBe(false);
  });

  it("includes schema and examples when requested in events_event_types", async () => {
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async () =>
        new Response(JSON.stringify([]), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      emitEvent: async () => {},
      emitAudit: async () => {},
      listEventTypes: () => [
        {
          type: "message.created",
          description: "message",
          source: "core",
          schemaKind: "event" as const,
          schema: { type: "object" },
          payloadExample: { text: "hi" },
        },
      ],
    };

    const result = (await executeTool(ctx, "events_event_types", {
      includeSchema: true,
      includeExamples: true,
    })) as {
      eventTypes?: Array<Record<string, unknown>>;
    };
    const first = result.eventTypes?.[0] ?? {};
    expect(first.type).toBe("message.created");
    expect(first.schema).toEqual({ type: "object" });
    expect(first.payloadExample).toEqual({ text: "hi" });
  });

  it("lists/filter agents via agents_search", async () => {
    const requests: Array<string> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        return new Response(
          JSON.stringify([
            { name: "worker-a", runtimeState: "RUNNING", desiredState: "RUNNING" },
            { name: "worker-b", runtimeState: "STOPPED", desiredState: "STOPPED" },
          ]),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "agents_search", {
      runtimeState: "RUNNING",
    })) as { agents: Array<{ name: string }>; totalMatched: number };

    expect(requests).toEqual(["/api/agents"]);
    expect(result.totalMatched).toBe(1);
    expect(result.agents[0]?.name).toBe("worker-a");
  });

  it("creates agents via agents_create with runner and channel defaults", async () => {
    const requests: Array<{ path: string; init?: RequestInit; body?: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
        assignedRunnerId: "runner-1",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ path, init, body });
        return new Response(JSON.stringify(path === "/api/agents" ? { id: "agent-id" } : { ok: true }), {
          status: path === "/api/agents" ? 201 : 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "agents_create", {
      name: "worker-c",
      description: "Does delegated work",
      joinCurrentChannel: true,
    })) as { ok?: boolean; agentName?: string; joinedChannel?: { channelId?: string } };

    expect(result.ok).toBe(true);
    expect(result.agentName).toBe("worker-c");
    expect(result.joinedChannel?.channelId).toBe("chan-1");
    expect(requests).toHaveLength(2);
    expect(requests[0]?.path).toBe("/api/agents");
    expect(requests[0]?.body).toMatchObject({
      name: "worker-c",
      modelId: "openai:gpt-4o-mini",
      workspacePath: ".orgops-data/workspaces/worker-c",
      assignedRunnerId: "runner-1",
      mode: "CLASSIC",
      runtimeState: "STOPPED",
      desiredState: "RUNNING",
      description: "Does delegated work",
    });
    expect(requests[1]?.path).toBe("/api/channels/chan-1/subscribe");
    expect(requests[1]?.body).toEqual({
      subscriberType: "AGENT",
      subscriberId: "worker-c",
    });
  });

  it("creates integration keys via agents_create_integration_key", async () => {
    const requests: Array<{ path: string; init?: RequestInit; body?: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
        assignedRunnerId: "runner-1",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ path, init, body });
        return new Response(
          JSON.stringify({
            id: "key-1",
            name: body?.name,
            agentName: body?.agentName,
            token: "org_sk_test",
          }),
          {
            status: 201,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "agents_create_integration_key", {
      name: "webhook",
    })) as { ok?: boolean; agentName?: string; key?: { token?: string } };

    expect(result.ok).toBe(true);
    expect(result.agentName).toBe("tester");
    expect(result.key?.token).toBe("org_sk_test");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/api/integration-keys");
    expect(requests[0]?.init?.method).toBe("POST");
    expect(requests[0]?.init?.headers).toMatchObject({
      "content-type": "application/json",
      "x-orgops-agent-name": "tester",
    });
    expect(requests[0]?.body).toEqual({
      name: "webhook",
      agentName: "tester",
    });
  });

  it("updates agents via agents_update with wrappedConfigJson", async () => {
    const requests: Array<{ path: string; init?: RequestInit; body?: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
        assignedRunnerId: "runner-1",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ path, init, body });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "agents_update", {
      agentName: "TestOrgOpsCoordinator",
      wrappedConfigJson: JSON.stringify({
        kind: "openclaw",
        harness: "command",
        runtime: { command: "./run-openclaw.sh" },
      }),
      desiredState: "RUNNING",
    })) as { ok?: boolean; agentName?: string };

    expect(result.ok).toBe(true);
    expect(result.agentName).toBe("TestOrgOpsCoordinator");
    expect(requests).toHaveLength(1);
    expect(requests[0]?.path).toBe("/api/agents/TestOrgOpsCoordinator");
    expect(requests[0]?.init?.method).toBe("PATCH");
    expect(requests[0]?.body).toEqual({
      wrappedConfig: {
        kind: "openclaw",
        harness: "command",
        runtime: { command: "./run-openclaw.sh" },
      },
      desiredState: "RUNNING",
    });
  });

  it("passes the streamReplies setting through agents_create and agents_update", async () => {
    const bodies: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
        assignedRunnerId: "runner-1",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        bodies.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return Response.json(path === "/api/agents" ? { id: "agent-id" } : { ok: true }, {
          status: path === "/api/agents" ? 201 : 200,
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    await executeTool(ctx, "agents_create", { name: "worker-s", streamReplies: true });
    await executeTool(ctx, "agents_update", { agentName: "worker-s", streamReplies: false });

    expect(bodies.find((entry) => entry.path === "/api/agents")?.body?.streamReplies).toBe(true);
    expect(bodies.find((entry) => entry.path === "/api/agents/worker-s")?.body).toEqual({
      streamReplies: false,
    });
  });

  it("lists channels via events_channels_list", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(
          JSON.stringify([
            {
              id: "chan-a",
              name: "slack:T1:C1",
              kind: "INTEGRATION_BRIDGE",
              participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
            },
            {
              id: "chan-b",
              name: "main",
              kind: "GROUP",
              participants: [{ subscriberType: "HUMAN", subscriberId: "admin" }],
            },
          ]),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channels_list", {
      nameContains: "slack:",
      participantType: "agent",
      participantId: "tester",
      limit: 10,
    })) as { channels: Array<{ id: string }>; totalMatched: number };

    expect(requests.length).toBe(1);
    expect(requests[0]?.path).toBe("/api/channels");
    expect(result.totalMatched).toBe(1);
    expect(result.channels[0]?.id).toBe("chan-a");
  });

  it("blocks participant management on integration bridge channels", async () => {
    const requests: string[] = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string) => {
        requests.push(path);
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              {
                id: "chan-integration",
                name: "slack:T1:C1",
                kind: "INTEGRATION_BRIDGE",
                participants: [],
              },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channel_participant_add", {
      channelId: "chan-integration",
      agentName: "worker-a",
    })) as { error?: string };

    expect(requests).toEqual(["/api/channels"]);
    expect(result.error).toContain("Integration bridge channels");
  });

  it("adds a HUMAN channel participant via events_channel_participant_add", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([{ id: "chan-1", name: "team", kind: "GROUP", participants: [] }]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channel_participant_add", {
      channelId: "chan-1",
      subscriberType: "human",
      subscriberId: "alice",
    })) as {
      ok?: boolean;
      channelId?: string;
      subscriberType?: string;
      subscriberId?: string;
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.channelId).toBe("chan-1");
    expect(result.subscriberType).toBe("HUMAN");
    expect(result.subscriberId).toBe("alice");
    expect(requests[0]?.path).toBe("/api/channels");
    expect(requests[1]?.path).toBe("/api/channels/chan-1/subscribe");
    expect(requests[1]?.body).toEqual({
      subscriberType: "HUMAN",
      subscriberId: "alice",
    });
  });

  it("keeps legacy agentName args for events_channel_participant_add", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([{ id: "chan-1", name: "team", kind: "GROUP", participants: [] }]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channel_participant_add", {
      channelId: "chan-1",
      agentName: "worker-a",
    })) as {
      ok?: boolean;
      subscriberType?: string;
      subscriberId?: string;
      agentName?: string;
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.subscriberType).toBe("AGENT");
    expect(result.subscriberId).toBe("worker-a");
    expect(result.agentName).toBe("worker-a");
    expect(requests[1]?.path).toBe("/api/channels/chan-1/subscribe");
    expect(requests[1]?.body).toEqual({
      subscriberType: "AGENT",
      subscriberId: "worker-a",
    });
  });

  it("removes a HUMAN channel participant via events_channel_participant_remove", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([{ id: "chan-1", name: "team", kind: "GROUP", participants: [] }]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channel_participant_remove", {
      channelId: "chan-1",
      subscriberType: "HUMAN",
      subscriberId: "alice",
    })) as {
      ok?: boolean;
      channelId?: string;
      subscriberType?: string;
      subscriberId?: string;
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.channelId).toBe("chan-1");
    expect(result.subscriberType).toBe("HUMAN");
    expect(result.subscriberId).toBe("alice");
    expect(requests[0]?.path).toBe("/api/channels");
    expect(requests[1]?.path).toBe("/api/channels/chan-1/unsubscribe");
    expect(requests[1]?.body).toEqual({
      subscriberType: "HUMAN",
      subscriberId: "alice",
    });
  });

  it("joins the current channel with default agent via events_channel_join", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              { id: "chan-1", name: "main", kind: "GROUP", participants: [] },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channel_join", {})) as {
      ok?: boolean;
      channelId?: string;
      agentName?: string;
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.channelId).toBe("chan-1");
    expect(result.agentName).toBe("tester");
    expect(requests[0]?.path).toBe("/api/channels");
    expect(requests[1]?.path).toBe("/api/channels/chan-1/subscribe");
    expect(requests[1]?.body).toEqual({
      subscriberType: "AGENT",
      subscriberId: "tester",
    });
  });

  it("removes an explicit agent via events_channel_leave", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        soulContents: "role prompt",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        if (path === "/api/channels") {
          return new Response(
            JSON.stringify([
              { id: "chan-2", name: "team", kind: "GROUP", participants: [] },
            ]),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const result = (await executeTool(ctx, "events_channel_leave", {
      channelId: "chan-2",
      agentName: "worker-a",
    })) as {
      ok?: boolean;
      channelId?: string;
      agentName?: string;
      error?: string;
    };

    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(result.channelId).toBe("chan-2");
    expect(result.agentName).toBe("worker-a");
    expect(requests[0]?.path).toBe("/api/channels");
    expect(requests[1]?.path).toBe("/api/channels/chan-2/unsubscribe");
    expect(requests[1]?.body).toEqual({
      subscriberType: "AGENT",
      subscriberId: "worker-a",
    });
  });

  it("gracefully terminates spawned processes during shutdown", async () => {
    const requests: Array<{ path: string; body: any }> = [];
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      extraAllowedRoots: [],
      apiFetch: async (path: string, init?: RequestInit) => {
        requests.push({
          path,
          body: JSON.parse(String(init?.body ?? "{}")),
        });
        return new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      },
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const started = (await executeTool(ctx, "shell_start", {
      cmd: "echo ready; sleep 30",
    })) as { processId: string };
    expect(typeof started.processId).toBe("string");
    // Stop a command that is really running: on Windows a shell stopped while it is still
    // starting can leave its child process behind.
    await vi.waitFor(
      () => expect(requests.some((request) => request.path.endsWith("/output"))).toBe(true),
      { timeout: 10_000 },
    );

    const summary = await stopAllRunningProcesses(4000);
    expect(summary.processCount).toBeGreaterThanOrEqual(1);
    expect(summary.terminated + summary.killed).toBeGreaterThanOrEqual(1);

    const exitRequest = requests.find((request) =>
      request.path.includes(`/api/processes/${started.processId}/exit`),
    );
    expect(exitRequest).toBeDefined();
    expect(exitRequest?.body.state).toBe("TERMINATED");
  });

  it("reports shell_status as not running after process exits", async () => {
    const ctx = {
      agent: {
        name: "tester",
        workspacePath: "/tmp",
        modelId: "openai:gpt-4o-mini",
        desiredState: "RUNNING",
        runtimeState: "RUNNING",
      },
      triggerEvent: {
        id: "evt-trigger",
        type: "message.created",
        payload: { text: "hello" },
        source: "human:alice",
        channelId: "chan-1",
      },
      channelId: "chan-1",
      injectionEnv: {},
      extraAllowedRoots: [],
      apiFetch: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      emitEvent: async () => {},
      emitAudit: async () => {},
    };

    const started = (await executeTool(ctx, "shell_start", {
      cmd: "sleep 0.1",
    })) as { processId: string };
    let status = { running: true };
    const deadline = Date.now() + 3000;
    while (status.running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = (await executeTool(ctx, "shell_status", {
        processId: started.processId,
      })) as { running: boolean };
    }
    expect(status.running).toBe(false);
  });
});
