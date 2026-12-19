import { beforeEach, describe, expect, it, vi } from "vitest";
import { generate, type LlmTool } from "@orgops/llm";
import { clearOrgOpsPlugins, registerOrgOpsPlugin, type PluginTurnContext } from "@orgops/schemas";
import { createTurnExecutor } from "./turn-executor";
import { TURN_CANCEL_EVENT_TYPE, createTurnCancellations, type ActiveTurnCancel } from "./turn-cancel";
import type { ReplyDraftMessage } from "./reply-draft";
import type { Agent, Event } from "./types";

vi.mock("@orgops/llm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@orgops/llm")>()),
  generate: vi.fn(),
}));

const agent: Agent = {
  name: "tester",
  workspacePath: "/tmp",
  modelId: "openai:gpt-4o-mini",
  desiredState: "RUNNING",
  runtimeState: "RUNNING",
  memoryContextMode: "OFF",
  emitAuditEvents: false,
};

const trigger: Event = {
  id: "trigger",
  type: "message.created",
  source: "human:test",
  channelId: "chat",
  payload: { text: "question" },
};

function setup(
  options: {
    pendingEventBatches?: Event[][];
    // Served to the turn's Stop-first late pull (typePrefix=agent.turn.cancel_requested).
    pendingStops?: Event[][];
    fetch?: (path: string, init?: RequestInit) => Response | undefined;
    source?: string;
    agentOverrides?: Partial<Agent>;
    trigger?: Partial<Event>;
    events?: Event[];
    replyDrafts?: boolean;
    secrets?: Record<string, string>;
  } = {},
) {
  const emitted: Array<{
    id?: string;
    type?: string;
    payload?: Record<string, unknown>;
    idempotencyKey?: string;
    deliverAt?: number;
  }> = [];
  const drafts: ReplyDraftMessage[] = [];
  let pendingEventBatchIndex = 0;
  const turnCancellations = createTurnCancellations();
  // Tests reach the running turn's cancel handle through `active`.
  const handles: { active?: ActiveTurnCancel } = {};
  const begin = turnCancellations.begin;
  turnCancellations.begin = (input) => (handles.active = begin(input));
  const apiFetch = vi.fn(async (path: string, init?: RequestInit) => {
    const custom = options.fetch?.(path, init);
    if (custom) return custom;
    if (path === "/api/channels") {
      return Response.json([
        {
          id: "chat",
          participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
        },
      ]);
    }
    if (path.startsWith("/api/events?") && path.includes(`typePrefix=${TURN_CANCEL_EVENT_TYPE}`)) {
      return Response.json(options.pendingStops?.shift() ?? []);
    }
    if (path.startsWith("/api/events?")) {
      return Response.json(options.pendingEventBatches?.[pendingEventBatchIndex++] ?? []);
    }
    if (path === "/api/events" && init?.method === "POST") {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      return Response.json({ id: "evt-posted", status: "DELIVERED", ...body });
    }
    throw new Error(`Unexpected API call ${init?.method ?? "GET"} ${path}`);
  });
  const execute = createTurnExecutor({
    projectRoot: "/tmp",
    skillRoots: [],
    llmCallTimeoutMs: 10_000,
    turnCancellations,
    ...(options.replyDrafts ? { replyDrafts: { send: (message: ReplyDraftMessage) => drafts.push(message) } } : {}),
    api: {
      apiFetch,
      emitEvent: async (event) => {
        emitted.push(event as { type?: string; payload?: Record<string, unknown> });
      },
      listChannels: async () => (await apiFetch("/api/channels")).json(),
      getChannelRecord: async () => ({
        id: "chat",
        participants: [{ subscriberType: "AGENT", subscriberId: "tester" }],
      }),
      getChannelParticipationValidationError: async () => null,
      ensureLifecycleChannel: async () => "lifecycle",
      getPackageSecretsEnv: async () => options.secrets ?? {},
    },
  });
  return {
    emitted,
    drafts,
    apiFetch,
    turnCancellations,
    handles,
    run: () =>
      execute(
        { ...agent, ...options.agentOverrides },
        options.events ?? [
          {
            ...trigger,
            ...options.trigger,
            source: options.source ?? options.trigger?.source ?? trigger.source,
          },
        ],
      ),
  };
}

async function emit(
  tools: Record<string, LlmTool> | undefined,
  text: string,
  input?: { stageUntilTurnSettled?: boolean },
) {
  return tools?.events_emit?.execute?.({
    type: "message.created",
    payload: { text },
    ...(input?.stageUntilTurnSettled ? { stageUntilTurnSettled: true } : {}),
  });
}

beforeEach(() => {
  vi.mocked(generate).mockReset();
});

const stopEvent = (triggerEventId = "trigger"): Event => ({
  id: `stop-${triggerEventId}`,
  type: TURN_CANCEL_EVENT_TYPE,
  source: "human:ana",
  channelId: "chat",
  payload: { targetAgentName: "tester", triggerEventId, requestedBy: "human:ana" },
});

