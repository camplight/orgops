-- Live reply drafts are opt-in per agent; existing and new agents start with streaming off.
ALTER TABLE agents ADD COLUMN stream_replies INTEGER NOT NULL DEFAULT 0;
