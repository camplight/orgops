-- Runners read each agent's latest agent.context.* boundary per channel by
-- (channel_id, source). Without this index SQLite walked the channel's whole
-- history through idx_events_channel, reading every row's payload to reach
-- `source`.
CREATE INDEX IF NOT EXISTS idx_events_channel_source
  ON events (channel_id, source, created_at);
