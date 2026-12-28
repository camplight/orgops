ALTER TABLE cross_channel_memory_full
  ADD COLUMN channel_watermarks_json TEXT NOT NULL DEFAULT '{}';

ALTER TABLE cross_channel_memory_full
  ADD COLUMN pending_delta_text TEXT NOT NULL DEFAULT '';

ALTER TABLE cross_channel_memory_full
  ADD COLUMN pending_watermarks_json TEXT NOT NULL DEFAULT '{}';
