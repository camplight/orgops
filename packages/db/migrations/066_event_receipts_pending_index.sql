-- Pending receipts are a tiny fraction of event_receipts, which is dominated
-- by DELIVERED rows. A partial covering index keeps the B-tree small, gives
-- the planner an accurate count of PENDING work, and lets runner polls read
-- event_id and retry_at without touching the event_receipts table.
CREATE INDEX IF NOT EXISTS idx_event_receipts_agent_pending
  ON event_receipts (agent_name, retry_at, event_id)
  WHERE status = 'PENDING';

DROP INDEX IF EXISTS idx_event_receipts_agent_pending_retry;
