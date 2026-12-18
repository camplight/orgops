-- Unfiltered event polls (`GET /api/events?after=<ms>&order=asc`, no channel or type) had no
-- usable index: every existing events index leads with another column, so SQLite scanned the
-- whole table and sorted it in a temp B-tree on each poll (~0.4 s at 450k events).
CREATE INDEX IF NOT EXISTS idx_events_created_at ON events (created_at);
