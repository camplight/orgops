ALTER TABLE channel_subscriptions ADD COLUMN notify_mode TEXT;

CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  recipient_type TEXT NOT NULL,
  recipient_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  preview TEXT,
  source TEXT,
  created_at INTEGER NOT NULL,
  read_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_notifications_recipient_event
  ON notifications(recipient_type, recipient_id, event_id);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_unread
  ON notifications(recipient_type, recipient_id, read_at, created_at);

CREATE INDEX IF NOT EXISTS idx_notifications_recipient_channel
  ON notifications(recipient_type, recipient_id, channel_id, created_at);
