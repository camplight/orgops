-- Include agent.lifecycle.restarted in the durable restart-boundary index.
DROP INDEX IF EXISTS idx_events_lifecycle;
CREATE INDEX IF NOT EXISTS idx_events_lifecycle
ON events(type, source, created_at)
WHERE type IN ('agent.lifecycle.started', 'agent.lifecycle.restarted', 'wrapper.lifecycle.started');
