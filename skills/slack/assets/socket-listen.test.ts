import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createOutboundCursorStore,
  createRecentKeyCache,
  handleSlackEventWithIdentity,
  inboundDedupeKey,
  pollOutboundMessages,
  type BridgeChannelInfo,
  type OrgOpsEvent,
} from "./socket-listen";

const tempDirs: string[] = [];

function makeTempStatePath(name = "state.json"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orgops-slack-test-"));
  tempDirs.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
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
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
    });
    // Second poll (e.g. 1s later while runner has not acked receipt yet)
    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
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
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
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
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
    });

    // Simulate process restart reading the same state file
    const store2 = createOutboundCursorStore({ statePath, now: () => 9_999 });
    expect(store2.getCursor("message")).toBe(3_500);
    expect(store2.hasDelivered("ev-persisted")).toBe(true);

    // Even if API returned the same event again, deliveredIds skips it
    await pollOutboundMessages("worker1", "xoxb-test", store2, {
      listEventsAfter: async (type) => (type === "message.created" ? [event] : []),
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent: async () => ({}),
    });

    expect(callSlackApi).toHaveBeenCalledTimes(1);
  });

  it("retries transient Slack errors and skips after maxAttempts so the cursor does not stall", async () => {
    const store = createOutboundCursorStore({ statePath: null, now: () => 4_000 });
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
    const callSlackApi = vi.fn(async (_token: string, _method: string, body: Record<string, unknown>) => {
      if (body.text === "Fails") throw new Error("channel_not_found");
      return { ok: true };
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const runPoll = () =>
        pollOutboundMessages("worker1", "xoxb-test", store, {
          listEventsAfter: async (type, afterMs) =>
            type === "message.created"
              ? events.filter((e) => (e.createdAt ?? 0) > afterMs)
              : [],
          listChannels: async () => bridgeChannels,
          callSlackApi,
          emitEvent: async () => ({}),
          maxAttempts: 2,
          attemptCounts: attempts,
        });

      // Attempt 1: ev-bad fails, stops before ev-good so ordering is preserved
      await runPoll();
      expect(callSlackApi).toHaveBeenCalledTimes(1);
      expect(store.getCursor("message")).toBe(4_000);

      // Attempt 2: ev-bad hits maxAttempts=2 -> skipped, cursor advances, ev-good delivers!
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
    const commandEvent: OrgOpsEvent = {
      id: "ev-cmd-1",
      type: "channel.command.requested",
      source: "agent:worker1",
      channelId: "ch-slack-dm",
      createdAt: 5_200,
      payload: {
        channel: { provider: "slack", connection: "worker1" },
        command: { action: "reactions.add", payload: { name: "thumbsup", timestamp: "1710000000.000100" } },
      },
    };
    const callSlackApi = vi.fn(async () => ({ ok: true }));
    const emitEvent = vi.fn(async () => ({}));
    const listEventsAfter = async (type: string, afterMs: number) =>
      type === "channel.command.requested" && afterMs < 5_200 ? [commandEvent] : [];

    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
    });
    await pollOutboundMessages("worker1", "xoxb-test", store, {
      listEventsAfter,
      listChannels: async () => bridgeChannels,
      callSlackApi,
      emitEvent,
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

describe("Slack socket-listen inbound filtering & deduplication", () => {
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
      { ensureChannelSubscription, emitEvent, dedupeCache },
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
      { ensureChannelSubscription, emitEvent, dedupeCache },
    );

    expect(emitEvent).toHaveBeenCalledTimes(1);
    expect(emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "channel.event.created",
        idempotencyKey: inboundDedupeKey("worker1", "T123", "C789", "1710000000.000200"),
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
      { ensureChannelSubscription, emitEvent, dedupeCache },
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
      { ensureChannelSubscription, emitEvent, dedupeCache },
    );

    expect(emitEvent).not.toHaveBeenCalled();
  });
});
