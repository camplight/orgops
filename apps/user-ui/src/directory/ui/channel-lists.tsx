import { channelLabel } from "../domain/channel-naming";
import type { Channel } from "../domain/types";
import type { DirectoryView } from "./use-directory";

type UnreadCounts = Readonly<Record<string, number>>;

type ChannelListProps = {
  readonly directory: DirectoryView;
  readonly username: string;
  readonly unreadCounts: UnreadCounts;
};

type ChannelButtonProps = {
  readonly channel: Channel;
  readonly directory: DirectoryView;
  readonly username: string;
  readonly unreadCount?: number;
};

const ChannelButton = ({ channel, directory, username, unreadCount }: ChannelButtonProps) => (
  <button
    className={channel.id === directory.activeChannelId ? "active" : undefined}
    onClick={() => directory.selectChannel(channel.id)}
  >
    <span>{channelLabel({ channel, currentUsername: username })}</span>
    {unreadCount ? <em>{unreadCount}</em> : null}
  </button>
);

const ChannelGroups = ({ directory, username, unreadCounts }: ChannelListProps) => (
  <>
    {directory.groupedChannels.map((group) => {
      const isCollapsed = !directory.isSearching && directory.collapsedGroups[group.id];
      return (
        <section className="channel-group" key={group.id}>
          <button
            type="button"
            className="channel-group-toggle"
            aria-expanded={!isCollapsed}
            onClick={() => directory.toggleGroup(group.id)}
          >
            <span>{group.label}</span>
            <em>{group.channels.length}</em>
            <strong>{isCollapsed ? "+" : "-"}</strong>
          </button>

          {!isCollapsed ? (
            <div className="channel-group-items">
              {group.channels.map((channel) => (
                <ChannelButton
                  key={channel.id}
                  channel={channel}
                  directory={directory}
                  username={username}
                  unreadCount={unreadCounts[channel.id]}
                />
              ))}
            </div>
          ) : null}
        </section>
      );
    })}
  </>
);

const ArchivedChannels = ({ directory, username }: Omit<ChannelListProps, "unreadCounts">) => {
  if (directory.filteredArchivedChannels.length === 0) return null;
  const expanded = directory.isSearching || directory.showArchived;
  return (
    <section className="channel-group">
      <button
        type="button"
        className="channel-group-toggle"
        aria-expanded={expanded}
        onClick={directory.toggleArchived}
      >
        <span>Archived</span>
        <em>{directory.filteredArchivedChannels.length}</em>
        <strong>{expanded ? "-" : "+"}</strong>
      </button>

      {expanded ? (
        <div className="channel-group-items archived-channel-items">
          {directory.filteredArchivedChannels.map((channel) => (
            <ChannelButton key={channel.id} channel={channel} directory={directory} username={username} />
          ))}
        </div>
      ) : null}
    </section>
  );
};

type NoMatchesProps = {
  readonly directory: DirectoryView;
  readonly loading: boolean;
};

const NoMatchingChannels = ({ directory, loading }: NoMatchesProps) => {
  const query = directory.query.trim();
  const nothingMatches = directory.filteredChannels.length === 0 && directory.filteredArchivedChannels.length === 0;
  if (loading || !query || !nothingMatches) return null;
  return <p className="channel-empty">No channels match "{query}".</p>;
};

type ChannelListsProps = ChannelListProps & {
  readonly loading: boolean;
};

export const ChannelLists = ({ directory, username, unreadCounts, loading }: ChannelListsProps) => (
  <div className="channel-list">
    <ChannelGroups directory={directory} username={username} unreadCounts={unreadCounts} />
    <ArchivedChannels directory={directory} username={username} />
    <NoMatchingChannels directory={directory} loading={loading} />
  </div>
);
