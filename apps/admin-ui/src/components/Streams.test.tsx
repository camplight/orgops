import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ancestors, BranchEvent, StreamOutcome, StreamPanel, submitStream } from "./Streams";
import type { Channel } from "../types";

const root = { id: "r", name: "Planning" };
const child: Channel = {
  id: "c",
  name: "Prototype",
  parentChannelId: "r",
  forkKind: "split",
  forkEventId: "event-1"
};
const channels = [
  root,
  child,
  { id: "s", name: "Research", parentChannelId: "r" },
  { id: "t", name: "Testing", parentChannelId: "c" }
];
const props = { channels, channel: child, open: vi.fn(), refreshChannels: vi.fn() };

describe("Stream hierarchy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders the branch origin, parent, siblings and children before context loads", () => {
    const html = renderToStaticMarkup(<StreamPanel {...props} />);
    for (const label of ["Planning", "Prototype", "Testing", "Research", "event-1", "Follow all updates"]) {
      expect(html).toContain(label);
    }
  });

  it("stops at unavailable parents and breaks cycles", () => {
    expect(ancestors(child, [])).toEqual([]);
    expect(ancestors(channels[3], channels)).toEqual([root, child]);
    expect(ancestors(child, [{ ...root, parentChannelId: child.id }, child]).map((row) => row.id)).toEqual([
      "r"
    ]);
  });

  it("only offers branching on events in the active writable stream", () => {
    const event = { id: "e", channelId: "c", type: "message.created", source: "human:alex" };
    expect(renderToStaticMarkup(<BranchEvent {...props} event={event} />)).toContain("Fork / split here");
    expect(renderToStaticMarkup(<BranchEvent {...props} event={event} channel={root} />)).toBe("");
    expect(
      renderToStaticMarkup(<BranchEvent {...props} event={event} channel={{ ...child, canPost: false }} />)
    ).toBe("");
  });

  it.each(["fork", "split"] as const)("posts an event-level %s and returns the child ID", async (kind) => {
    const fetch = vi.fn().mockResolvedValue(Response.json(child));
    vi.stubGlobal("fetch", fetch);
    expect(await submitStream("a/b", kind, " New ", " Notes ", "e")).toBe("c");
    expect(fetch).toHaveBeenCalledWith(
      "/api/channels/a%2Fb/fork",
      expect.objectContaining({ method: "POST" })
    );
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      name: "New",
      description: "Notes",
      kind,
      eventId: "e"
    });
  });

  it("publishes only the outcome to the target and accepts an empty 204", async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetch);
    expect(await submitStream("c", "merge", "r", " Approved ")).toBe("r");
    expect(fetch).toHaveBeenCalledWith(
      "/api/channels/r/merge",
      expect.objectContaining({ method: "POST" })
    );
    const payload = JSON.parse(fetch.mock.calls[0][1].body);
    expect(payload).toEqual({ sourceChannelId: "c", summary: "Approved" });
    const event = { type: "channel.merged", id: "m", source: "human:alex", payload };
    const html = renderToStaticMarkup(<StreamOutcome {...props} event={event} />);
    expect(html).toContain("Prototype");
    expect(html).toContain("Approved");
  });
});
