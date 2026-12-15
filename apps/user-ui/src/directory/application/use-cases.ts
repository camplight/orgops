import type { Result } from "../../shared/domain/result";
import { findVisibleChannel, initialChannelId, retainedOrFirstChannelId } from "../domain/selection";
import { visibleAgentsOf, visibleChannelsOf } from "../domain/visibility";
import type { Agent, Channel, DirectoryViewer } from "../domain/types";
import type { Directory, DirectoryGateway } from "../ports/directory-gateway";
import type { LocationPort } from "../ports/location-port";

export type DirectoryPorts = {
  readonly directory: DirectoryGateway;
  readonly location: LocationPort;
};

export type ViewerIdentity = {
  readonly id: string | null;
  readonly username: string;
};

type WithPorts = {
  readonly ports: DirectoryPorts;
};

type LoadShellOptions = WithPorts & {
  readonly viewer: ViewerIdentity;
  readonly currentChannelId: string | null;
};

type ReloadChannelsOptions = WithPorts & {
  readonly viewer: DirectoryViewer;
  readonly currentChannelId: string | null;
  readonly requestedChannelId: string | null | undefined;
};

export type ShellLoad = {
  readonly directory: Directory;
  readonly activeChannelId: string | null;
  readonly revealArchived: boolean;
  readonly visibleAgents: ReadonlyArray<Agent>;
  readonly claimFailure: string | null;
};

export type ReloadedChannels = {
  readonly channels: ReadonlyArray<Channel>;
  readonly activeChannelId: string | null;
};

type ShareClaim = {
  readonly claimedChannelId: string | null;
  readonly failure: string | null;
};

const NO_CLAIM: ShareClaim = { claimedChannelId: null, failure: null };

const claimPendingShare = async ({ ports }: WithPorts): Promise<ShareClaim> => {
  const token = ports.location.pendingShareToken();
  if (!token) return NO_CLAIM;
  const claim = await ports.directory.claimShareLink(token);
  if (claim.success) {
    ports.location.consumeShareToken(claim.data.channelId);
    return { claimedChannelId: claim.data.channelId, failure: null };
  }
  ports.location.consumeShareToken(ports.location.linkedChannelId());
  return { claimedChannelId: null, failure: claim.error.message ?? "Unable to claim shared channel link" };
};

export const loadShell = async ({ ports, viewer, currentChannelId }: LoadShellOptions): Promise<Result<ShellLoad, string>> => {
  const claim = await claimPendingShare({ ports });
  const loaded = await ports.directory.loadDirectory();
  if (!loaded.success) return { success: false, error: loaded.error.message ?? "Unable to load OrgOps" };

  const directory = loaded.data;
  const viewerScope: DirectoryViewer = { ...viewer, teamIds: new Set(directory.teams.map((team) => team.id)) };
  const visibleChannels = visibleChannelsOf({ channels: directory.channels, viewer: viewerScope });
  const linkedChannel = findVisibleChannel({
    visibleChannels,
    channelId: claim.claimedChannelId ?? ports.location.linkedChannelId(),
  });
  return {
    success: true,
    data: {
      directory,
      activeChannelId: initialChannelId({ visibleChannels, currentChannelId, linkedChannel }),
      revealArchived: Boolean(linkedChannel?.archivedAt),
      visibleAgents: visibleAgentsOf({ agents: directory.agents, visibleChannels, viewer: viewerScope }),
      claimFailure: claim.failure,
    },
  };
};

export const reloadChannels = async ({
  ports,
  viewer,
  currentChannelId,
  requestedChannelId,
}: ReloadChannelsOptions): Promise<Result<ReloadedChannels, string>> => {
  const loaded = await ports.directory.loadChannels();
  if (!loaded.success) return { success: false, error: loaded.error.message ?? "Unable to load channels" };

  const channels = loaded.data;
  const activeChannelId =
    requestedChannelId !== undefined
      ? requestedChannelId
      : retainedOrFirstChannelId({ visibleChannels: visibleChannelsOf({ channels, viewer }), currentChannelId });
  return { success: true, data: { channels, activeChannelId } };
};
