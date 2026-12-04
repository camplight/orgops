import { useEffect, useRef, useState } from "react";
import { apiJson, getApiHeaders } from "./api";

export type NotificationItem = {
  id: string;
  recipientType: "HUMAN" | "AGENT";
  recipientId: string;
  channelId: string;
  channelName?: string | null;
  eventId: string;
  reason: string;
  preview?: string | null;
  source?: string | null;
  createdAt: number;
  readAt?: number | null;
};

export type NotifyMode = "ALL" | "TARGETED" | "MUTED";

type NotificationsBellProps = {
  authenticated: boolean;
  activeChannelId: string | null;
  refreshSignal: number;
  onSelectNotification: (item: NotificationItem) => void;
};

function formatNotificationReason(reason: string): string {
  switch (reason) {
    case "MENTION":
      return "Mention";
    case "TARGETED":
      return "Targeted";
    case "REPLY":
      return "Reply";
    case "DIRECT":
      return "Direct";
    case "CHANNEL_ALL":
      return "Channel";
    default:
      return reason;
  }
}

function formatShortTime(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function NotificationsBell({
  authenticated,
  activeChannelId,
  refreshSignal,
  onSelectNotification,
}: NotificationsBellProps) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"unread" | "read" | "all">("unread");
  const [unreadCount, setUnreadCount] = useState(0);
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [channelNotifyMode, setChannelNotifyMode] = useState<NotifyMode | null>(null);
  const [savingMode, setSavingMode] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  async function loadNotifications(nextTab = tab) {
    if (!authenticated) return;
    setLoading(true);
    try {
      const data = await apiJson<{ unreadCount: number; items: NotificationItem[] }>(
        `/api/notifications?status=${nextTab}&limit=50`,
      );
      setUnreadCount(data.unreadCount ?? 0);
      setItems(Array.isArray(data.items) ? data.items : []);
    } catch {
      // Ignore transient errors.
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!authenticated) {
      setUnreadCount(0);
      setItems([]);
      return;
    }
    void loadNotifications(tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authenticated, tab, refreshSignal]);

  useEffect(() => {
    if (!authenticated || !activeChannelId) {
      setChannelNotifyMode(null);
      return;
    }
    apiJson<{ notifyMode: NotifyMode }>(
      `/api/channels/${encodeURIComponent(activeChannelId)}/notification-settings`,
    )
      .then((res) => setChannelNotifyMode(res.notifyMode))
      .catch(() => setChannelNotifyMode(null));
  }, [authenticated, activeChannelId]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  async function markRead(id: string) {
    await apiJson(`/api/notifications/${encodeURIComponent(id)}/read`, {
      method: "POST",
      headers: getApiHeaders(),
    });
    await loadNotifications(tab);
  }

  async function markAllRead() {
    await apiJson("/api/notifications/read-all", {
      method: "POST",
      headers: getApiHeaders(),
      body: JSON.stringify({}),
    });
    await loadNotifications(tab);
  }

  async function updateChannelNotifyMode(nextMode: NotifyMode) {
    if (!activeChannelId) return;
    setSavingMode(true);
    try {
      await apiJson(
        `/api/channels/${encodeURIComponent(activeChannelId)}/notification-settings`,
        {
          method: "PATCH",
          headers: getApiHeaders(),
          body: JSON.stringify({ notifyMode: nextMode }),
        },
      );
      setChannelNotifyMode(nextMode);
    } catch {
      // Ignore transient errors.
    } finally {
      setSavingMode(false);
    }
  }

  return (
    <div className="notifications-bell-wrap" ref={containerRef}>
      <button
        type="button"
        className={`notifications-bell-button secondary${open ? " active" : ""}`}
        aria-label={`Notifications${unreadCount > 0 ? ` (${unreadCount} unread)` : ""}`}
        aria-expanded={open}
        title="Notifications"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) void loadNotifications(tab);
        }}
      >
        <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true">
          <path
            d="M10 2.5a4.5 4.5 0 0 0-4.5 4.5v2.7c0 .7-.3 1.4-.8 1.9l-.9.9c-.3.3-.1.8.3.8h11.8c.4 0 .6-.5.3-.8l-.9-.9c-.5-.5-.8-1.2-.8-1.9V7A4.5 4.5 0 0 0 10 2.5Zm-1.8 12.8a1.9 1.9 0 0 0 3.6 0"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        {unreadCount > 0 ? (
          <span className="notifications-badge">{unreadCount > 99 ? "99+" : unreadCount}</span>
        ) : null}
      </button>

      {open ? (
        <div className="notifications-popover" role="dialog" aria-label="Notifications">
          <div className="notifications-popover-head">
            <strong>Notifications</strong>
            <div className="notifications-tabs" role="tablist">
              {(["unread", "read", "all"] as const).map((nextTab) => (
                <button
                  key={nextTab}
                  type="button"
                  role="tab"
                  aria-selected={tab === nextTab}
                  className={tab === nextTab ? "is-active" : ""}
                  onClick={() => setTab(nextTab)}
                >
                  {nextTab === "unread" ? `Unread (${unreadCount})` : nextTab === "read" ? "Read" : "All"}
                </button>
              ))}
            </div>
            {unreadCount > 0 ? (
              <button
                type="button"
                className="notifications-mark-all"
                onClick={() => void markAllRead()}
              >
                Mark all read
              </button>
            ) : null}
          </div>

          {activeChannelId && channelNotifyMode ? (
            <div className="notifications-channel-pref">
              <span>This channel:</span>
              <select
                aria-label="Channel notification mode"
                disabled={savingMode}
                value={channelNotifyMode}
                onChange={(event) => void updateChannelNotifyMode(event.target.value as NotifyMode)}
              >
                <option value="ALL">All messages</option>
                <option value="TARGETED">Mentions & replies</option>
                <option value="MUTED">Muted</option>
              </select>
            </div>
          ) : null}

          <div className="notifications-list">
            {loading && items.length === 0 ? (
              <p className="notifications-empty">Loading notifications...</p>
            ) : items.length === 0 ? (
              <p className="notifications-empty">
                {tab === "unread" ? "You're all caught up." : "No notifications yet."}
              </p>
            ) : (
              items.map((item) => (
                <article
                  key={item.id}
                  className={`notification-row${item.readAt ? " is-read" : " is-unread"}`}
                >
                  <button
                    type="button"
                    className="notification-row-main"
                    onClick={() => {
                      if (!item.readAt) void markRead(item.id);
                      onSelectNotification(item);
                      setOpen(false);
                    }}
                  >
                    <div className="notification-row-meta">
                      <strong>#{item.channelName || item.channelId}</strong>
                      <span className="notification-reason">{formatNotificationReason(item.reason)}</span>
                      <time>{formatShortTime(item.createdAt)}</time>
                    </div>
                    <div className="notification-row-source">{item.source || "system"}</div>
                    <p className="notification-row-preview">{item.preview || "New event"}</p>
                  </button>
                  {!item.readAt ? (
                    <button
                      type="button"
                      className="notification-read-btn"
                      title="Mark as read"
                      onClick={() => void markRead(item.id)}
                    >
                      Done
                    </button>
                  ) : null}
                </article>
              ))
            )}
          </div>
        </div>
      ) : null}
    </div>
  );
}
