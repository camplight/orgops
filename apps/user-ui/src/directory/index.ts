export type { Agent, Channel, ChannelParticipant, ChannelShare, DirectoryViewer, Human, Team } from "./domain/types";
export {
  CHANNEL_GROUPS,
  type ChannelGroup,
  type ChannelGroupId,
  filterChannelsByQuery,
  groupChannels,
  normalizedChannelQuery
} from "./domain/channel-groups";
export { isDirectChannel, isLifecycleChannel, normalizedSubscriberType } from "./domain/channel-kind";
export {
  channelDisplayName,
  channelLabel,
  participantAgentStatus,
  participantName,
  participantType,
  shareTypeLabel
} from "./domain/channel-naming";
export { findVisibleChannel, initialChannelId, retainedOrFirstChannelId } from "./domain/selection";
export {
  agentVisibleToViewer,
  canManageChannel,
  channelVisibleToViewer,
  visibleAgentsOf,
  visibleChannelAgentNamesOf,
  visibleChannelsOf
} from "./domain/visibility";
export type { ClaimedShareLink, Directory, DirectoryGateway } from "./ports/directory-gateway";
export type { LocationPort } from "./ports/location-port";
export { useDirectory } from "./ui/use-directory";
export type { DirectoryView, ShellLoaded } from "./ui/use-directory";
export { Sidebar } from "./ui/sidebar";