describe("turn context providers", () => {
  it.each([
    ["OFF", null, false],
    ["FULL_CHANNEL_EVENTS", null, true],
    ["FULL_CHANNEL_EVENTS", "agent.context.cleared", false],
    ["FULL_CHANNEL_EVENTS", "agent.context.compacted", false],
  ] as const)("composes scoped reference data before the batch (%s, %s)", async (mode, boundary, includeHistory) => {
    const request = vi.fn((ctx: PluginTurnContext) =>
      ctx.getSecret("APP_TOKEN") === "test-secret" ? "private-preference" : null);
    registerOrgOpsPlugin({
      name: "test", contextAgentNames: ["tester"], replacesBridgeOrigin: true, provideTurnContext: request,
    });
    try {
      const ctx = setup({
        secrets: { APP_TOKEN: "test-secret" },
        agentOverrides: { memoryContextMode: mode, emitAuditEvents: true },
        fetch: (path) => {
          if (path === "/api/channels") {
            const participants = [{ subscriberType: "AGENT", subscriberId: "tester" }];
            return Response.json([
              { id: "chat", kind: "INTEGRATION_BRIDGE", parentChannelId: "parent", participants },
              { id: "parent", participants },
            ]);
          }
          if (boundary && path.includes("typePrefix=agent.context.")) {
            return Response.json([{ id: "boundary", type: boundary, createdAt: 100 }]);
          }
        },
      });
      vi.mocked(generate).mockResolvedValueOnce({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","noReply":true}' });
      await ctx.run();
      expect(request).toHaveBeenCalledTimes(1);
      expect(ctx.apiFetch.mock.calls.some(([path]) => path === "/api/channels/chat/context")).toBe(false);
      expect(request.mock.calls[0]![0]).toMatchObject({
        agentName: "tester", channelId: "chat", channelKind: "INTEGRATION_BRIDGE", includeHistory,
        apiFetch: ctx.apiFetch,
      });
      const messages = vi.mocked(generate).mock.calls[0]![1];
      const index = messages.findIndex(m => String(m.content).includes("private-preference"));
      expect(index).toBeGreaterThan(0);
      expect(messages[index]?.role).toBe("user");
      expect(messages.slice(index + 1).some(m => String(m.content).includes("question"))).toBe(true);
      expect(JSON.stringify(messages)).not.toContain("test-secret");
      expect(JSON.stringify(ctx.emitted)).not.toContain("private-preference");
      expect(JSON.stringify(ctx.emitted)).toContain("context provider data omitted");
    } finally {
      clearOrgOpsPlugins();
    }
  });

  it.each([undefined, false, true])("respects replacesBridgeOrigin=%s even on failure", async replacesBridgeOrigin => {
    registerOrgOpsPlugin({
      name: "other", contextAgentNames: ["other"], replacesBridgeOrigin: true, provideTurnContext: () => null,
    });
    registerOrgOpsPlugin({
      name: "test", replacesBridgeOrigin, provideTurnContext: () => { throw Error("failed"); },
    });
    try {
      const participants = [{ subscriberType: "AGENT", subscriberId: "tester" }];
      const ctx = setup({
        agentOverrides: { memoryContextMode: "FULL_CHANNEL_EVENTS" },
        fetch: path => {
          if (path === "/api/channels") return Response.json([
            { id: "chat", kind: "INTEGRATION_BRIDGE", parentChannelId: "parent", participants },
            { id: "parent", participants },
          ]);
          if (path === "/api/channels/chat/context") return Response.json({
            origin: { id: "origin-event", channelId: "parent", payload: { text: "prior" } },
          });
        },
      });
      vi.mocked(generate).mockResolvedValueOnce({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","noReply":true}' });
      await ctx.run();
      expect(JSON.stringify(vi.mocked(generate).mock.calls[0]![1]).includes("origin-event")).toBe(!replacesBridgeOrigin);
    } finally {
      clearOrgOpsPlugins();
    }
  });
});

describe("CLASSIC deliberate silence", () => {
  it("bounds channel enrichment and distinguishes participation from subscription", async () => {
    const participants = [{ subscriberType: "AGENT", subscriberId: "tester" }];
    const ctx = setup({
      agentOverrides: { memoryContextMode: "FULL_CHANNEL_EVENTS" },
      pendingEventBatches: [[], [{ ...trigger, id: "prior", source: "agent:tester", createdAt: 1 }], []],
      fetch: (path) => {
        if (path === "/api/channels") return Response.json([
          { id: "chat", parentChannelId: "root", forkKind: "thread", participants, metadata: { large: "z".repeat(50000) } },
          { id: "root", participants },
          { id: "private-sibling", parentChannelId: "root", visibility: "PRIVATE" },
        ]);
        if (path === "/api/channels/chat/context") {
          return Response.json({ origin: { id: "origin-event", channelId: "root", payload: { text: "y".repeat(50000) } } });
        }
      },
      trigger: {
        type: "channel.event.created", source: "channel:slack:tester",
        payload: { channel: { provider: "slack", threadId: "thread-1" }, data: { mentioned: false, channelType: "im" } },
      },
    });
    vi.mocked(generate).mockImplementationOnce(async (_model, messages) => {
      const prompt = messages.map(({ content }) => String(content)).join("\n");
      expect(prompt).toContain('"priorParticipationInLoadedHistory":true');
      expect(prompt).toContain('"mentioned":false,"channelType":"im","direct":true,"threadId":"thread-1"');
      expect(prompt).toContain("origin-event");
      expect(prompt).not.toContain("private-sibling");
      expect(prompt).not.toContain("z".repeat(1000));
      expect(prompt).not.toContain("y".repeat(1000));
      return { text: "", toolCalls: [{ toolName: "noop" }] };
    });
    await ctx.run();
  });

  it.each([
    ["json", '{"turnStatus":"WORK_FULLY_COMPLETE","noReply":true}'],
    ["plain-text", "ORGOPS_TURN_STATUS: NO_REPLY"],
  ] as const)("ends %s human turns without a corrective attempt or fallback", async (replyContract, text) => {
    const ctx = setup({ agentOverrides: { modelCapabilities: { replyContract } } });
    vi.mocked(generate).mockImplementationOnce(async (_model, _messages, options) => {
      expect(options?.tools?.noop).toBeDefined();
      expect(options?.tools?.noop?.execute).toBeUndefined();
      return { text, toolCalls: [], toolResults: [] };
    });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ctx.emitted.some((event) => event.type === "message.created")).toBe(false);
    expect(ctx.emitted.at(-1)).toMatchObject({ type: "agent.turn.completed", payload: { noReply: true } });
  });

  it("still handles a late request after deciding to stay silent", async () => {
    const ctx = setup({ pendingEventBatches: [[{ ...trigger, id: "late" }]] });
    vi.mocked(generate)
      .mockResolvedValueOnce({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","noReply":true}' })
      .mockResolvedValueOnce({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","message":"answer"}' });
    expect(await ctx.run()).toEqual({ handledEventIds: ["trigger", "late"] });
    expect(ctx.emitted.filter((event) => event.type === "message.created"))
      .toMatchObject([{ payload: { text: "answer" } }]);
  });
});

describe("CLASSIC turn cancellation", () => {
  it("stops the model call, posts nothing held back, and completes the turn as cancelled", async () => {
    const ctx = setup();
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      // The model stages a reply, then keeps working until the turn is aborted.
      await emit(options?.tools, "half-finished answer", { stageUntilTurnSettled: true });
      expect(ctx.turnCancellations.request(stopEvent())).toBe(true);
      return new Promise((_resolve, reject) => {
        if (options?.abortSignal?.aborted) reject(options.abortSignal.reason);
        options?.abortSignal?.addEventListener("abort", () => reject(options.abortSignal!.reason), { once: true });
      });
    });
    // The stopped turn's batch is acknowledged, so it is not retried.
    await expect(ctx.run()).resolves.toEqual({ handledEventIds: ["trigger"] });
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ctx.emitted.filter((event) => event.type === "message.created")).toHaveLength(0);
    expect(ctx.emitted.at(-1)).toMatchObject({
      type: "agent.turn.completed",
      payload: { triggerEventId: "trigger", cancelled: true, noReply: true },
    });
  });

  it("never polls the API for a Stop", async () => {
    const ctx = setup();
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      await emit(options?.tools, "answer");
      return { text: "", toolCalls: [{ toolName: "turn_finish", input: { outcome: "completed" } }], finishReason: "tool-calls" } as any;
    });
    await ctx.run();
    const paths = ctx.apiFetch.mock.calls.map(([path]) => String(path));
    expect(paths.some((path) => path.includes("/turns/cancel"))).toBe(false);
    expect(ctx.emitted.some((event) => event.type === "agent.turn.completed" && event.payload?.cancelled)).toBe(false);
  });

  it("reports the cancelled turn only after its processes stopped", async () => {
    const ctx = setup();
    let stoppedAt = 0;
    let completedAt = 0;
    const emitted = ctx.emitted;
    const push = emitted.push.bind(emitted);
    emitted.push = (...items) => {
      if (items.some((item) => item.type === "agent.turn.completed")) completedAt = Date.now();
      return push(...items);
    };
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      ctx.handles.active!.onCancel(
        () => new Promise((resolve) => setTimeout(() => resolve((stoppedAt = Date.now())), 50)),
      );
      ctx.turnCancellations.request(stopEvent());
      throw options?.abortSignal?.reason;
    });
    await ctx.run();
    expect(stoppedAt).toBeGreaterThan(0);
    expect(completedAt).toBeGreaterThanOrEqual(stoppedAt);
    expect(ctx.emitted.at(-1)).toMatchObject({ type: "agent.turn.completed", payload: { cancelled: true } });
  });
});

