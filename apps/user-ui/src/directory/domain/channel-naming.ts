import {
  isDirectChannel,
  isLifecycleChannel,
  lifecycleAgentName,
  normalizedSubscriberType
} from "./channel-kind";
import type { Agent, Channel, ChannelParticipant, ChannelShare } from "./types";

type ParticipantNameOptions = {
  readonly participant: ChannelParticipant;
  readonly currentUsername?: string;
};

type ChannelNameOptions = {
  readonly channel?: Channel | null;
  readonly currentUsername?: string;
};

type ParticipantStatusOptions = {
  readonly participant: ChannelParticipant;
  readonly agents: ReadonlyArray<Agent>;
};

export const participantDisplayName = ({ participant, currentUsername }: ParticipantNameOptions): string => {
  const isCurrentHuman =
    normalizedSubscriberType(participant) === "HUMAN" &&
    currentUsername &&
    participant.subscriberId === currentUsername;
  if (isCurrentHuman) return "you";
  return participant.subscriberId || participant.subscriberType || "participant";
};

export const channelDisplayName = ({ channel, currentUsername }: ChannelNameOptions): string => {
  if (!channel) return "Select a channel";
  if (isLifecycleChannel(channel)) return lifecycleAgentName(channel);
  if (!isDirectChannel(channel)) return channel.name;

  const participants = channel.participants ?? [];
  const otherParticipants = participants.filter(
    (participant) => normalizedSubscriberType(participant) !== "HUMAN" || participant.subscriberId !== currentUsername
  );
  const names = (otherParticipants.length > 0 ? otherParticipants : participants).map((participant) =>
    participantDisplayName({ participant, currentUsername })
  );

  if (channel.kind?.toUpperCase() === "HUMAN_AGENT_DM" && names[0]) return names[0];
  if (names.length > 0) return `Direct: ${names.join(", ")}`;
  return channel.name;
};

export const channelLabel = ({ channel, currentUsername }: ChannelNameOptions): string => {
  if (!channel) return "Select a channel";
  return isDirectChannel(channel) || isLifecycleChannel(channel)
    ? channelDisplayName({ channel, currentUsername })
    : `# ${channel.name}`;
};

export const participantName = (participant: ChannelParticipant): string =>
  participant.subscriberId || participant.subscriberType || "Participant";

export const participantType = (participant: ChannelParticipant): string => {
  const type = normalizedSubscriberType(participant);
  if (type === "HUMAN") return "Human";
  if (type === "AGENT") return "Agent";
  return participant.subscriberType || "Participant";
};

export const shareTypeLabel = (share: ChannelShare): string => {
  const type = share.viewerType.trim().toUpperCase();
  if (type === "HUMAN") return "Shared human viewer";
  if (type === "AGENT") return "Shared agent viewer";
  return "Shared viewer";
};

export const participantAgentStatus = ({ participant, agents }: ParticipantStatusOptions): "running" | "off" | null => {
  if (normalizedSubscriberType(participant) !== "AGENT") return null;
  const agent = agents.find((candidate) => candidate.name === participant.subscriberId);
  return agent?.runtimeState === "RUNNING" ? "running" : "off";
};
