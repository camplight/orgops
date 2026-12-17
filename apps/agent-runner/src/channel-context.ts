import { isAgentSubscribed, type ChannelRecord } from "./models/channel";
import { truncateToBudget } from "./current-event-budget";
import type { Event } from "./types";

export function visibleChannels(channels: ChannelRecord[], agentName: string) {
  return channels.filter((channel) => channel.archivedAt == null && (
    isAgentSubscribed(channel, agentName) ||
    (channel.visibility === "PUBLIC" && channel.kind === "GROUP")
  ));
}

function brief(channel: ChannelRecord) {
  return { id: channel.id, name: channel.name?.slice(0, 100), kind: channel.kind, forkKind: channel.forkKind };
}

// Runner credentials can see private channels the acting agent cannot.
export function channelContext(channel: ChannelRecord, visible: ChannelRecord[], origin?: Event | null) {
  const parent = visible.find((item) => item.id === channel.parentChannelId);
  const children = visible.filter((item) => item.parentChannelId === channel.id);
  const siblings = parent
    ? visible.filter((item) => item.parentChannelId === parent.id && item.id !== channel.id)
    : [];
  const participants = channel.participants ?? [];
  return {
    channel: {
      ...brief(channel),
      description: channel.description?.slice(0, 400),
      parentChannelId: parent?.id ?? null,
      forkEventId: parent ? channel.forkEventId : null,
    },
    parent: parent ? brief(parent) : null,
    children: children.slice(0, 8).map(brief),
    childCount: children.length,
    siblings: siblings.slice(0, 8).map(brief),
    siblingCount: siblings.length,
    participants: participants.slice(0, 16).map(({ subscriberType, subscriberId }) => ({
      subscriberType, subscriberId: subscriberId?.slice(0, 100),
    })),
    participantCount: participants.length,
    origin: parent && origin && (!origin.channelId || origin.channelId === parent.id)
      && (!origin.deliverAt || origin.deliverAt <= Date.now()) ? origin : null,
  };
}

export async function readChannelContext(
  apiFetch: (path: string) => Promise<Response>,
  channel: ChannelRecord,
  visible: ChannelRecord[],
) {
  const response = await apiFetch(`/api/channels/${encodeURIComponent(channel.id)}/context`);
  const { origin } = await response.json() as { origin?: Event | null };
  return channelContext(channel, visible, origin);
}

export function formatChannelContext(
  channelId: string,
  metadata: ChannelRecord["metadata"],
  context: ReturnType<typeof channelContext> | null,
) {
  if (!context) return JSON.stringify({ id: channelId, unresolved: true });
  const { channel, origin, ...related } = context;
  const metadataText = metadata && JSON.stringify(metadata);
  return truncateToBudget(JSON.stringify({
    ...channel,
    metadata: metadataText && metadataText.length > 800 ? truncateToBudget(metadataText, 800) : metadata,
    origin: origin ? truncateToBudget(JSON.stringify(origin), 1000) : null,
    ...related,
  }), 6000);
}

export function participation(agentName: string, channel: ChannelRecord | undefined, history: Event[], events: Event[]) {
  const participated = history.some((event) =>
    event.source === `agent:${agentName}` &&
    (event.type === "message.created" || event.type === "channel.command.requested"),
  );
  return {
    priorParticipationInLoadedHistory: participated,
    direct: ["HUMAN_AGENT_DM", "AGENT_AGENT_DM", "DIRECT", "DIRECT_GROUP"].includes(channel?.kind ?? ""),
    recentInbound: events.slice(-8).map((event) => {
      const payload = event.payload as {
        channel?: { provider?: string; threadId?: string };
        data?: { mentioned?: boolean; channelType?: string };
        targetAgentName?: string;
        targetAgentNames?: string[];
      } | null;
      const targeted = payload?.targetAgentName === agentName ||
        (Array.isArray(payload?.targetAgentNames) && payload.targetAgentNames.includes(agentName));
      if (event.type !== "channel.event.created" || payload?.channel?.provider !== "slack") {
        return { id: event.id, targeted };
      }
      const { mentioned, channelType } = payload.data ?? {};
      const threadId = payload.channel.threadId;
      return {
        id: event.id, targeted,
        mentioned: typeof mentioned === "boolean" ? mentioned : undefined,
        channelType: typeof channelType === "string" ? channelType.slice(0, 32) : undefined,
        direct: channelType === "im" || channelType === "mpim",
        threadId: typeof threadId === "string" ? threadId.slice(0, 100) : undefined,
      };
    }),
  };
}