describe("CLASSIC turn cancellation from the late-event pull", () => {
  it("stops when the turn's own late-event pull picks up the Stop, leaving other late events pending", async () => {
    const lateMessage: Event = {
      id: "late-human",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "do this instead" },
      createdAt: 3,
    };
    const ctx = setup({
      pendingStops: [[{ ...stopEvent(), createdAt: 2 }]],
      pendingEventBatches: [[lateMessage], []],
    });
    vi.mocked(generate).mockResolvedValue({
      toolCalls: [] as never[],
      toolResults: [] as never[],
      text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"first answer"}}',
    } as any);
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ctx.emitted.at(-1)).toMatchObject({
      type: "agent.turn.completed",
      payload: { triggerEventId: "trigger", cancelled: true },
    });
    // The late message was never fetched (and so never marked delivered); the next turn gets it.
    const pulls = ctx.apiFetch.mock.calls.map(([path]) => String(path)).filter((path) => path.startsWith("/api/events?"));
    expect(pulls.every((path) => path.includes(`typePrefix=${TURN_CANCEL_EVENT_TYPE}`))).toBe(true);
  });

  it("leaves Stop events out of the general late-event pull", async () => {
    const lateEvent: Event = {
      id: "late-human",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "also answer this" },
      createdAt: 2,
    };
    const ctx = setup({ pendingEventBatches: [[lateEvent], []] });
    vi.mocked(generate).mockResolvedValue({
      toolCalls: [] as never[],
      toolResults: [] as never[],
      text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"answer"}}',
    } as any);
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);
    const general = ctx.apiFetch.mock.calls
      .map(([path]) => String(path))
      .filter((path) => path.startsWith("/api/events?") && !path.includes("typePrefix="));
    expect(general.length).toBeGreaterThan(0);
    expect(general.every((path) => path.includes(`excludeTypePrefix=${TURN_CANCEL_EVENT_TYPE}`))).toBe(true);
  });

  it("reports late events the stopped turn already read as handled, so they are not retried", async () => {
    const lateEvent: Event = {
      id: "late-human",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "also answer this" },
      createdAt: 2,
    };
    const ctx = setup({
      pendingStops: [[], [{ ...stopEvent(), createdAt: 3 }]],
      pendingEventBatches: [[lateEvent], []],
    });
    vi.mocked(generate).mockResolvedValue({
      toolCalls: [] as never[],
      toolResults: [] as never[],
      text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"answer"}}',
    } as any);
    const result = await ctx.run();
    expect(ctx.emitted.at(-1)).toMatchObject({
      type: "agent.turn.completed",
      payload: { triggerEventId: "trigger", cancelled: true },
    });
    expect(result?.handledEventIds).toEqual(expect.arrayContaining(["trigger", "late-human"]));
  });
});

describe("CLASSIC turn cancellation before fallback replies", () => {
  it("aborts the final summary and posts nothing when Stop arrives during it", async () => {
    const ctx = setup();
    const exhausted = {
      text: "",
      finishReason: "tool-calls",
      toolCalls: [{ toolName: "shell_run" }],
      responseMessages: [{ role: "assistant" as const, content: "Started the job." }],
    };
    let summarySignal: AbortSignal | undefined;
    vi.mocked(generate)
      .mockResolvedValueOnce(exhausted as any)
      .mockImplementationOnce(async (_model, _messages, options) => {
        summarySignal = options?.abortSignal;
        ctx.turnCancellations.request(stopEvent());
        return new Promise((_resolve, reject) => {
          if (summarySignal?.aborted) reject(summarySignal.reason);
          summarySignal?.addEventListener("abort", () => reject(summarySignal!.reason), { once: true });
        });
      });
    const started = Date.now();
    await ctx.run();
    expect(Date.now() - started).toBeLessThan(2000);
    expect(summarySignal?.aborted).toBe(true);
    expect(ctx.emitted.filter((event) => event.type === "message.created")).toHaveLength(0);
    expect(ctx.emitted.at(-1)).toMatchObject({ type: "agent.turn.completed", payload: { cancelled: true } });
  });

  it("posts no completion fallback when Stop arrives during the last attempt", async () => {
    const ctx = setup();
    let calls = 0;
    vi.mocked(generate).mockImplementation(async () => {
      calls += 1;
      if (calls === 3) ctx.turnCancellations.request(stopEvent());
      return { text: "not json", toolCalls: [], toolResults: [], finishReason: "stop" } as any;
    });
    await ctx.run();
    expect(ctx.emitted.filter((event) => event.type === "message.created")).toHaveLength(0);
    expect(ctx.emitted.at(-1)).toMatchObject({ type: "agent.turn.completed", payload: { cancelled: true } });
  });
});

