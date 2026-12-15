import { useEffect, useMemo, useReducer, useRef } from "react";
import { usePorts } from "../../app/ports-context";
import {
  directoryReducer,
  INITIAL_DIRECTORY_STATE,
} from "../application/directory-state";
import { loadShell, reloadChannels } from "../application/use-cases";
import { filterChannelsByQuery, groupChannels, normalizedChannelQuery, type ChannelGroupId } from "../domain/channel-groups";
import { findVisibleChannel } from "../domain/selection";
import type { Agent, Channel, DirectoryViewer } from "../domain/types";
import { channelVisibleToViewer, visibleAgentsOf, visibleChannelsOf } from "../domain/visibility";

type UseDirectoryOptions = {
  readonly sessionReady: boolean;
  readonly userId: string | null;
  readonly username: string;
};

type SelectChannelOptions = {
  readonly replace?: boolean;
};

export type ShellLoaded = {
  readonly visibleAgents: ReadonlyArray<Agent>;
  readonly claimFailure: string | null;
};

type LiveDirectory = {
  readonly channels: ReadonlyArray<Channel>;
  readonly viewer: DirectoryViewer;
};

export const useDirectory = ({ sessionReady, userId, username }: UseDirectoryOptions) => {
  const ports = usePorts();
  const [state, dispatch] = useReducer(directoryReducer, INITIAL_DIRECTORY_STATE);

  const viewerTeamIds = useMemo(() => new Set(state.teams.map((team) => team.id)), [state.teams]);
  const viewer = useMemo<DirectoryViewer>(
    () => ({ id: userId, username, teamIds: viewerTeamIds }),
    [userId, username, viewerTeamIds]
  );
  const activeChannel = useMemo(
    () => state.channels.find((channel) => channel.id === state.activeChannelId) ?? null,
    [state.activeChannelId, state.channels]
  );
  const visibleChannels = useMemo(
    () => visibleChannelsOf({ channels: state.channels, viewer }),
    [state.channels, viewer]
  );
  const activeChannels = useMemo(() => visibleChannels.filter((channel) => !channel.archivedAt), [visibleChannels]);
  const archivedChannels = useMemo(
    () => visibleChannels.filter((channel) => Boolean(channel.archivedAt)),
    [visibleChannels]
  );
  const visibleAgents = useMemo(
    () => visibleAgentsOf({ agents: state.agents, visibleChannels, viewer }),
    [state.agents, visibleChannels, viewer]
  );
  const filteredChannels = useMemo(
    () => filterChannelsByQuery({ channels: activeChannels, query: state.query, username }),
    [activeChannels, state.query, username]
  );
  const filteredArchivedChannels = useMemo(
    () => filterChannelsByQuery({ channels: archivedChannels, query: state.query, username }),
    [archivedChannels, state.query, username]
  );
  const groupedChannels = useMemo(
    () => groupChannels({ channels: filteredChannels, username }),
    [filteredChannels, username]
  );

  const liveDirectoryRef = useRef<LiveDirectory>({ channels: state.channels, viewer });
  useEffect(() => {
    liveDirectoryRef.current = { channels: state.channels, viewer };
  }, [state.channels, viewer]);

  useEffect(() => {
    if (!sessionReady) return;
    return ports.location.onNavigation(() => {
      const linkedChannel = findVisibleChannel({
        visibleChannels,
        channelId: ports.location.linkedChannelId(),
      });
      dispatch({
        type: "navigated",
        channelId: linkedChannel?.id ?? null,
        revealArchived: Boolean(linkedChannel?.archivedAt),
      });
    });
  }, [ports.location, sessionReady, visibleChannels]);

  const selectChannel = (channelId: string | null, options?: SelectChannelOptions) => {
    dispatch({ type: "channel-selected", channelId });
    ports.location.showChannel({ channelId, replace: Boolean(options?.replace) });
  };

  const loadDirectoryShell = async (): Promise<ShellLoaded> => {
    const result = await loadShell({
      ports,
      viewer: { id: userId, username },
      currentChannelId: state.activeChannelId,
    });
    if (!result.success) throw new Error(result.error);
    const { directory, activeChannelId, revealArchived, visibleAgents: loadedVisibleAgents, claimFailure } = result.data;
    dispatch({ type: "directory-loaded", directory, activeChannelId, revealArchived });
    ports.location.showChannel({ channelId: activeChannelId, replace: true });
    return { visibleAgents: loadedVisibleAgents, claimFailure };
  };

  const refreshChannels = async (requestedChannelId?: string | null): Promise<ReadonlyArray<Channel>> => {
    const result = await reloadChannels({
      ports,
      viewer,
      currentChannelId: state.activeChannelId,
      requestedChannelId,
    });
    if (!result.success) throw new Error(result.error);
    const { channels, activeChannelId } = result.data;
    dispatch({ type: "channels-refreshed", channels, activeChannelId });
    ports.location.showChannel({ channelId: activeChannelId, replace: true });
    return channels;
  };

  const visibleChannelNow = (channelId: string): Channel | null => {
    const { channels, viewer: liveViewer } = liveDirectoryRef.current;
    const channel = channels.find((candidate) => candidate.id === channelId);
    return channel && channelVisibleToViewer({ channel, viewer: liveViewer }) ? channel : null;
  };

  return {
    channels: state.channels,
    agents: state.agents,
    humans: state.humans,
    teams: state.teams,
    activeChannelId: state.activeChannelId,
    activeChannel,
    visibleChannels,
    visibleAgents,
    filteredChannels,
    filteredArchivedChannels,
    groupedChannels,
    collapsedGroups: state.collapsedGroups,
    query: state.query,
    isSearching: Boolean(normalizedChannelQuery(state.query)),
    showArchived: state.showArchived,
    mobileSidebarOpen: state.mobileSidebarOpen,
    selectChannel,
    loadShell: loadDirectoryShell,
    refreshChannels,
    visibleChannelNow,
    changeQuery: (query: string) => dispatch({ type: "query-changed", query }),
    toggleGroup: (groupId: ChannelGroupId) => dispatch({ type: "group-toggled", groupId }),
    expandGroup: (groupId: ChannelGroupId) => dispatch({ type: "group-expanded", groupId }),
    toggleArchived: () => dispatch({ type: "archived-toggled" }),
    revealArchived: () => dispatch({ type: "archived-revealed" }),
    openMobileSidebar: () => dispatch({ type: "mobile-sidebar-opened" }),
    closeMobileSidebar: () => dispatch({ type: "mobile-sidebar-closed" }),
    resetForSignOut: () => {
      dispatch({ type: "signed-out" });
      ports.location.showChannel({ channelId: null, replace: true });
    },
  };
};

export type DirectoryView = ReturnType<typeof useDirectory>;
