import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canCreateSymlinks } from "../../../test-support/symlinks";

import {
  createActiveThreadTracker,
  createOutboundCursorStore,
  createRecentKeyCache,
  formatToolStatus,
  handleSlackEventWithIdentity,
  inboundDedupeKey,
  isMainModule,
  pollOutboundMessages,
  type BridgeChannelInfo,
  type OrgOpsEvent,
} from "./socket-listen";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orgops-slack-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeTempStatePath(name = "state.json"): string {
  return path.join(makeTempDir(), name);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Slack socket-listen outbound cursor & deduplication", () => {
  const bridgeChannels: BridgeChannelInfo[] = [
    {
      id: "ch-slack-dm",
      name: "slack:T123:D456",
      metadata: {
        integrationBridge: {
          provider: "slack",
          connection: "worker1",
          teamId: "T123",
          channelId: "D456",
        },
      },
    },
    {
      id: "ch-regular",
      name: "general",
    },
  ];

  it("delivers an agent message.created event exactly once across repeated polls even while PENDING", async () => {
    const statePath = makeTempStatePath();
    const store = createOutboundCursorStore({ statePath, now: () => 1_000 });
    const activeThreads = createActiveThreadTracker(() => 1_000);
    const events: OrgOpsEvent[] = [
      {
        id: "ev-msg-1",
        type: "message.created",
        source: "agent:worker1",
        channelId: "ch-slack-dm",
        createdAt: 1_500,
        status: "PENDING",
        payload: { text: "Hello once!" },
      },
    ];
    const callSlackApi = vi.fn(async () => ({ ok: true, ts: "1710000000.000100" }));
    const emitEvent = vi.fn(async () => ({}));
    const listEventsAfter = vi.fn(async (type: string, afterMs: number) =>
      type === "message.created"
        ? events.filter((e) => (e.createdAt ?? 0) > afterMs)
        : [],
    );

    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
      activeThreads,
    });
    // Second poll (e.g. 1s later while runner has not acked receipt yet)
    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
      activeThreads,
    });

    expect(callSlackApi).toHaveBeenCalledTimes(1);
    expect(callSlackApi).toHaveBeenCalledWith("xoxb-test", "chat.postMessage", {
      channel: "D456",
      text: "Hello once!",
    });
    expect(store.getCursor("message")).toBe(1_500);
    expect(store.hasDelivered("ev-msg-1")).toBe(true);
  });

  it("delivers an agent message.created event even if its receipt was already acked as DELIVERED", async () => {
    const store = createOutboundCursorStore({ statePath: null, now: () => 2_000 });
    const activeThreads = createActiveThreadTracker(() => 2_000);
    const callSlackApi = vi.fn(async () => ({ ok: true }));

    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter: async (type, afterMs) =>
        type === "message.created" && afterMs < 2_100
          ? [
              {
                id: "ev-acked-fast",
                type: "message.created",
                source: "agent:worker1",
                channelId: "ch-slack-dm",
                createdAt: 2_100,
                status: "DELIVERED",
                payload: { text: "Fast-acked reply", threadTs: "1710000000.000050" },
              },
            ]
          : [],
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
      activeThreads,
    });

    expect(callSlackApi).toHaveBeenCalledTimes(1);
    expect(callSlackApi).toHaveBeenCalledWith("xoxb-test", "chat.postMessage", {
      channel: "D456",
      text: "Fast-acked reply",
      thread_ts: "1710000000.000050",
    });
  });

  it("persists cursor and deliveredIds across restarts so old replies are never replayed", async () => {
    const statePath = makeTempStatePath();
    const store1 = createOutboundCursorStore({ statePath, now: () => 3_000 });
    const activeThreads = createActiveThreadTracker(() => 3_000);
    const callSlackApi = vi.fn(async () => ({ ok: true }));
    const event: OrgOpsEvent = {
      id: "ev-persisted",
      type: "message.created",
      source: "agent:worker1",
      channelId: "ch-slack-dm",
      createdAt: 3_500,
      payload: { text: "Persisted once" },
    };

    await pollOutboundMessages("worker1", "xoxb-test", store1, {
      listEventsAfter: async (type) => (type === "message.created" ? [event] : []),
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
      activeThreads,
    });

    // Simulate process restart reading the same state file
    const store2 = createOutboundCursorStore({ statePath, now: () => 9_999 });
    expect(store2.getCursor("message")).toBe(3_500);
    expect(store2.hasDelivered("ev-persisted")).toBe(true);

    // Even if API returned the same event again, deliveredIds skips it
    await pollOutboundMessages("worker1", "xoxb-test", store2, {
      listEventsAfter: async (type) => (type === "message.created" ? [event] : []),
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
      activeThreads,
    });

    expect(callSlackApi).toHaveBeenCalledTimes(1);
  });

  it("retries transient Slack errors and skips after maxAttempts so the cursor does not stall", async () => {
    const store = createOutboundCursorStore({ statePath: null, now: () => 4_000 });
    const activeThreads = createActiveThreadTracker(() => 4_000);
    const attempts = new Map<string, number>();
    const events: OrgOpsEvent[] = [
      {
        id: "ev-bad",
        type: "message.created",
        source: "agent:worker1",
        channelId: "ch-slack-dm",
        createdAt: 4_100,
        payload: { text: "Fails" },
      },
      {
        id: "ev-good",
        type: "message.created",
        source: "agent:worker1",
        channelId: "ch-slack-dm",
        createdAt: 4_200,
        payload: { text: "Succeeds" },
      },
    ];
    const callSlackApi = vi.fn(
      async (_token: string, _method: string, body: Record<string, unknown>) => {
        if (body.text === "Fails") throw new Error("channel_not_found");
        return { ok: true };
      },
    );
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const runPoll = () =>
        pollOutboundMessages("worker1", "xoxb-test", store, {
          listEventsAfter: async (type, afterMs) =>
            type === "message.created"
              ? events.filter((e) => (e.createdAt ?? 0) > afterMs)
              : [],
          listLifecycleEventsAfter: async () => [],
          listChannels: async () => bridgeChannels,
          callSlackApi,
          emitEvent: async () => ({}),
          activeThreads,
          maxAttempts: 2,
          attemptCounts: attempts,
        });

      await runPoll();
      expect(callSlackApi).toHaveBeenCalledTimes(1);
      expect(store.getCursor("message")).toBe(4_000);

      await runPoll();
      expect(callSlackApi).toHaveBeenCalledTimes(3);
      expect(store.getCursor("message")).toBe(4_200);
      expect(store.hasDelivered("ev-good")).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("executes channel.command.requested once and emits channel.command.succeeded", async () => {
    const store = createOutboundCursorStore({ statePath: null, now: () => 5_000 });
    const activeThreads = createActiveThreadTracker(() => 5_000);
    const commandEvent: OrgOpsEvent = {
      id: "ev-cmd-1",
      type: "channel.command.requested",
      source: "agent:worker1",
      channelId: "ch-slack-dm",
      createdAt: 5_200,
      payload: {
        channel: { provider: "slack", connection: "worker1" },
        command: {
          action: "reactions.add",
          payload: { name: "thumbsup", timestamp: "1710000000.000100" },
        },
      },
    };
    const callSlackApi = vi.fn(async () => ({ ok: true }));
    const emitEvent = vi.fn(async () => ({}));
    const listEventsAfter = async (type: string, afterMs: number) =>
      type === "channel.command.requested" && afterMs < 5_200 ? [commandEvent] : [];

    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
      activeThreads,
    });
    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listLifecycleEventsAfter: async () => [],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
      activeThreads,
    });

    expect(callSlackApi).toHaveBeenCalledTimes(1);
    expect(callSlackApi).toHaveBeenCalledWith("xoxb-test", "reactions.add", {
      channel: "D456",
      name: "thumbsup",
      timestamp: "1710000000.000100",
    });
    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "channel.command.succeeded",
        source: "channel:slack:worker1",
        channelId: "ch-slack-dm",
      }),
    );
  });
});

