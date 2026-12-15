import type { Channel, ChannelParticipant } from "./types";

const DIRECT_CHANNEL_KINDS: ReadonlySet<string> = new Set(["HUMAN_AGENT_DM", "AGENT_AGENT_DM", "DIRECT_GROUP"]);
const LIFECYCLE_CHANNEL_PREFIX = "agent.lifecycle.";

type ChannelWithHumanOptions = {
  readonly channel: Channel;
  readonly humanId: string;
};

type ChannelWithTeamsOptions = {
  readonly channel: Channel;
  readonly teamIds: ReadonlySet<string>;
};

export const normalizedSubscriberType = (participant: ChannelParticipant): string =>
  participant.subscriberType.trim().toUpperCase();

export const isDirectChannel = (channel?: Channel | null): boolean =>
  Boolean(channel?.kind && DIRECT_CHANNEL_KINDS.has(channel.kind.toUpperCase()));

export const isHumanAgentDirectChannel = (channel?: Channel | null): boolean =>
  channel?.kind?.toUpperCase() === "HUMAN_AGENT_DM";

export const isLifecycleChannel = (channel: Channel): boolean =>
  channel.name.toLowerCase().startsWith(LIFECYCLE_CHANNEL_PREFIX);

export const lifecycleAgentName = (channel: Channel): string =>
  channel.name.slice(LIFECYCLE_CHANNEL_PREFIX.length) || channel.name;

export const channelHasHumanParticipant = ({ channel, humanId }: ChannelWithHumanOptions): boolean =>
  (channel.participants ?? []).some(
    (participant) => normalizedSubscriberType(participant) === "HUMAN" && participant.subscriberId === humanId
  );

export const channelHasHumanShare = ({ channel, humanId }: ChannelWithHumanOptions): boolean =>
  (channel.shares ?? []).some(
    (share) => share.viewerType.trim().toUpperCase() === "HUMAN" && share.viewerId === humanId
  );

export const channelHasTeamParticipant = ({ channel, teamIds }: ChannelWithTeamsOptions): boolean =>
  (channel.participants ?? []).some(
    (participant) => normalizedSubscriberType(participant) === "TEAM" && teamIds.has(participant.subscriberId)
  );
