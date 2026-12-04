CREATE INDEX IF NOT EXISTS idx_events_type_created_at
  ON events (type, created_at);

CREATE INDEX IF NOT EXISTS idx_events_prompt_agent
  ON events (type, json_extract(payload_json, '$.agentName'), created_at)
  WHERE type = 'telemetry.prompt.composed';