describe("CLASSIC empty final output", () => {
  it("posts an incomplete-work notice for a human tool-only turn without a transcript", async () => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValue({
      text: "",
      toolCalls: [{ toolName: "shell_run" }],
      toolResults: [{ toolName: "shell_run" }],
      finishReason: "tool-calls",
    });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ctx.emitted.filter((event) => event.type === "message.created")).toHaveLength(1);
    expect(ctx.emitted.find((event) => event.type === "message.created")?.payload?.text).toContain("may be incomplete");
    expect(ctx.emitted.find((event) => event.type === "agent.turn.completed")?.payload).toMatchObject({
      completedWithFallback: true,
    });
  });

  it("starts future prompt history at a compacted whole-channel boundary", async () => {
    const compactMarker: Event = {
      id: "compact-1",
      type: "agent.context.compacted",
      source: "agent:tester",
      channelId: "chat",
      payload: {
        targetAgentName: "tester",
        summary: "Preserved whole-channel memory.",
        cutoffAt: 100,
      },
      createdAt: 150,
    };
    const postCutEvent: Event = {
      id: "after-cut",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "Visible after cut" },
      createdAt: 200,
    };
    const ctx = setup({
      agentOverrides: { memoryContextMode: "FULL_CHANNEL_EVENTS" },
      pendingEventBatches: [[compactMarker], [postCutEvent], []],
    });
    vi.mocked(generate).mockImplementationOnce(async (_model, messages) => {
      const serialized = JSON.stringify(messages);
      expect(serialized).toContain("Preserved whole-channel memory.");
      expect(serialized).toContain("Visible after cut");
      expect(serialized).not.toContain("invisible old history");
      return {
        toolCalls: [] as never[],
        toolResults: [] as never[],
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}',
      };
    });
    await ctx.run();
    expect(
      ctx.apiFetch.mock.calls.some(([path]) =>
        String(path).includes("after=100"),
      ),
    ).toBe(true);
  });

  it("posts a completion fallback when the model never returns the contract", async () => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValue({
      text: "not json",
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
    });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(3);
    const messages = ctx.emitted.filter((event) => event.type === "message.created");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.payload?.text).toContain("without confirming");
    expect(
      ctx.emitted.find(
        (event) =>
          event.type === "agent.turn.phase" &&
          event.payload?.phase === "turn.completion_error",
      )?.payload?.detail,
    ).toContain("may be incomplete");
  });

  it("discards contradictory staged messages on validation retry", async () => {
    const ctx = setup();
    vi.mocked(generate)
      .mockImplementationOnce(async (_model, _messages, options) => {
        expect(await emit(options?.tools, "yes", { stageUntilTurnSettled: true })).toMatchObject({
          delivery: { status: "staged_until_turn_settled" },
        });
        expect(ctx.emitted.filter((event) => event.type === "message.created")).toHaveLength(0);
        return {
          toolCalls: [] as never[],
          toolResults: [] as never[],
          text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":"bad"}',
        };
      })
      .mockImplementationOnce(async (_model, messages, options) => {
        expect(JSON.stringify(messages)).toContain("completion event failed validation");
        await emit(options?.tools, "no", { stageUntilTurnSettled: true });
        return {
          toolCalls: [] as never[],
          toolResults: [] as never[],
          text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}',
        };
      });
    await ctx.run();
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["no"]);
  });

  it("flushes staged message without posting generic format error chat", async () => {
    const ctx = setup();
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      await emit(options?.tools, "answer", { stageUntilTurnSettled: true });
      return { toolCalls: [] as never[], toolResults: [] as never[], text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}' };
    });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["answer"]);
    expect(
      ctx.emitted.find(
        (event) =>
          event.type === "agent.turn.phase" &&
          event.payload?.phase === "response.format_error",
      ),
    ).toBeUndefined();
  });

  it("keeps immediate mid-turn chat when stageUntilTurnSettled is not set", async () => {
    const ctx = setup();
    vi.mocked(generate).mockImplementationOnce(async (_model, _messages, options) => {
      const emitted = await emit(options?.tools, "streaming update");
      expect(emitted).toMatchObject({
        delivery: { status: "not_waited" },
      });
      return {
        toolCalls: [] as never[],
        toolResults: [] as never[],
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}',
      };
    });
    await ctx.run();
    const posted = ctx.apiFetch.mock.calls
      .filter(([path, init]) => path === "/api/events" && init?.method === "POST")
      .map(([, init]) => JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    expect(
      posted.some((event) => {
        const payload = event.payload as Record<string, unknown> | undefined;
        return event.type === "message.created" && payload?.text === "streaming update";
      }),
    ).toBe(true);
  });

  it("posts a final answer, then continues the same turn for late human events", async () => {
    const lateEvent: Event = {
      id: "late-human",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "also answer this" },
      createdAt: 2,
    };
    const ctx = setup({ pendingEventBatches: [[lateEvent], []] });
    vi.mocked(generate)
      .mockResolvedValueOnce({
        toolCalls: [] as never[],
        toolResults: [] as never[],
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"first answer"}}',
      })
      .mockImplementationOnce(async (_model, messages) => {
        const serialized = JSON.stringify(messages);
        expect(serialized).toContain("system.turn.events_posted");
        expect(serialized).toContain("also answer this");
        return {
          toolCalls: [] as never[],
          toolResults: [] as never[],
          text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"second answer"}}',
        };
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["first answer", "second answer"]);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.idempotencyKey),
    ).toEqual([
      "turn:tester:trigger:completion:0",
      "turn:tester:trigger:completion:1",
    ]);
    expect(
      ctx.emitted.find(
        (event) =>
          event.type === "agent.turn.completed" &&
          event.payload?.responseFormatError,
      ),
    ).toBeUndefined();
  });

  it("does not let current-turn sync process events consume a valid final answer", async () => {
    const processEvents: Event[] = [
      {
        id: "proc-start",
        type: "process.started",
        source: "system:process-runner",
        channelId: "chat",
        payload: {
          processId: "proc-1",
          executionMode: "SYNC",
          ownerAgentName: "tester",
          targetAgentName: "tester",
        },
        createdAt: 2,
      },
      {
        id: "proc-output",
        type: "process.output",
        source: "system:process-runner",
        channelId: "chat",
        payload: {
          processId: "proc-1",
          text: "tool output",
          ownerAgentName: "tester",
          targetAgentName: "tester",
        },
        createdAt: 3,
      },
      {
        id: "proc-exit",
        type: "process.exited",
        source: "system:process-runner",
        channelId: "chat",
        payload: {
          processId: "proc-1",
          exitCode: 0,
          ownerAgentName: "tester",
          targetAgentName: "tester",
        },
        createdAt: 4,
      },
    ];
    const ctx = setup({ pendingEventBatches: [processEvents] });
    vi.mocked(generate).mockResolvedValueOnce({
      toolCalls: [] as never[],
      toolResults: [] as never[],
      text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"answer survives"}}',
    });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["answer survives"]);
    expect(
      ctx.emitted.find(
        (event) =>
          event.type === "agent.turn.phase" &&
          event.payload?.phase === "response.format_error",
      ),
    ).toBeUndefined();
  });

  it("keeps async process events available as late turn context", async () => {
    const asyncOutput: Event = {
      id: "async-output",
      type: "process.output",
      source: "system:process-runner",
      channelId: "chat",
      payload: {
        processId: "proc-async",
        text: "server ready",
        ownerAgentName: "tester",
        targetAgentName: "tester",
      },
      createdAt: 2,
    };
    const ctx = setup({ pendingEventBatches: [[asyncOutput], []] });
    vi.mocked(generate)
      .mockResolvedValueOnce({
        toolCalls: [] as never[],
        toolResults: [] as never[],
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"started"}}',
      })
      .mockImplementationOnce(async (_model, messages) => {
        expect(JSON.stringify(messages)).toContain("server ready");
        return {
          toolCalls: [] as never[],
          toolResults: [] as never[],
          text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{"reason":"observed async output"}}',
        };
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["started"]);
    expect(ctx.emitted.some((event) => event.type === "noop")).toBe(true);
  });
});

