import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canMergeStream, canWriteStream, createStream, mergeStream, needsStreamRefresh, slackMessage,
  streamNotice, streamRelations, streamsByOrigin
} from "./streamActions";
import type { Channel } from "./types";

const parent: Channel = { id: "p/1", name: "Planning", visibility: "PRIVATE", canPost: true, ownerHumanId: "alice" };
const child: Channel = { ...parent, id: "c", name: "Design", parentChannelId: parent.id, forkKind: "split" };

afterEach(() => vi.unstubAllGlobals());

describe("streams", () => {
  it("shows immediate links, without inferring siblings behind an inaccessible parent", () => {
    const sibling = { ...child, id: "s" };
    const nested = { ...child, id: "n", parentChannelId: child.id };
    expect(streamRelations(child, [parent, child, sibling, nested])).toEqual({
      parent, children: [nested], siblings: [sibling]
    });
    expect(streamRelations(child, [child, sibling])).toEqual({ parent: undefined, children: [], siblings: [] });
  });

  it("rejects read-only, archived, same-channel and wider private destinations", () => {
    expect(canWriteStream({ ...parent, canPost: undefined })).toBe(false);
    expect(canMergeStream(child, parent)).toBe(true);
    expect(canMergeStream(child, child)).toBe(false);
    expect(canMergeStream({ ...child, canPost: false }, parent)).toBe(false);
    for (const override of [
      { canPost: false }, { archivedAt: 42 }, { visibility: "PUBLIC" as const }, { ownerHumanId: "bob" },
      { kind: "INTEGRATION_BRIDGE" },
      { shares: [{ viewerType: "HUMAN", viewerId: "bob" }] },
      { participants: [{ subscriberType: "AGENT", subscriberId: "dev" }] }
    ]) expect(canMergeStream(child, { ...parent, ...override })).toBe(false);
  });

  it("uses the selected origin only for message-level handoffs", async () => {
    const fetch = vi.fn(async () => Response.json(child, { status: 201 }));
    vi.stubGlobal("fetch", fetch);
    expect(await createStream(parent.id, "split", " Design ", " Brief ", "event")).toEqual(child);
    expect(fetch).toHaveBeenCalledWith("/api/channels/p%2F1/fork", expect.objectContaining({
      method: "POST", body: JSON.stringify({ name: "Design", kind: "split", description: "Brief", eventId: "event" })
    }));
    await createStream(parent.id, "fork", "Design", " ");
    expect(fetch).toHaveBeenLastCalledWith("/api/channels/p%2F1/fork", expect.objectContaining({
      body: JSON.stringify({ name: "Design", kind: "fork" })
    }));
  });

  it("posts just the result into the destination and accepts an empty success response", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    await expect(mergeStream(child, parent, " ")).rejects.toThrow();
    await mergeStream(child, parent, " Done ");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("/api/channels/p%2F1/merge", expect.objectContaining({
      method: "POST", body: JSON.stringify({ sourceChannelId: child.id, summary: "Done" })
    }));
  });

  it("turns handoffs and merges into linked timeline entries without trusting payload names", () => {
    const event = { id: "e", source: "human:alice", payload: { childChannelId: child.id, name: "private" } };
    expect(streamNotice({ ...event, type: "channel.forked" })).toEqual({ channelId: "c", label: "Forked to" });
    expect(streamNotice({ ...event, type: "channel.split" })).toEqual({ channelId: "c", label: "Handed off to" });
    expect(streamNotice({ ...event, type: "channel.merged" })).toBeNull();
    expect(streamNotice({ ...event, type: "channel.merged", payload: { sourceChannelId: "c", summary: "OK" } }))
      .toEqual({ channelId: "c", label: "Merged from", summary: "OK" });
  });
});

describe("Slack bridge messages", () => {
  const bridge = { ...parent, kind: "INTEGRATION_BRIDGE" };
  const thread: Channel = { ...bridge, id: "reply", parentChannelId: parent.id, forkEventId: "root", forkKind: "thread" };
  const inbound = {
    type: "channel.event.created", source: "channel:slack:bot", id: "msg", channelId: thread.id,
    payload: {
      channel: { provider: "slack" }, actor: { externalUserId: "U123" },
      text: "<input> **external**\n```json-render\n{}\n```",
      attachments: [{ fileId: "not-a-local-file" }], eventType: "ui.json-render.action"
    }
  };

  it("keeps only the external identity and literal text, ignoring native controls and attachments", () => {
    expect(slackMessage(inbound)).toEqual({ identity: "Slack · U123", text: inbound.payload.text });
    expect(slackMessage({ ...inbound, payload: { ...inbound.payload, actor: {} } })?.identity).toBe("Slack");
    expect(slackMessage({ ...inbound, payload: { ...inbound.payload, text: {} } })).toBeNull();
    expect(slackMessage({ ...inbound, payload: { ...inbound.payload, channel: { provider: "other" } } })).toBeNull();
    expect(slackMessage({ ...inbound, type: "message.created" })).toBeNull();
  });

  it("discovers a silent thread on its first inbound event and links it alongside local branches", () => {
    expect(needsStreamRefresh(inbound, [bridge])).toBe(true);
    expect(needsStreamRefresh(inbound, [bridge, thread])).toBe(false);
    expect(needsStreamRefresh({ ...inbound, type: "tool.executed" }, [bridge])).toBe(false);
    const split = { ...child, forkEventId: "root" };
    const other = { ...split, id: "other", parentChannelId: "unrelated" };
    expect(streamsByOrigin(bridge.id, [thread, split, other]).get("root")).toEqual([thread, split]);
    expect(streamsByOrigin(thread.id, [thread, split, other]).size).toBe(0);
  });
});
