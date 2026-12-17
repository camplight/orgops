import { describe, expect, it, vi } from "vitest";
import { shouldHandleEventForAgent } from "../event-routing";
import { getMeaningfulEvents } from "../context-maintenance";
import { executeTool, type ExecuteContext } from "./index";

const member = { subscriberType: "AGENT", subscriberId: "me" };
const parent = { id: "main", participants: [member], kind: "GROUP" };
const child = { ...parent, id: "child", parentChannelId: "main", forkKind: "fork" };
const channels = [
  parent, child,
  { id: "hidden", visibility: "PRIVATE", parentChannelId: "main" },
  { id: "public", visibility: "PUBLIC", kind: "GROUP" },
  { ...parent, id: "bridge", kind: "INTEGRATION_BRIDGE" },
];

function setup() {
  const apiFetch = vi.fn(async (path: string, _init?: RequestInit) => {
    if (path === "/api/channels") return Response.json(channels);
    if (path.endsWith("/context")) return Response.json({ origin: { channelId: "main", id: "root" } });
    if (path.endsWith("/fork")) return Response.json(child);
    return new Response(null, { status: 204 });
  });
  const ctx = { channelId: "main", agent: { name: "me" }, apiFetch } as unknown as ExecuteContext;
  return { apiFetch, ctx, run: (name: string, args = {}) => executeTool(ctx, `channels_${name}`, args) };
}

describe("acting agent channel operations", () => {
  it.each(["fork", "split"])("creates a %s without moving events", async (kind) => {
    const { apiFetch, run } = setup();
    const args = { name: "plan", eventId: "root", description: "detail" };
    expect(await run(kind, args)).toMatchObject({ channelId: "child", kind });
    expect(apiFetch.mock.calls[1]?.[0]).toBe("/api/channels/main/fork");
    expect(JSON.parse(String(apiFetch.mock.calls[1]?.[1]?.body))).toEqual({ ...args, kind });
  });

  it("merges only a summary into the target", async () => {
    const { apiFetch, run } = setup();
    const args = { sourceChannelId: "child", summary: "done" };
    expect(await run("merge", args)).toMatchObject({ ok: true });
    expect(apiFetch.mock.calls[1]?.[0]).toBe("/api/channels/main/merge");
    expect(JSON.parse(String(apiFetch.mock.calls[1]?.[1]?.body))).toEqual(args);
  });

  it("filters hidden relatives and returns a visible origin", async () => {
    const { run } = setup();
    expect(await run("children")).toMatchObject({ childCount: 1, children: [{ id: "child" }] });
    expect(await run("context", { channelId: "child" })).toMatchObject({
      parent: { id: "main" }, origin: { id: "root" }, siblings: [],
    });
  });

  it("does not use runner privileges to access other channels or impersonate members", async () => {
    const { run, apiFetch } = setup();
    for (const tool of ["context", "children", "leave", "subscribe", "fork", "split"]) {
      const extra = ["fork", "split"].includes(tool) ? { name: "test" } : {};
      expect(await run(tool, { ...extra, channelId: "hidden" })).toHaveProperty("error");
    }
    expect(await run("merge", { sourceChannelId: "public", summary: "oops" })).toHaveProperty("error");
    expect(await run("subscribe", { channelId: "public", agentName: "other" })).toHaveProperty("error");
    expect(await run("leave", { channelId: "bridge" })).toHaveProperty("error");
    expect(apiFetch.mock.calls.every(([path]) => path === "/api/channels")).toBe(true);
  });

  it("joins a public group and leaves the current channel as self", async () => {
    const { run, apiFetch } = setup();
    await run("subscribe", { channelId: "public" });
    await run("leave");
    const writes = apiFetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes.map(([path]) => path)).toEqual(["/api/channels/public/subscribe", "/api/channels/main/unsubscribe"]);
    for (const [, init] of writes) expect(JSON.parse(String(init?.body))).toEqual(member);
  });

  it("wakes only on merges and leaves unmentioned Slack events to the model", () => {
    const { ctx } = setup();
    for (const type of ["channel.forked", "channel.split", "channel.merged", "channel.event.created"]) {
      const source = type === "channel.event.created" ? "channel:slack:me" : "system:channels";
      const event = { type, id: "1", source, channelId: "main", payload: { data: { mentioned: false } } };
      const meaningful = type === "channel.merged" || type === "channel.event.created";
      expect(shouldHandleEventForAgent(ctx.agent, event)).toBe(meaningful);
      expect(getMeaningfulEvents([event])).toHaveLength(meaningful ? 1 : 0);
    }
  });
});
