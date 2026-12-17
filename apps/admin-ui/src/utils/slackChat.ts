import type { Channel, EventRow } from "../types";

export function isSlackBridge(channel: Channel) {
  const bridge = channel.metadata?.integrationBridge as { provider?: unknown } | undefined;
  return channel.kind === "INTEGRATION_BRIDGE" &&
    (bridge?.provider === "slack" || channel.forkKind === "thread");
}

export function slackInbound(event: EventRow) {
  if (event.type !== "channel.event.created") return null;
  const payload = event.payload as {
    channel?: { provider?: unknown };
    actor?: { externalUserId?: unknown };
    text?: unknown;
  } | null;
  if (payload?.channel?.provider !== "slack" || typeof payload.text !== "string") return null;
  const id = payload.actor?.externalUserId;
  return { user: typeof id === "string" && id.trim() ? id.trim() : "Unknown user", text: payload.text };
}

// A Slack thread is created without a channel.forked event. Its first inbound
// message on org:events is the signal to refresh the visible channel tree.
export function shouldDiscoverThread(event: EventRow, channels: Channel[]) {
  return !!event.channelId && !!slackInbound(event) && !channels.some((row) => row.id === event.channelId);
}
