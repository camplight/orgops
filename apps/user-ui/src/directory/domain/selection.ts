import type { Channel } from "./types";

type FindChannelOptions = {
  readonly visibleChannels: ReadonlyArray<Channel>;
  readonly channelId: string | null;
};

type RetainedChannelOptions = {
  readonly visibleChannels: ReadonlyArray<Channel>;
  readonly currentChannelId: string | null;
};

type InitialChannelOptions = RetainedChannelOptions & {
  readonly linkedChannel: Channel | undefined;
};

export const findVisibleChannel = ({ visibleChannels, channelId }: FindChannelOptions): Channel | undefined =>
  visibleChannels.find((channel) => channel.id === channelId);

export const retainedOrFirstChannelId = ({ visibleChannels, currentChannelId }: RetainedChannelOptions): string | null => {
  const currentStillOpen =
    currentChannelId && visibleChannels.some((channel) => channel.id === currentChannelId && !channel.archivedAt);
  if (currentStillOpen) return currentChannelId;
  return visibleChannels.find((channel) => !channel.archivedAt)?.id ?? null;
};

export const initialChannelId = ({ visibleChannels, currentChannelId, linkedChannel }: InitialChannelOptions): string | null =>
  linkedChannel?.id ?? retainedOrFirstChannelId({ visibleChannels, currentChannelId });