describe("CLASSIC image attachments", () => {
  const imageMessage: Event = {
    ...trigger,
    createdAt: 1_000,
    payload: { text: "what is in this picture?", attachments: [{ fileId: "img-1", mime: "image/png" }] },
  };
  const imageTurn = (agentOverrides: Partial<Agent> = {}) =>
    setup({
      agentOverrides: { memoryContextMode: "FULL_CHANNEL_EVENTS", ...agentOverrides },
      events: [imageMessage],
      pendingEventBatches: [[], [imageMessage], [], [], []],
      fetch: (path) =>
        path === "/api/files/img-1"
          ? new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } })
          : undefined,
    });
  const hasImage = (messages: unknown) => JSON.stringify(messages).includes('"type":"image"');

  it("retries without images when the provider rejects image input, and says why", async () => {
    const ctx = imageTurn();
    vi.mocked(generate)
      .mockImplementationOnce(async (_model, messages) => {
        expect(hasImage(messages)).toBe(true);
        throw new Error("AI_APICallError: Invalid image or video input");
      })
      .mockImplementationOnce(async (_model, messages) => {
        expect(hasImage(messages)).toBe(false);
        expect(JSON.stringify(messages)).toContain("cannot read images");
        return { text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}', toolCalls: [], toolResults: [] } as any;
      });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(ctx.emitted.some((event) => event.type === "agent.turn.failed")).toBe(false);
  });

  it("remembers the rejection, so later turns on that model leave images out up front", async () => {
    const ctx = imageTurn();
    vi.mocked(generate)
      .mockRejectedValueOnce(new Error("AI_APICallError: Invalid image or video input"))
      .mockResolvedValue({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}', toolCalls: [], toolResults: [] } as any);
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);

    vi.mocked(generate).mockClear();
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(hasImage(vi.mocked(generate).mock.calls[0]?.[1])).toBe(false);
    expect(JSON.stringify(vi.mocked(generate).mock.calls[0]?.[1])).toContain("cannot read images");
  });

  it("tries images again once the remembered rejection is old", async () => {
    const ctx = imageTurn();
    const now = vi.spyOn(Date, "now");
    try {
      now.mockReturnValue(1_000_000);
      vi.mocked(generate)
        .mockRejectedValueOnce(new Error("AI_APICallError: Invalid image or video input"))
        .mockResolvedValue({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}', toolCalls: [], toolResults: [] } as any);
      await ctx.run();

      vi.mocked(generate).mockClear();
      now.mockReturnValue(1_000_000 + 7 * 60 * 60 * 1_000);
      await ctx.run();
      expect(hasImage(vi.mocked(generate).mock.calls[0]?.[1])).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it("leaves images out up front for a model declared without image input", async () => {
    const ctx = imageTurn({ modelCapabilities: { imageInput: false } });
    vi.mocked(generate).mockImplementationOnce(async (_model, messages) => {
      expect(hasImage(messages)).toBe(false);
      return { text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}', toolCalls: [], toolResults: [] } as any;
    });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("still fails on unrelated provider errors", async () => {
    const ctx = imageTurn();
    vi.mocked(generate).mockRejectedValueOnce(new Error("AI_APICallError: rate limited"));
    await expect(ctx.run()).rejects.toThrow("rate limited");
    expect(generate).toHaveBeenCalledTimes(1);
  });
});

describe("CLASSIC turn completion contract", () => {
  it("passes the agent's OpenAI-compatible reasoning effort to generation", async () => {
    const ctx = setup({
      agentOverrides: { openaiCompatibleReasoningEffort: "low" },
    });
    vi.mocked(generate).mockImplementationOnce(async (_model, _messages, options) => {
      expect(options?.openaiCompatibleReasoningEffort).toBe("low");
      return {
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}',
        toolCalls: [],
        toolResults: [],
      };
    });

    await ctx.run();
  });

  it("accepts terminal JSON without exposing a completion tool", async () => {
    const ctx = setup();
    vi.mocked(generate).mockImplementationOnce(async (_model, _messages, options) => {
      expect(options?.tools?.turn_finish).toBeUndefined();
      return {
        text: JSON.stringify({
          turnStatus: "WORK_FULLY_COMPLETE",
          type: "message.created",
          payload: { text: "The report is complete." },
        }),
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      };
    });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(1);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["The report is complete."]);
    expect(
      ctx.emitted.find((event) => event.type === "agent.turn.completed")?.payload,
    ).toMatchObject({ turnStatus: "WORK_FULLY_COMPLETE" });
  });

  it("corrects an invalid terminal JSON response before closing", async () => {
    const ctx = setup();
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE"}',
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockImplementationOnce(async (_model, messages) => {
        expect(JSON.stringify(messages)).toContain("omitted its user-facing message or event");
        return {
          text: JSON.stringify({
            turnStatus: "WORK_FULLY_COMPLETE",
            type: "message.created",
            payload: { text: "Finished after correction." },
          }),
          toolCalls: [],
          toolResults: [],
          finishReason: "stop",
        };
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted.find((event) => event.type === "message.created")?.payload?.text,
    ).toBe("Finished after correction.");
  });

  it("records why an attempt was corrected", async () => {
    const ctx = setup();
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE"}',
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","message":"Done."}',
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      });

    await ctx.run();

    const corrections = ctx.emitted.filter(
      (event) => event.type === "agent.turn.phase" && event.payload?.phase === "turn.correction",
    );
    expect(corrections.map((event) => event.payload)).toEqual([
      expect.objectContaining({
        reason: "missing-reply",
        attempt: 1,
        correctionAttempt: 1,
        finishReason: "stop",
        usedTools: false,
        responsePreview: '{"turnStatus":"WORK_FULLY_COMPLETE"}',
      }),
    ]);
  });

  it("asks only for the status when a finished answer comes without one, and posts that answer", async () => {
    const ctx = setup();
    const answer = "Node is 22.12 and git is 2.47. The workspace is mostly node_modules.";
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: answer,
        toolCalls: [{ toolName: "shell_run" }],
        toolResults: [{ toolName: "shell_run" }],
        finishReason: "stop",
      } as Awaited<ReturnType<typeof generate>>)
      .mockImplementationOnce(async (_model, messages) => {
        expect(JSON.stringify(messages)).toContain("do not write it again");
        return {
          text: '{"turnStatus":"WORK_FULLY_COMPLETE"}',
          toolCalls: [],
          toolResults: [],
          finishReason: "stop",
        };
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual([answer]);
    expect(
      ctx.emitted.find((event) => event.payload?.phase === "turn.correction")?.payload,
    ).toMatchObject({ reason: "reply-without-status", usedTools: true, responsePreview: answer });
  });

  it("does not post a held answer once the model went back to work", async () => {
    const ctx = setup();
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: "Let me check the logs first.",
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE"}',
        toolCalls: [{ toolName: "shell_run" }],
        toolResults: [{ toolName: "shell_run" }],
        finishReason: "stop",
      } as Awaited<ReturnType<typeof generate>>)
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","message":"The logs are clean."}',
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      });

    await ctx.run();

    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["The logs are clean."]);
  });

  it("posts a plain-text answer once the model adds only its status line", async () => {
    const ctx = setup({
      agentOverrides: { modelCapabilities: { replyContract: "plain-text" } },
    });
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: "The report is ready.",
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockResolvedValueOnce({
        text: "ORGOPS_TURN_STATUS: WORK_FULLY_COMPLETE",
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["The report is ready."]);
  });

  it("does not hold an answer the model was cut off in", async () => {
    const ctx = setup();
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: "The first half of an ans",
        toolCalls: [],
        toolResults: [],
        finishReason: "length",
      })
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE"}',
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockResolvedValueOnce({
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","message":"Full answer."}',
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      });

    await ctx.run();

    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["Full answer."]);
    expect(
      ctx.emitted
        .filter((event) => event.payload?.phase === "turn.correction")
        .map((event) => event.payload?.reason),
    ).toEqual(["no-completion", "missing-reply"]);
  });

  it("withholds a plain-text CONTINUE message and keeps the same turn running", async () => {
    const ctx = setup({
      agentOverrides: { modelCapabilities: { replyContract: "plain-text" } },
    });
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: "I will continue now.\nORGOPS_TURN_STATUS: CONTINUE",
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockImplementationOnce(async (_model, messages) => {
        expect(JSON.stringify(messages)).toContain("requested CONTINUE");
        expect(JSON.stringify(messages)).toContain("I will continue now.");
        return {
          text: "The report is complete.\nORGOPS_TURN_STATUS: WORK_FULLY_COMPLETE",
          toolCalls: [],
          toolResults: [],
          finishReason: "stop",
        };
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual(["The report is complete."]);
  });

  it("does not publish an unmarked promise to continue as a completed reply", async () => {
    const ctx = setup({
      agentOverrides: { modelCapabilities: { replyContract: "plain-text" } },
    });
    vi.mocked(generate).mockResolvedValue({
      text: "I will continue with the remaining work next.",
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
    });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(3);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual([
      "I stopped without confirming whether the requested work was completed. The work may be incomplete; please ask me to continue.",
    ]);
  });

  it("schedules a bounded self-trigger for RETRY_LATER", async () => {
    const before = Date.now();
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce({
      text: JSON.stringify({
        turnStatus: "RETRY_LATER",
        message: "Sheets is rate-limited; I will retry shortly.",
        retryAfterSeconds: 30,
      }),
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
    });

    await ctx.run();

    const scheduled = ctx.emitted.find(
      (event) => event.type === "agent.scheduled.trigger",
    ) as
      | {
          deliverAt?: number;
          payload?: Record<string, unknown>;
        }
      | undefined;
    expect(scheduled?.deliverAt).toBeGreaterThanOrEqual(before + 30_000);
    expect(scheduled?.payload).toMatchObject({
      targetAgentName: "tester",
      turnCompletionAttempt: 1,
    });
    expect(
      ctx.emitted.find((event) => event.type === "agent.turn.completed")?.payload,
    ).toMatchObject({
      scheduledContinuation: true,
      retryAfterSeconds: 30,
    });
  });

  it("reconciles late events before scheduling RETRY_LATER", async () => {
    const lateEvent: Event = {
      id: "late-human",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "Use the cached export instead." },
      createdAt: 2,
    };
    const ctx = setup({ pendingEventBatches: [[lateEvent], []] });
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: JSON.stringify({
          turnStatus: "RETRY_LATER",
          message: "Sheets is rate-limited; I will retry shortly.",
          retryAfterSeconds: 30,
        }),
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      })
      .mockImplementationOnce(async (_model, messages) => {
        expect(JSON.stringify(messages)).toContain("Use the cached export instead.");
        return {
          text: JSON.stringify({
            turnStatus: "WORK_FULLY_COMPLETE",
            type: "message.created",
            payload: { text: "Used the cached export." },
          }),
          toolCalls: [],
          toolResults: [],
          finishReason: "stop",
        };
      });

    await ctx.run();

    expect(generate).toHaveBeenCalledTimes(2);
    expect(
      ctx.emitted.filter((event) => event.type === "agent.scheduled.trigger"),
    ).toHaveLength(0);
    expect(
      ctx.emitted
        .filter((event) => event.type === "message.created")
        .map((event) => event.payload?.text),
    ).toEqual([
      "Sheets is rate-limited; I will retry shortly.",
      "Used the cached export.",
    ]);
  });

  it("keeps trusted retry bounds when a newer human event shares the batch", async () => {
    const scheduled: Event = {
      id: "scheduled-retry",
      type: "agent.scheduled.trigger",
      source: "system:scheduler",
      channelId: "chat",
      payload: {
        text: "resume",
        targetAgentName: "tester",
        turnCompletionAttempt: 2,
        originalTriggerEventId: "root-trigger",
      },
      createdAt: 1,
    };
    const newerHuman: Event = {
      id: "newer-human",
      type: "message.created",
      source: "human:test",
      channelId: "chat",
      payload: { text: "Also check this.", turnCompletionAttempt: 3 },
      createdAt: 2,
    };
    const ctx = setup({ events: [scheduled, newerHuman] });
    vi.mocked(generate).mockResolvedValueOnce({
      text: '{"turnStatus":"RETRY_LATER","retryAfterSeconds":30}',
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
    });

    await ctx.run();

    const retry = ctx.emitted.find(
      (event) => event.type === "agent.scheduled.trigger",
    );
    expect(retry?.payload).toMatchObject({
      turnCompletionAttempt: 3,
      originalTriggerEventId: "root-trigger",
    });
  });

  it("does not schedule beyond the continuation limit", async () => {
    const ctx = setup({
      source: "system:scheduler",
      trigger: {
        type: "agent.scheduled.trigger",
        payload: {
          text: "resume",
          targetAgentName: "tester",
          turnCompletionAttempt: 3,
        },
      },
    });
    vi.mocked(generate).mockResolvedValueOnce({
      text: '{"turnStatus":"RETRY_LATER","retryAfterSeconds":30}',
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
    });

    await ctx.run();

    expect(
      ctx.emitted.filter((event) => event.type === "agent.scheduled.trigger"),
    ).toHaveLength(0);
    expect(
      ctx.emitted.find((event) => event.type === "message.created")?.payload?.text,
    ).toContain("remains incomplete");
  });
});