describe("Slack socket-listen native thinking indicator lifecycle", () => {
  const bridgeChannels: BridgeChannelInfo[] = [
    {
      id: "ch-slack-dm",
      name: "slack:T123:D456",
      metadata: {
        integrationBridge: {
          provider: "slack",
          connection: "worker1",
          teamId: "T123",
          channelId: "D456",
        },
      },
    },
  ];

  it("sets thinking status on inbound, updates on tool.started, replies in thread, and clears cleanly", async () => {
    let clock = 10_000;
    const now = () => clock;
    const dedupeCache = createRecentKeyCache();
    const activeThreads = createActiveThreadTracker(now);
    const store = createOutboundCursorStore({ statePath: null, now });
    const callSlackApi = vi.fn(async () => ({ ok: true }));
    const emitEvent = vi.fn(async () => ({}));
    const identity = { userId: "U_BOT", botId: "B_BOT" };

    // 1. User sends a DM -> immediately sets native Slack thinking status on the message thread
    await handleSlackEventWithIdentity(
      "worker1",
      identity,
      {
        team_id: "T123",
        event: {
          type: "message",
          channel: "D456",
          user: "U_HUMAN",
          text: "Check last month's invoices",
          ts: "1710000000.000400",
        },
      },
      {
        ensureChannelSubscription: async () => "ch-slack-dm",
        emitEvent,
        callSlackApi,
        botToken: "xoxb-test",
        activeThreads,
        dedupeCache,
        now,
      },
    );

    expect(callSlackApi).toHaveBeenCalledWith(
      "xoxb-test",
      "assistant.threads.setStatus",
      expect.objectContaining({
        channel_id: "D456",
        thread_ts: "1710000000.000400",
        status: "is thinking...",
      }),
    );

    // 2. Agent starts a shell tool 3s later -> updates status text
    clock = 13_000;
    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter: async () => [],
      listLifecycleEventsAfter: async () => [
        {
          id: "ev-tool-1",
          type: "tool.started",
          source: "agent:worker1",
          channelId: "ch-slack-dm",
          createdAt: 13_000,
          payload: { tool: "shell_run" },
        },
      ],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
      activeThreads,
      now,
    });

    expect(callSlackApi).toHaveBeenLastCalledWith("xoxb-test", "assistant.threads.setStatus", {
      channel_id: "D456",
      thread_ts: "1710000000.000400",
      status: "is running a command...",
    });

    // 3. Parent event ties the reply to the same thread as the status.
    clock = 15_000;
    await pollOutboundMessages("worker1", "xoxb-test", store, {
      getEvent: async (id) => ({
        id,
        type: "channel.event.created",
        channelId: "ch-slack-dm",
        source: "channel:slack:worker1",
        payload: {
          channel: {
            provider: "slack", connection: "worker1", workspaceId: "T123",
            spaceId: "D456", messageId: "1710000000.000400",
          },
        },
      }),
      listEventsAfter: async (type) =>
        type === "message.created"
          ? [
              {
                id: "ev-reply-1",
                parentEventId: "ev-inbound",
                type: "message.created",
                source: "agent:worker1",
                channelId: "ch-slack-dm",
                createdAt: 15_000,
                payload: { text: "Here are last month's invoices." },
              },
            ]
          : [],
      listLifecycleEventsAfter: async () => [
        {
          id: "ev-done-1",
          type: "agent.turn.completed",
          source: "agent:worker1",
          channelId: "ch-slack-dm",
          createdAt: 15_010,
          payload: {},
        },
      ],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
      activeThreads,
      now,
    });

    expect(callSlackApi).toHaveBeenCalledWith("xoxb-test", "chat.postMessage", {
      channel: "D456",
      text: "Here are last month's invoices.",
      thread_ts: "1710000000.000400",
    });
    expect(activeThreads.size()).toBe(0);
    // Reply already cleared status automatically, so no redundant empty setStatus call needed
    expect(callSlackApi).toHaveBeenCalledTimes(3);
  });

  it("explicitly clears thinking status on agent.turn.completed when no reply message was posted", async () => {
    const now = () => 20_000;
    const activeThreads = createActiveThreadTracker(now);
    const store = createOutboundCursorStore({ statePath: null, now });
    const callSlackApi = vi.fn(async () => ({ ok: true }));

    activeThreads.set("ch-slack-dm", {
      slackChannelId: "D456",
      threadTs: "1710000000.000500",
      lastStatus: "is thinking...",
      startedAt: 19_000,
      lastStatusSentAt: 19_000,
      statusActive: true,
    });

    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter: async () => [],
      listLifecycleEventsAfter: async () => [
        {
          id: "ev-noop-done",
          type: "agent.turn.completed",
          source: "agent:worker1",
          channelId: "ch-slack-dm",
          createdAt: 20_000,
          payload: { noReply: true },
        },
      ],
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
      activeThreads,
      now,
    });

    expect(callSlackApi).toHaveBeenCalledWith("xoxb-test", "assistant.threads.setStatus", {
      channel_id: "D456",
      thread_ts: "1710000000.000500",
      status: "",
    });
    expect(activeThreads.size()).toBe(0);
  });

  it("formats tool names into friendly status labels", () => {
    expect(formatToolStatus("shell_run")).toBe("is running a command...");
    expect(formatToolStatus("fs_read")).toBe("is reading files...");
    expect(formatToolStatus("events_search")).toBe("is checking event history...");
    expect(formatToolStatus("memory_search")).toBe("is checking memory...");
    expect(formatToolStatus("custom_tool")).toBe("is working...");
  });
});

