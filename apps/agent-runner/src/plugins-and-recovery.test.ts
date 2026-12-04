import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  clearOrgOpsPlugins,
  collectPluginEventShapes,
  registerOrgOpsPlugin,
} from "@orgops/schemas";
import { shouldHandleEventForAgent } from "./event-routing";
import { createRunnerTools, executeTool } from "./tools";
import { createChannelLoopManager } from "./channel-loop";
import { findOrphanedTurns, reconcileOrphanedTurns } from "./orphaned-turns";
import { clearDrainMarkers, drainRunner } from "./drain";
import type { Agent, Event } from "./types";

function makeAgent(name = "worker-1"): Agent {
  return {
    name,
    workspacePath: `/tmp/${name}`,
    modelId: "openai:gpt-4o-mini",
    desiredState: "RUNNING",
    runtimeState: "RUNNING",
  };
}

describe("lean plugin hooks (B1) & restart recovery / drain (M2)", () => {
  afterEach(() => {
    clearOrgOpsPlugins();
    clearDrainMarkers();
  });

  it("registers global event shapes, custom tools, routing overrides, and turn isolation via plugins", async () => {
    const customExec = vi.fn(async (_ctx, tool, args) => ({ tool, echoed: args.value }));
    registerOrgOpsPlugin({
      name: "test-product-plugin",
      eventShapes: [
        {
          type: "product.handoff",
          description: "Custom handoff event",
          source: "plugin:test-product-plugin",
          payloadSchema: z.object({ taskId: z.string() }),
        },
      ],
      tools: [
        {
          name: "product-tools",
          defs: [["product_ping", "Ping product API", z.object({ value: z.string() })]],
          execute: customExec,
          isAvailable: (agent) => agent.name === "worker-1",
        },
      ],
      shouldHandleEvent: (_agent, event) => {
        if (event.type === "audit.special") return "allow";
        if (event.type === "product.ignored") return "ignore";
        return "pass";
      },
      shouldIsolateTurn: (event) => event.type === "product.handoff",
    });

    expect(collectPluginEventShapes().map((s) => s.type)).toContain("product.handoff");

    const agent = makeAgent("worker-1");
    expect(
      shouldHandleEventForAgent(agent, {
        id: "e1",
        type: "audit.special",
        source: "human:x",
        channelId: "c1",
        payload: {},
      }),
    ).toBe(true);
    expect(
      shouldHandleEventForAgent(agent, {
        id: "e2",
        type: "product.ignored",
        source: "human:x",
        channelId: "c1",
        payload: {},
      }),
    ).toBe(false);

    const tools = createRunnerTools({
      agent,
      event: { id: "e1", type: "message.created", source: "human:x", channelId: "c1", payload: {} },
      channelId: "c1",
      runTool: async () => ({}),
      apiFetch: async () => new Response("{}"),
      emitEvent: async () => {},
    });
    expect(Object.keys(tools)).toContain("product_ping");

    const otherTools = createRunnerTools({
      agent: makeAgent("worker-2"),
      event: { id: "e1", type: "message.created", source: "human:x", channelId: "c1", payload: {} },
      channelId: "c1",
      runTool: async () => ({}),
      apiFetch: async () => new Response("{}"),
      emitEvent: async () => {},
    });
    expect(Object.keys(otherTools)).not.toContain("product_ping");

    const result = await executeTool(
      {
        agent,
        triggerEvent: { id: "e1", type: "message.created", source: "human:x", channelId: "c1", payload: {} },
        channelId: "c1",
        injectionEnv: {},
        apiFetch: async () => new Response("{}"),
        emitEvent: async () => {},
        emitAudit: async () => {},
      },
      "product_ping",
      { value: "hello" },
    );
    expect(result).toEqual({ tool: "product_ping", echoed: "hello" });

    // Turn isolation: product.handoff runs in its own single-event batch
    const batches: string[][] = [];
    const manager = createChannelLoopManager({
      shouldIsolateTurn: (ev) => ev.type === "product.handoff",
      processBatch: async (_a, _ch, evs) => {
        batches.push(evs.map((e) => e.id));
      },
    });
    manager.enqueue(agent, [
      { id: "m1", type: "message.created", source: "human:x", channelId: "c1", payload: {}, createdAt: 1 },
      { id: "h1", type: "product.handoff", source: "human:x", channelId: "c1", payload: {}, createdAt: 2 },
      { id: "m2", type: "message.created", source: "human:x", channelId: "c1", payload: {}, createdAt: 3 },
    ]);
    await manager.awaitIdle(Date.now() + 2000);
    expect(batches).toEqual([["m1"], ["h1"], ["m2"]]);
  });

  it("closes orphaned turns on startup and re-delivers recoverable trigger events idempotently", async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const turnEvents: Event[] = [
      {
        id: "t-start-1",
        type: "agent.turn.started",
        source: "agent:worker-1",
        channelId: "c1",
        createdAt: 200,
        payload: { triggerEventId: "trig-1", eventCount: 1 },
      },
      {
        id: "t-done-2",
        type: "agent.turn.completed",
        source: "agent:worker-1",
        channelId: "c2",
        createdAt: 300,
        payload: { triggerEventId: "trig-2" },
      },
      {
        id: "t-start-2",
        type: "agent.turn.started",
        source: "agent:worker-1",
        channelId: "c2",
        createdAt: 100,
        payload: { triggerEventId: "trig-2" },
      },
    ];
    expect(findOrphanedTurns(turnEvents).map((e) => e.id)).toEqual(["t-start-1"]);

    const closed = await reconcileOrphanedTurns(
      {
        apiFetch: async (path) => {
          if (path.startsWith("/api/events?")) {
            return new Response(JSON.stringify(turnEvents), { status: 200 });
          }
          if (path === "/api/events/trig-1") {
            return new Response(
              JSON.stringify({
                id: "trig-1",
                type: "handoff.requested",
                source: "agent:planner",
                channelId: "c1",
                payload: { taskId: "task-9" },
              }),
              { status: 200 },
            );
          }
          return new Response("{}", { status: 404 });
        },
        emitEvent: async (ev) => {
          emitted.push(ev);
        },
      },
      [makeAgent("worker-1")],
      { recoverableTypes: new Set(["handoff.requested"]) },
    );

    expect(closed).toBe(1);
    expect(emitted).toHaveLength(2);
    expect(emitted[0]).toMatchObject({
      type: "agent.turn.failed",
      channelId: "c1",
      idempotencyKey: "orphan-close:t-start-1",
    });
    expect(emitted[1]).toMatchObject({
      type: "handoff.requested",
      channelId: "c1",
      idempotencyKey: "restart-retry:trig-1",
    });
  });

  it("drains in-flight turns gracefully on shutdown and cuts at deadline", async () => {
    let releaseTurn!: () => void;
    const manager = createChannelLoopManager({
      processBatch: async () => {
        await new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
      },
    });
    const agent = makeAgent("worker-1");
    manager.enqueue(agent, [
      {
        id: "h-drain-1",
        type: "handoff.requested",
        source: "agent:planner",
        channelId: "c1",
        payload: {},
        createdAt: 1,
      },
    ]);
    await new Promise((r) => setTimeout(r, 10));

    const resent: string[] = [];
    const cutBatches: number[] = [];
    const result = await drainRunner(
      {
        loops: manager,
        onDeadlineCut: (batches) => {
          cutBatches.push(batches.length);
          releaseTurn();
        },
        resend: async (_a, trigger) => {
          resent.push(trigger.id);
        },
        recoverableTypes: new Set(["handoff.requested"]),
      },
      { drainMs: 30, settleMs: 200 },
    );

    expect(result).toEqual({ idleBeforeDeadline: false, cutCount: 1 });
    expect(cutBatches).toEqual([1]);
    expect(resent).toEqual(["h-drain-1"]);
  });
});