describe("human tool-only final summaries", () => {
  const exhausted = {
    text: "", finishReason: "tool-calls",
    toolCalls: [{toolName: "shell_run"}],
    responseMessages: [{role: "assistant" as const, content: "Retrieved interview notes, but analysis is unfinished."}],
  };
  it("makes one tool-free summary call with the completed tool history", async () => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce(exhausted).mockResolvedValueOnce({text: "I retrieved the notes; analysis remains incomplete."});
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);
    const [, messages, options] = vi.mocked(generate).mock.calls[1];
    expect(messages).toContainEqual(exhausted.responseMessages[0]);
    expect(options?.tools).toBeUndefined();
    expect(options?.maxSteps).toBe(1);
    expect(options?.abortSignal).toBeDefined();
    const replies = ctx.emitted.filter(event => event.type === "message.created");
    expect(replies).toHaveLength(1);
    expect(replies[0].payload?.text).toContain("analysis remains incomplete");
  });
  it.each(["empty", "error", "structured"])("posts a notice when the summary is %s", async failure => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce(exhausted);
    if (failure === "error") vi.mocked(generate).mockRejectedValueOnce(new Error("provider failed"));
    else vi.mocked(generate).mockResolvedValueOnce({text: failure === "empty" ? "" : '{"type":"noop"}'});
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);
    const replies = ctx.emitted.filter(event => event.type === "message.created");
    expect(replies).toHaveLength(1);
    expect(replies[0].payload?.text).toContain("may be incomplete");
  });
  it.each([
    '<tool_call>shell_run<tool_call>shell_run(cmd="ls /workspace")</arg_value></tool_call>',
    'Checking now. <tool_call>shell_run</tool_call>',
    '<TOOL_CALL name="shell_run">ls</TOOL_CALL>',
    '<function_calls><invoke name="shell_run"><parameter name="cmd">ls</parameter></invoke></function_calls>',
    '<|tool_call|>shell_run',
  ])("does not publish serialized tool markup: %s", async text => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce(exhausted).mockResolvedValueOnce({text});
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);
    expect(vi.mocked(generate).mock.calls[1][2]?.tools).toBeUndefined();
    const replies = ctx.emitted.filter(event => event.type === "message.created");
    expect(replies).toHaveLength(1);
    expect(replies[0].payload?.text).toContain("may be incomplete");
    expect(replies[0].payload?.text).not.toContain("shell_run");
  });

  it("bounds a hanging summary and posts one notice", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      vi.mocked(generate).mockResolvedValueOnce(exhausted).mockImplementationOnce(() => new Promise(() => {}));
      const run = ctx.run();
      await vi.advanceTimersByTimeAsync(10_001);
      await run;
      expect(generate).toHaveBeenCalledTimes(2);
      const replies = ctx.emitted.filter(event => event.type === "message.created");
      expect(replies).toHaveLength(1);
      expect(replies[0].payload?.text).toContain("may be incomplete");
    } finally { vi.useRealTimers(); }
  });

  it("preserves explicit no-reply calls", async () => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce({...exhausted,toolCalls:[{toolName:"noop"}]});
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ctx.emitted.filter(event=>event.type === "message.created")).toHaveLength(0);
  });

  it.each(["message.created", "agent.scheduled.trigger"])("records why a non-human tool-only %s turn has no reply", async (type) => {
    const ctx = setup({ source: "system:timer", trigger: { type } });
    vi.mocked(generate).mockResolvedValueOnce(exhausted);
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(ctx.emitted.filter(event => event.type === "message.created")).toHaveLength(0);
    expect(ctx.emitted.filter(event => event.type === "telemetry.response.skipped")).toEqual([
      expect.objectContaining({
        status: "DELIVERED",
        payload: { triggerEventId: "trigger", eventType: type, reason: "tools_without_final_response" },
      }),
    ]);
    expect(ctx.emitted.at(-1)).toMatchObject({
      type: "agent.turn.completed",
      payload: { noReply: true, noReplyReason: "tools_without_final_response" },
    });
  });

  it("distinguishes an explicit noop from a tool-only turn", async () => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce({ text: "", toolCalls: [{ toolName: "noop" }] });
    await ctx.run();
    expect(ctx.emitted.filter(event => event.type === "telemetry.response.skipped")).toEqual([
      expect.objectContaining({ payload: { triggerEventId: "trigger", eventType: "message.created", reason: "explicit_noop_tool" } }),
    ]);
  });

  it("does not report a skipped response after posting a final answer", async () => {
    const ctx = setup();
    vi.mocked(generate).mockResolvedValueOnce({ text: '{"turnStatus":"WORK_FULLY_COMPLETE","message":"Done"}' });
    await ctx.run();
    expect(ctx.emitted.filter(event => event.type === "message.created")).toHaveLength(1);
    expect(ctx.emitted.filter(event => event.type === "telemetry.response.skipped")).toHaveLength(0);
  });
});

