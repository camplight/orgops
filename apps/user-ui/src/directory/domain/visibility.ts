import {
  channelHasHumanParticipant,
  channelHasHumanShare,
  channelHasTeamParticipant,
  isDirectChannel,
  isLifecycleChannel,
  normalizedSubscriberType
} from "./channel-kind";
import type { Agent, Channel, DirectoryViewer } from "./types";

type ChannelViewerOptions = {
  readonly channel: Channel;
  readonly viewer: DirectoryViewer;
};

type ChannelsViewerOptions = {
  readonly channels: ReadonlyArray<Channel>;
  readonly viewer: DirectoryViewer;
};

type AgentViewerOptions = {
  readonly agent: Agent;
  readonly visibleChannelAgentNames: ReadonlySet<string>;
  readonly viewer: DirectoryViewer;
};

type AgentsViewerOptions = {
  readonly agents: ReadonlyArray<Agent>;
  readonly visibleChannels: ReadonlyArray<Channel>;
  readonly viewer: DirectoryViewer;
};

type ManageChannelOptions = {
  readonly channel: Channel | null;
  readonly userId: string | null;
};

const isOwnedBy = (owner: string | null | undefined, userId: string | null): boolean =>
  Boolean(userId && owner === userId);

export const channelVisibleToViewer = ({ channel, viewer }: ChannelViewerOptions): boolean => {
  const isSharedToHuman = channelHasHumanShare({ channel, humanId: viewer.username });
  if (isLifecycleChannel(channel)) return false;
  if (isDirectChannel(channel)) {
    return channelHasHumanParticipant({ channel, humanId: viewer.username }) || isSharedToHuman;
  }
  if (channel.visibility !== "PRIVATE") return true;
  if (isOwnedBy(channel.ownerHumanId, viewer.id)) return true;
  if (channelHasTeamParticipant({ channel, teamIds: viewer.teamIds })) return true;
  return isSharedToHuman;
};

export const visibleChannelsOf = ({ channels, viewer }: ChannelsViewerOptions): ReadonlyArray<Channel> =>
  channels.filter((channel) => channelVisibleToViewer({ channel, viewer }));

export const visibleChannelAgentNamesOf = (visibleChannels: ReadonlyArray<Channel>): ReadonlySet<string> =>
  new Set(
    visibleChannels.flatMap((channel) =>
      (channel.participants ?? [])
        .filter((participant) => normalizedSubscriberType(participant) === "AGENT" && participant.subscriberId)
        .map((participant) => participant.subscriberId)
    )
  );

export const agentVisibleToViewer = ({ agent, visibleChannelAgentNames, viewer }: AgentViewerOptions): boolean => {
  if (agent.visibility !== "PRIVATE") return true;
  if (isOwnedBy(agent.ownerHumanId, viewer.id)) return true;
  return visibleChannelAgentNames.has(agent.name);
};

export const visibleAgentsOf = ({ agents, visibleChannels, viewer }: AgentsViewerOptions): ReadonlyArray<Agent> => {
  const visibleChannelAgentNames = visibleChannelAgentNamesOf(visibleChannels);
  return agents.filter((agent) => agentVisibleToViewer({ agent, visibleChannelAgentNames, viewer }));
};

export const canManageChannel = ({ channel, userId }: ManageChannelOptions): boolean => {
  if (!channel || isLifecycleChannel(channel)) return false;
  if (typeof channel.canManage === "boolean") return channel.canManage;
  if (channel.visibility === "PRIVATE") return isOwnedBy(channel.ownerHumanId, userId);
  return true;
};
