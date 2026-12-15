import type { ChannelGroupId } from "../domain/channel-groups";
import type { Agent, Channel, Human, Team } from "../domain/types";
import type { Directory } from "../ports/directory-gateway";

export type DirectoryState = {
  readonly channels: ReadonlyArray<Channel>;
  readonly agents: ReadonlyArray<Agent>;
  readonly teams: ReadonlyArray<Team>;
  readonly humans: ReadonlyArray<Human>;
  readonly activeChannelId: string | null;
  readonly collapsedGroups: Readonly<Record<ChannelGroupId, boolean>>;
  readonly query: string;
  readonly showArchived: boolean;
  readonly mobileSidebarOpen: boolean;
};

export type DirectoryAction =
  | {
      readonly type: "directory-loaded";
      readonly directory: Directory;
      readonly activeChannelId: string | null;
      readonly revealArchived: boolean;
    }
  | {
      readonly type: "channels-refreshed";
      readonly channels: ReadonlyArray<Channel>;
      readonly activeChannelId: string | null;
    }
  | { readonly type: "channel-selected"; readonly channelId: string | null }
  | { readonly type: "navigated"; readonly channelId: string | null; readonly revealArchived: boolean }
  | { readonly type: "query-changed"; readonly query: string }
  | { readonly type: "group-toggled"; readonly groupId: ChannelGroupId }
  | { readonly type: "group-expanded"; readonly groupId: ChannelGroupId }
  | { readonly type: "archived-toggled" }
  | { readonly type: "archived-revealed" }
  | { readonly type: "mobile-sidebar-opened" }
  | { readonly type: "mobile-sidebar-closed" }
  | { readonly type: "signed-out" };

export const INITIAL_DIRECTORY_STATE: DirectoryState = {
  channels: [],
  agents: [],
  teams: [],
  humans: [],
  activeChannelId: null,
  collapsedGroups: { channels: false, direct: false, shared: false },
  query: "",
  showArchived: false,
  mobileSidebarOpen: false,
};

export const directoryReducer = (state: DirectoryState, action: DirectoryAction): DirectoryState => {
  switch (action.type) {
    case "directory-loaded":
      return {
        ...state,
        ...action.directory,
        activeChannelId: action.activeChannelId,
        showArchived: state.showArchived || action.revealArchived,
        mobileSidebarOpen: false,
      };
    case "channels-refreshed":
      return {
        ...state,
        channels: action.channels,
        activeChannelId: action.activeChannelId,
        mobileSidebarOpen: false,
      };
    case "channel-selected":
      return { ...state, activeChannelId: action.channelId, mobileSidebarOpen: false };
    case "navigated":
      return {
        ...state,
        activeChannelId: action.channelId,
        showArchived: state.showArchived || action.revealArchived,
      };
    case "query-changed":
      return { ...state, query: action.query };
    case "group-toggled":
      return {
        ...state,
        collapsedGroups: { ...state.collapsedGroups, [action.groupId]: !state.collapsedGroups[action.groupId] },
      };
    case "group-expanded":
      return { ...state, collapsedGroups: { ...state.collapsedGroups, [action.groupId]: false } };
    case "archived-toggled":
      return { ...state, showArchived: !state.showArchived };
    case "archived-revealed":
      return { ...state, showArchived: true };
    case "mobile-sidebar-opened":
      return { ...state, mobileSidebarOpen: true };
    case "mobile-sidebar-closed":
      return { ...state, mobileSidebarOpen: false };
    case "signed-out":
      return {
        ...state,
        channels: [],
        agents: [],
        teams: [],
        activeChannelId: null,
        query: "",
        showArchived: false,
      };
  }
};