describe("CLASSIC tool loop that runs out of steps", () => {
  it("writes the reply from the tool results with room for a thinking model", async () => {
    const ctx = setup();
    vi.mocked(generate)
      .mockResolvedValueOnce({
        text: "",
        toolCalls: [{ toolName: "shell_run" }],
        toolResults: [{ toolName: "shell_run" }],
        finishReason: "tool-calls",
        responseMessages: [{ role: "assistant", content: "core members: Ana, Bo" }],
      } as any)
      .mockImplementationOnce(async (_model, messages, options) => {
        expect(JSON.stringify(messages)).toContain("core members: Ana, Bo");
        // System messages are hoisted above the transcript, where models ignore them and keep
        // calling tools; the closing instruction must be the last conversation message.
        expect(messages.at(-1)).toMatchObject({ role: "user" });
        expect(String(messages.at(-1)?.content)).toContain("The tool phase has ended");
        expect(options?.tools).toBeUndefined();
        expect(options?.maxTokens).toBe(4_000);
        expect(options?.abortSignal).toBeInstanceOf(AbortSignal);
        return { text: "| Core member |\n| Ana |\n| Bo |", toolCalls: [], toolResults: [], finishReason: "stop" } as any;
      });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(2);
    const replies = ctx.emitted.filter((event) => event.type === "message.created");
    expect(replies.map((event) => event.payload?.text)).toEqual(["| Core member |\n| Ana |\n| Bo |"]);
  });
});

// Streams `text` as the model's single step, then lets async draft parsing settle.
async function streamReply(
  options: { onStream?: (part: any) => void } | undefined,
  text: string,
  input: { finish?: boolean } = {},
) {
  options?.onStream?.({ type: "step-start", step: 0 });
  for (const chunk of text.match(/.{1,12}/gs) ?? []) {
    options?.onStream?.({ type: "text-delta", step: 0, delta: chunk });
  }
  if (input.finish !== false) options?.onStream?.({ type: "step-finish", step: 0, finishReason: "stop" });
  await new Promise((resolve) => setTimeout(resolve, 5));
}

const finalReply = (text: string) =>
  `{"turnStatus":"WORK_FULLY_COMPLETE","type":"message.created","payload":{"text":"${text}"}}`;

// Live reply drafts are an opt-in agent setting.
const streamingAgent: Partial<Agent> = { streamReplies: true };

