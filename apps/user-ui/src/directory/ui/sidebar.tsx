import { ChannelLists } from "./channel-lists";
import type { DirectoryView } from "./use-directory";

type SidebarProps = {
  readonly directory: DirectoryView;
  readonly username: string;
  readonly loading: boolean;
  readonly unreadCounts: Readonly<Record<string, number>>;
  readonly onStartConversation: () => void;
  readonly onSignOut: () => void;
};

export const Sidebar = ({ directory, username, loading, unreadCounts, onStartConversation, onSignOut }: SidebarProps) => (
  <>
    <aside className={`sidebar ${directory.mobileSidebarOpen ? "sidebar-mobile-open" : ""}`}>
      <button type="button" className="sidebar-mobile-close" onClick={directory.closeMobileSidebar}>
        Close
      </button>
      <div className="brand">
        <div className="brand-mark">OO</div>
        <div>
          <strong>OrgOps</strong>
          <span>User workspace</span>
        </div>
      </div>

      <section className="sidebar-section">
        <label className="channel-search">
          <span>Search channels</span>
          <input
            value={directory.query}
            onChange={(event) => directory.changeQuery(event.target.value)}
            placeholder="Search channels..."
          />
        </label>
        <ChannelLists directory={directory} username={username} unreadCounts={unreadCounts} loading={loading} />
      </section>

      <section className="sidebar-section start-conversation">
        <button className="new-conversation-button" onClick={onStartConversation}>
          <span>New conversation</span>
          <kbd>Cmd+K</kbd>
        </button>
      </section>

      <section className="sidebar-section account-actions">
        <button className="logout-button" onClick={onSignOut}>
          Sign out {username ? `(${username})` : ""}
        </button>
      </section>
    </aside>
    {directory.mobileSidebarOpen ? (
      <button
        type="button"
        aria-label="Close navigation"
        className="sidebar-mobile-backdrop"
        onClick={directory.closeMobileSidebar}
      />
    ) : null}
  </>
);
