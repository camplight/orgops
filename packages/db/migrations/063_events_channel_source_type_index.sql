-- Per-channel lookups of one source's events of a type family, such as a
-- runner reading an agent's latest agent.context.* boundary. With `type` in
-- the key, a typePrefix range is one index seek even when the channel holds
-- thousands of that source's other events and no boundary at all.
CREATE INDEX IF NOT EXISTS idx_events_channel_source_type
  ON events (channel_id, source, type, created_at);