describe("Slack socket-listen inbound filtering, deduplication & symlink entrypoint", () => {
  it("deduplicates message and app_mention envelopes with the same ts", async () => {
    const dedupeCache = createRecentKeyCache();
    const emitEvent = vi.fn(async () => ({}));
    const ensureChannelSubscription = vi.fn(async () => "orgops-ch-1");
    const identity = { userId: "U_BOT", botId: "B_BOT" };

    await handleSlackEventWithIdentity(
      "worker1",
      identity,
      {
        team_id: "T123",
        event: {
          type: "message",
          channel: "C789",
          user: "U_HUMAN",
          text: "<@U_BOT> hello",
          ts: "1710000000.000200",
        },
      },
      { ensureChannelSubscription, emitEvent, dedupeCache, enableThinkingStatus: false },
    );

    await handleSlackEventWithIdentity(
      "worker1",
      identity,
      {
        team_id: "T123",
        event: {
          type: "app_mention",
          channel: "C789",
          user: "U_HUMAN",
          text: "<@U_BOT> hello",
          ts: "1710000000.000200",
        },
      },
      { ensureChannelSubscription, emitEvent, dedupeCache, enableThinkingStatus: false },
    );

    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "channel.event.created",
        idempotencyKey: inboundDedupeKey("worker1", "T123", "C789", "1710000000.000200"),
        payload: expect.objectContaining({ data: expect.objectContaining({ mentioned: true }) }),
      }),
    );
  });

  it("ignores message_changed subtypes and self-authored messages", async () => {
    const dedupeCache = createRecentKeyCache();
    const emitEvent = vi.fn(async () => ({}));
    const ensureChannelSubscription = vi.fn(async () => "orgops-ch-1");
    const identity = { userId: "U_BOT", botId: "B_BOT" };

    await handleSlackEventWithIdentity(
      "worker1",
      identity,
      {
        team_id: "T123",
        event: {
          type: "message",
          subtype: "message_changed",
          channel: "C789",
          user: "U_HUMAN",
          text: "edited",
          ts: "1710000000.000300",
        },
      },
      { ensureChannelSubscription, emitEvent, dedupeCache, enableThinkingStatus: false },
    );

    await handleSlackEventWithIdentity(
      "worker1",
      identity,
      {
        team_id: "T123",
        event: {
          type: "message",
          channel: "C789",
          user: "U_BOT",
          text: "self reply",
          ts: "1710000000.000301",
        },
      },
      { ensureChannelSubscription, emitEvent, dedupeCache, enableThinkingStatus: false },
    );

    expect(emitEvent).not.toHaveBeenCalled();
  });

  it.skipIf(!canCreateSymlinks)("detects entrypoint through symlinked release directories", () => {
    const dir = makeTempDir();
    const realFile = path.join(dir, "real-script.ts");
    const symlinkFile = path.join(dir, "current-script.ts");
    fs.writeFileSync(realFile, "export {}\n");
    fs.symlinkSync(realFile, symlinkFile);

    expect(isMainModule(pathToFileURL(fs.realpathSync(realFile)).href, symlinkFile)).toBe(true);
    expect(isMainModule(pathToFileURL(fs.realpathSync(realFile)).href, path.join(dir, "other.ts"))).toBe(false);
  });
});

