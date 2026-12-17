ALTER TABLE channels ADD COLUMN parent_channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL;
ALTER TABLE channels ADD COLUMN fork_event_id TEXT REFERENCES events(id) ON DELETE SET NULL;
ALTER TABLE channels ADD COLUMN fork_kind TEXT CHECK (fork_kind IN ('fork', 'split', 'thread'));
ALTER TABLE channels ADD COLUMN thread_ts TEXT;

CREATE INDEX idx_channels_parent ON channels(parent_channel_id);
CREATE INDEX idx_channels_fork_event ON channels(fork_event_id);
CREATE UNIQUE INDEX uidx_channels_parent_thread ON channels(parent_channel_id, thread_ts)
  WHERE thread_ts IS NOT NULL;
