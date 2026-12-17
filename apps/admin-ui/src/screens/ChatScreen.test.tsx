import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { Channel, EventRow } from "../types";
import { isSlackBridge, shouldDiscoverThread, slackInbound } from "../utils/slackChat";
import { ChatScreen } from "./ChatScreen";

const root: Channel = {
  id: "root", name: "Planning", kind: "INTEGRATION_BRIDGE",
  metadata: { integrationBridge: { provider: "slack" } }
};
const thread: Channel = {
  id: "thread", name: "Replies", kind: "INTEGRATION_BRIDGE",
  parentChannelId: root.id, forkKind: "thread", forkEventId: "inbound"
};
const payload = {
  channel: { provider: "slack" }, actor: { externalUserId: "U123" },
  text: "**literal** <secret-input> ![img](https://example.org)"
};
const inbound: EventRow = {
  id: "inbound", channelId: root.id, source: "channel:slack:bot", type: "channel.event.created", payload
};

describe("Slack chat", () => {
  it("shows human messages as inert text with identity, branching, thread links and agent replies", () => {
    const html = renderToStaticMarkup(
      <ChatScreen
        channels={[root, thread]} activeChannelId={root.id} activeTargetId="channel:root"
        targetOptions={[{ id: "channel:root", label: root.name }]}
        events={[inbound, {
          id: "reply", channelId: root.id, source: "agent:helper", type: "message.created",
          payload: { text: "**answer**" }
        }]}
        messageText="" refreshChannels={vi.fn()} onSelectTarget={vi.fn()} onSendMessage={vi.fn()}
        onMessageTextChange={vi.fn()} onClearMessages={vi.fn()}
      />
    );
    expect(html).toContain("Slack ·");
    expect(html).toContain("U123");
    expect(html).toContain("**literal** &lt;secret-input&gt; ![img]");
    expect(html).not.toContain("<img");
    expect(html).toContain("<strong>answer</strong>");
    expect(html.match(/Fork \/ split here/g)).toHaveLength(2);
    expect(html).toContain("Open Slack thread");
  });

  it("discovers a silent thread on its first live reply, not every message", () => {
    const reply = { ...inbound, channelId: thread.id };
    expect(shouldDiscoverThread(reply, [root])).toBe(true);
    expect(shouldDiscoverThread(reply, [root, thread])).toBe(false);
    expect(isSlackBridge(root)).toBe(true);
    expect(isSlackBridge(thread)).toBe(true);
    expect(isSlackBridge({ ...root, metadata: null })).toBe(false);
  });

  it("ignores malformed messages and other providers", () => {
    expect(slackInbound({ ...inbound, payload: { ...payload, text: {} } })).toBeNull();
    expect(slackInbound({ ...inbound, payload: { ...payload, channel: { provider: "other" } } })).toBeNull();
    expect(slackInbound({ ...inbound, type: "message.created" })).toBeNull();
  });
});