describe("Slack thread mapping", () => {
  const bridge = { provider: "slack", connection: "worker1", teamId: "T123", channelId: "C789" };
  const listChannels = async () => [
    { id: "root", metadata: { integrationBridge: bridge } },
    { id: "child", metadata: { integrationBridge: { ...bridge, threadTs: "11.01" } } },
  ];
  const parent = (id: string, messageId: string) => ({
    id, type: "channel.event.created", channelId: "root", source: "channel:slack:worker1",
    payload: {
      channel: {
        provider: "slack", connection: "worker1", workspaceId: "T123", spaceId: "C789", messageId,
      },
    },
  });
  const reply = {
    id: "reply", source: "agent:worker1", type: "message.created", channelId: "root",
    parentEventId: "inbound", payload: { text: "ok" }, createdAt: 2,
  };
  const inbound = (event: Record<string, unknown>) => ({
    team_id: "T123", event: { type: "message", channel: "C789", user: "U2", text: "hi", ...event },
  });

  it("routes a root and its follow-up through the real API without thinking state", async () => {
    const { createApp } = await import("../../../apps/api/src/app");
    const { openDb } = await import("@orgops/db");
    const db = openDb(":memory:");
    try {
      const { app } = createApp({ db, dataDir: makeTempDir(), runnerToken: "test" });
      db.exec(`INSERT INTO agents (id,name,model_id,workspace_path,created_at,updated_at)
        VALUES ('worker','worker1','openai:test','/tmp/worker1',1,1)`);
      vi.stubEnv("ORGOPS_API_URL", "http://orgops.test");
      vi.stubEnv("ORGOPS_RUNNER_TOKEN", "test");
      vi.stubGlobal("fetch", (url: string, init?: RequestInit) => app.request(url, init));
      const deps = { enableThinkingStatus: false, dedupeCache: createRecentKeyCache() };
      const rootTs = "1797448873.279889";
      for (const message of [{ ts: rootTs }, { ts: "1797449529.235799", thread_ts: rootTs }]) {
        await handleSlackEventWithIdentity("worker1", { userId: "U1" }, inbound(message), deps);
      }
      const rows = db.prepare(`SELECT e.id, e.channel_id, c.fork_event_id FROM events e
        JOIN channels c ON e.channel_id=c.id WHERE e.type='channel.event.created' ORDER BY e.created_at`)
        .all() as { id: string; channel_id: string; fork_event_id: string | null }[];
      expect(rows).toHaveLength(2);
      expect(rows[1].channel_id).not.toBe(rows[0].channel_id);
      expect(rows[1].fork_event_id).toBe(rows[0].id);
      for (const row of rows) {
        const response = await app.request("/api/events", {
          method: "POST",
          headers: { "x-orgops-runner-token": "test", "content-type": "application/json" },
          body: JSON.stringify({
            type: "message.created", source: "agent:worker1", channelId: row.channel_id,
            parentEventId: row.id, payload: { text: "reply" },
          }),
        });
        expect(response.ok, await response.text()).toBe(true);
      }
      const callSlackApi = vi.fn(async () => ({ ok: true }));
      await pollOutboundMessages("worker1", "token", createOutboundCursorStore({ now: () => 1 }), {
        enableThinkingStatus: false, callSlackApi,
      });
      expect(callSlackApi.mock.calls).toEqual(Array(2).fill([
        "token", "chat.postMessage", { channel: "C789", thread_ts: rootTs, text: "reply" },
      ]));
    } finally {
      db.close();
    }
  });

  it("keeps roots in the bridge and forks actual replies, including app_mention first", async () => {
    vi.stubEnv("ORGOPS_API_URL", "http://orgops.test");
    vi.stubEnv("ORGOPS_RUNNER_TOKEN", "test");
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ id: "child" }));
    vi.stubGlobal("fetch", fetch);
    const emitEvent = vi.fn(async (_event: unknown) => ({}));
    const deps = {
      ensureChannelSubscription: vi.fn(async () => "root"), emitEvent,
      dedupeCache: createRecentKeyCache(), enableThinkingStatus: false,
    };
    const send = (event: Record<string, unknown>) =>
      handleSlackEventWithIdentity("worker1", { userId: "U1" }, inbound(event), deps);
    await send({ ts: "11.01", thread_ts: "11.01" });
    expect(fetch).not.toHaveBeenCalled();
    expect(deps.ensureChannelSubscription).toHaveBeenCalledWith({
      agentName: "worker1", channelId: "slack:T123:C789", metadata: { integrationBridge: bridge },
    });
    const thread = { ts: "12.01", thread_ts: "11.01" };
    await Promise.all([send({ ...thread, type: "app_mention" }), send(thread)]);
    await send({ ...thread, ts: "13.01" });
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [url, init] of fetch.mock.calls) {
      expect(url).toBe("http://orgops.test/api/channels/root/fork");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        kind: "thread", name: "slack:T123:C789:11.01", threadTs: "11.01",
      });
    }
    expect(emitEvent.mock.calls.map(([event]) => event)).toMatchObject([
      { channelId: "root", payload: { data: { mentioned: false } } },
      { channelId: "child", payload: { data: { mentioned: true }, channel: { threadId: "11.01" } } },
      { channelId: "child", payload: { data: { mentioned: false } } },
    ]);
  });

  it("rejects both overlapping envelopes on fork failure and accepts redelivery", async () => {
    const deps = {
      ensureChannelSubscription: async () => "root",
      forkThread: vi.fn(async () => "child").mockRejectedValueOnce(new Error("offline")),
      emitEvent: vi.fn(async () => ({})), dedupeCache: createRecentKeyCache(),
    };
    const send = () => handleSlackEventWithIdentity("worker1", { userId: "U1" },
      inbound({ ts: "12.01", thread_ts: "11.01" }), deps);
    expect(await Promise.allSettled([send(), send()])).toMatchObject([
      { status: "rejected" }, { status: "rejected" },
    ]);
    expect(deps.emitEvent).not.toHaveBeenCalled();
    await send();
    expect(deps.emitEvent).toHaveBeenCalledOnce();
  });

  it.each([true, false])("routes by parent and child metadata with status=%s", async (enabled) => {
    vi.stubEnv("ORGOPS_API_URL", "http://orgops.test");
    vi.stubEnv("ORGOPS_RUNNER_TOKEN", "test");
    const fetch = vi.fn(async () => Response.json(parent("inbound", "10.01")));
    vi.stubGlobal("fetch", fetch);
    const activeThreads = createActiveThreadTracker(() => 1);
    if (enabled) activeThreads.set("root", {
      threadTs: "99.99", slackChannelId: "C789", startedAt: 1, lastStatusSentAt: 1,
      lastStatus: "thinking", statusActive: true,
    });
    const callSlackApi = vi.fn(async () => ({}));
    const statePath = makeTempStatePath();
    createOutboundCursorStore({ statePath, now: () => 1 });
    const store = createOutboundCursorStore({ statePath, now: () => 3 });
    await pollOutboundMessages("worker1", "token", store, {
      listChannels, callSlackApi, activeThreads, enableThinkingStatus: enabled, now: () => 3,
      listLifecycleEventsAfter: async () => [],
      listEventsAfter: async (type, after) => type === "message.created" && after < 2 ? [
        reply,
        { ...reply, id: "other", channelId: "child", payload: { text: "child", threadTs: "wrong" } },
      ] : [],
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("http://orgops.test/api/events/inbound", expect.anything());
    expect(callSlackApi.mock.calls).toEqual([
      ["token", "chat.postMessage", { channel: "C789", thread_ts: "10.01", text: "ok" }],
      ["token", "chat.postMessage", { channel: "C789", thread_ts: "11.01", text: "child" }],
    ]);
  });

  it("never falls back to a public post for missing, unavailable or unrelated parents", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const callSlackApi = vi.fn(async () => ({}));
    try {
      await pollOutboundMessages("worker1", "token", createOutboundCursorStore({ now: () => 1 }), {
        listChannels, callSlackApi, maxAttempts: 1, enableThinkingStatus: false,
        getEvent: async (id) => {
          if (id === "inbound") throw new Error("offline");
          return { ...parent(id, "10.01"), channelId: "another" };
        },
        listEventsAfter: async (type) => type === "message.created" ? [
          reply, { ...reply, id: "2", parentEventId: undefined },
          { ...reply, id: "3", parentEventId: "unrelated" },
        ] : [],
      });
      expect(error).toHaveBeenCalledTimes(3);
      expect(callSlackApi).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});
