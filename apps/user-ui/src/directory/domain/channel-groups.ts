import {
  channelHasHumanParticipant,
  channelHasHumanShare,
  isDirectChannel,
  isHumanAgentDirectChannel
} from "./channel-kind";
import { channelDisplayName } from "./channel-naming";
import type { Channel } from "./types";

export const CHANNEL_GROUPS = [
  { id: "direct", label: "Direct messages" },
  { id: "channels", label: "Channels" },
  { id: "shared", label: "Shared channels" }
] as const;

export type ChannelGroupId = (typeof CHANNEL_GROUPS)[number]["id"];

export type ChannelGroup = {
  readonly id: ChannelGroupId;
  readonly label: string;
  readonly channels: ReadonlyArray<Channel>;
};

type ChannelUserOptions = {
  readonly channel: Channel;
  readonly username: string;
};

type FilterChannelsOptions = {
  readonly channels: ReadonlyArray<Channel>;
  readonly query: string;
  readonly username: string;
};

type GroupChannelsOptions = {
  readonly channels: ReadonlyArray<Channel>;
  readonly username: string;
};

type GroupMembershipOptions = ChannelUserOptions & {
  readonly groupId: ChannelGroupId;
};

export const normalizedChannelQuery = (query: string): string => query.trim().toLowerCase();

export const channelGroupId = (channel: Channel): ChannelGroupId => (isDirectChannel(channel) ? "direct" : "channels");

export const isSharedChannelForUser = ({ channel, username }: ChannelUserOptions): boolean =>
  Boolean(username && channelHasHumanShare({ channel, humanId: username }));

const channelMatchesQuery = ({ channel, query, username }: ChannelUserOptions & { readonly query: string }): boolean => {
  const displayName = channelDisplayName({ channel, currentUsername: username }).toLowerCase();
  return channel.name.toLowerCase().includes(query) || displayName.includes(query);
};

export const filterChannelsByQuery = ({ channels, query, username }: FilterChannelsOptions): ReadonlyArray<Channel> => {
  const normalizedQuery = normalizedChannelQuery(query);
  if (!normalizedQuery) return channels;
  return channels.filter((channel) => channelMatchesQuery({ channel, query: normalizedQuery, username }));
};

const belongsToGroup = ({ channel, username, groupId }: GroupMembershipOptions): boolean => {
  const shared = isSharedChannelForUser({ channel, username });
  if (groupId === "shared") return shared;
  if (groupId === "direct") {
    return (
      !shared &&
      Boolean(username) &&
      channelGroupId(channel) === "direct" &&
      isHumanAgentDirectChannel(channel) &&
      channelHasHumanParticipant({ channel, humanId: username })
    );
  }
  return !shared && channelGroupId(channel) === "channels";
};

export const groupChannels = ({ channels, username }: GroupChannelsOptions): ReadonlyArray<ChannelGroup> =>
  CHANNEL_GROUPS.map((group) => ({
    ...group,
    channels: channels.filter((channel) => belongsToGroup({ channel, username, groupId: group.id }))
  })).filter((group) => group.channels.length > 0);