describe("CLASSIC live reply drafts", () => {
  it("streams the reply text and gives the final message the draft id", async () => {
    const ctx = setup({ replyDrafts: true, agentOverrides: streamingAgent });
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      await streamReply(options, finalReply("The answer is 42."));
      return { text: finalReply("The answer is 42."), toolCalls: [], toolResults: [], finishReason: "stop" };
    });
    await ctx.run();
    expect(ctx.drafts.length).toBeGreaterThan(0);
    expect(ctx.drafts.every((draft) => draft.state === "streaming")).toBe(true);
    expect(ctx.drafts.at(-1)).toMatchObject({
      type: "reply.draft",
      agentName: "tester",
      channelId: "chat",
      triggerEventId: "trigger",
      attempt: 1,
      text: "The answer is 42.",
    });
    const reply = ctx.emitted.find((event) => event.type === "message.created");
    expect(reply?.id).toBe(ctx.drafts.at(-1)?.draftId);
    expect(reply?.payload).toEqual({ text: "The answer is 42." });
  });

  it("does not stream events_emit tool arguments as drafts", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const ctx = setup({
      replyDrafts: true,
      agentOverrides: streamingAgent,
      fetch: (path, init) => {
        if (path !== "/api/events" || init?.method !== "POST") return undefined;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push(body);
        return Response.json({ id: "evt-posted", status: "DELIVERED", ...body });
      },
    });
    const args = { type: "message.created", payload: { text: "Posted from the tool." } };
    vi.mocked(generate).mockImplementationOnce(async (_model, _messages, options) => {
      const onStream = options?.onStream;
      onStream?.({ type: "step-start", step: 0 });
      onStream?.({ type: "tool-input-start", step: 0, id: "call-1", toolName: "events_emit" });
      onStream?.({ type: "tool-input-delta", step: 0, id: "call-1", delta: JSON.stringify(args) });
      onStream?.({ type: "tool-call", step: 0, id: "call-1", toolName: "events_emit" });
      await options?.tools?.events_emit?.execute?.(args);
      onStream?.({ type: "step-finish", step: 0, finishReason: "tool-calls" });
      return {
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}',
        toolCalls: [{ toolName: "events_emit" }],
        toolResults: [{ toolName: "events_emit" }],
        finishReason: "stop",
      } as Awaited<ReturnType<typeof generate>>;
    });
    await ctx.run();
    expect(ctx.drafts).toEqual([]);
    const message = posted.find((body) => body.type === "message.created");
    expect(message?.payload).toEqual({ text: "Posted from the tool." });
    expect(message).not.toHaveProperty("id");
  });

  it("aborts a timed-out model call and ignores what it streams after the turn ended", async () => {
    const ctx = setup({ replyDrafts: true, agentOverrides: { ...streamingAgent, llmCallTimeoutMs: 30 } });
    const calls: Array<{ onStream?: (part: any) => void; abortSignal?: AbortSignal }> = [];
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      calls.push({ onStream: options?.onStream, abortSignal: options?.abortSignal });
      await streamReply(options, finalReply("Partial"), { finish: false });
      return new Promise<never>(() => {});
    });
    await ctx.run().catch(() => undefined);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.abortSignal?.aborted)).toBe(true);
    const before = ctx.drafts.length;
    const late = calls.at(-1)?.onStream;
    late?.({ type: "step-start", step: 1 });
    late?.({ type: "text-delta", step: 1, delta: finalReply("Ghost reply") });
    late?.({ type: "step-finish", step: 1, finishReason: "stop" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(ctx.drafts.slice(before)).toEqual([]);
  });

  it("does not stream when no draft transport is configured", async () => {
    const ctx = setup();
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      expect(options?.onStream).toBeUndefined();
      return { text: finalReply("plain"), toolCalls: [], toolResults: [], finishReason: "stop" };
    });
    await ctx.run();
    expect(ctx.emitted.find((event) => event.type === "message.created")?.id).toBeUndefined();
  });

  it.each([
    ["unset", {}],
    ["off", { streamReplies: false }],
  ] as const)("calls the model without streaming when the agent's streamReplies is %s", async (_label, overrides) => {
    const ctx = setup({ replyDrafts: true, agentOverrides: overrides });
    vi.mocked(generate).mockResolvedValue({
      text: finalReply("plain"),
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
    });
    await ctx.run();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(vi.mocked(generate).mock.calls[0]?.[2]).not.toHaveProperty("onStream");
    expect(ctx.drafts).toEqual([]);
    const reply = ctx.emitted.find((event) => event.type === "message.created");
    expect(reply?.payload).toEqual({ text: "plain" });
    expect(reply?.id).toBeUndefined();
  });

  it("sends no drafts for an events_emit reply when the agent does not stream replies", async () => {
    const posted: Array<Record<string, unknown>> = [];
    const ctx = setup({
      replyDrafts: true,
      fetch: (path, init) => {
        if (path !== "/api/events" || init?.method !== "POST") return undefined;
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posted.push(body);
        return Response.json({ id: "evt-posted", status: "DELIVERED", ...body });
      },
    });
    const args = { type: "message.created", payload: { text: "Posted from the tool." } };
    vi.mocked(generate).mockImplementationOnce(async (_model, _messages, options) => {
      await options?.tools?.events_emit?.execute?.(args);
      return {
        text: '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}',
        toolCalls: [{ toolName: "events_emit" }],
        toolResults: [{ toolName: "events_emit" }],
        finishReason: "stop",
      } as Awaited<ReturnType<typeof generate>>;
    });
    await ctx.run();
    expect(vi.mocked(generate).mock.calls[0]?.[2]).not.toHaveProperty("onStream");
    expect(ctx.drafts).toEqual([]);
    const message = posted.find((body) => body.type === "message.created");
    expect(message?.payload).toEqual({ text: "Posted from the tool." });
    expect(message).not.toHaveProperty("id");
  });

  it("never shows the text of a CONTINUE whose status comes last, and posts the next attempt as a draft", async () => {
    const ctx = setup({ replyDrafts: true, agentOverrides: streamingAgent });
    const continueText =
      '{"type":"message.created","payload":{"text":"Still working on it"},"turnStatus":"CONTINUE"}';
    vi.mocked(generate)
      .mockImplementationOnce(async (_model, _messages, options) => {
        // The status comes last, so the text waits until CONTINUE is known and is never shown.
        const statusAt = continueText.indexOf(',"turnStatus"');
        await streamReply(options, continueText.slice(0, statusAt), { finish: false });
        options?.onStream?.({ type: "text-delta", step: 0, delta: continueText.slice(statusAt) });
        options?.onStream?.({ type: "step-finish", step: 0, finishReason: "stop" });
        return { text: continueText, toolCalls: [], toolResults: [], finishReason: "stop" };
      })
      .mockImplementationOnce(async (_model, _messages, options) => {
        await streamReply(options, finalReply("Done."));
        return { text: finalReply("Done."), toolCalls: [], toolResults: [], finishReason: "stop" };
      });
    await ctx.run();
    expect(ctx.drafts.some((draft) => draft.text.includes("Still working"))).toBe(false);
    const replies = ctx.emitted.filter((event) => event.type === "message.created");
    expect(replies).toHaveLength(1);
    expect(replies[0]?.id).toBe(ctx.drafts.at(-1)?.draftId);
    expect(ctx.drafts.at(-1)).toMatchObject({ attempt: 2, text: "Done.", state: "streaming" });
  });

  it("withdraws the draft when the attempt is retried after an error", async () => {
    const ctx = setup({ replyDrafts: true, agentOverrides: streamingAgent });
    vi.mocked(generate)
      .mockImplementationOnce(async (_model, _messages, options) => {
        await streamReply(options, finalReply("Half an ans"), { finish: false });
        throw new Error("AI_InvalidToolArgumentsError: Invalid arguments for tool events_search");
      })
      .mockImplementationOnce(async () => ({
        text: finalReply("Fixed."),
        toolCalls: [],
        toolResults: [],
        finishReason: "stop",
      }));
    await ctx.run();
    expect(ctx.drafts.map((draft) => draft.state)).toEqual(["streaming", "discarded"]);
    // The retried attempt streamed nothing, so the reply keeps a server-assigned id.
    expect(ctx.emitted.find((event) => event.type === "message.created")?.id).toBeUndefined();
  });

  it("withdraws the draft when the turn is stopped", async () => {
    const ctx = setup({ replyDrafts: true, agentOverrides: streamingAgent });
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      await streamReply(options, finalReply("Partial ans"), { finish: false });
      ctx.turnCancellations.request(stopEvent());
      throw options?.abortSignal?.reason;
    });
    await ctx.run();
    expect(ctx.drafts.at(-1)).toMatchObject({ state: "discarded" });
    expect(ctx.emitted.some((event) => event.type === "message.created")).toBe(false);
  });

  it("withdraws the draft when the model ends the turn with noop", async () => {
    const ctx = setup({ replyDrafts: true, agentOverrides: streamingAgent });
    const noop = '{"turnStatus":"WORK_FULLY_COMPLETE","type":"noop","payload":{}}';
    vi.mocked(generate).mockImplementation(async (_model, _messages, options) => {
      await streamReply(options, noop);
      return { text: noop, toolCalls: [], toolResults: [], finishReason: "stop" };
    });
    await ctx.run();
    // A noop completion is never shown as a draft.
    expect(ctx.drafts).toEqual([]);
  });
});

describe("CLASSIC latency and billing", () => {
  it("records time to first token on usage metadata", async () => {
    const usageBodies: Array<Record<string, unknown>> = [];
    const ctx = setup({
      fetch: (path, init) => {
        if (path !== "/api/billing/usage") return undefined;
        usageBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      },
    });
    const timing = { requestStartedAt: 1, firstChunkMs: 300, firstTextMs: 450, totalMs: 900, steps: [] };
    vi.mocked(generate).mockResolvedValue({
      text: finalReply("hi"),
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 2 },
      timing,
    });
    await ctx.run();
    expect(usageBodies[0]?.metadata).toEqual({ attempt: 1, finishReason: "stop", timing });
  });

  it("bills the whole tool loop and gauges context from its final step", async () => {
    const usageBodies: Array<Record<string, unknown>> = [];
    const ctx = setup({
      agentOverrides: { emitAuditEvents: true },
      fetch: (path, init) => {
        if (path !== "/api/billing/usage") return undefined;
        usageBodies.push(JSON.parse(String(init?.body)));
        return Response.json({ ok: true });
      },
    });
    vi.mocked(generate).mockResolvedValue({
      text: finalReply("hi"),
      toolCalls: [],
      toolResults: [],
      finishReason: "stop",
      usage: { inputTokens: 300, outputTokens: 40, totalTokens: 340 },
      lastStepUsage: { inputTokens: 180, outputTokens: 15, totalTokens: 195 },
    });
    await ctx.run();
    expect(usageBodies[0]).toMatchObject({ inputTokens: 300, outputTokens: 40 });
    expect(
      ctx.emitted.find(
        (event) =>
          event.type === "telemetry.context.window.updated" &&
          event.payload?.usageSource === "provider",
      )?.payload,
    ).toMatchObject({ inputTokens: 180, estimatedUsedTokens: 180 });
  });
});
