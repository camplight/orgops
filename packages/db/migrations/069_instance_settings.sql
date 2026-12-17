CREATE TABLE IF NOT EXISTS instance_branding_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  app_name TEXT NOT NULL DEFAULT 'OrgOps',
  subtitle TEXT NOT NULL DEFAULT 'User workspace',
  primary_color TEXT NOT NULL DEFAULT '#2563eb',
  accent_color TEXT NOT NULL DEFAULT '#0ea5e9',
  topbar_bg_color TEXT NOT NULL DEFAULT '',
  topbar_text_color TEXT NOT NULL DEFAULT '',
  sidebar_bg_color TEXT NOT NULL DEFAULT '',
  icon_url TEXT NOT NULL DEFAULT '',
  icon_data_url TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS error_escalation_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  enabled INTEGER NOT NULL DEFAULT 0,
  target_agent_name TEXT NOT NULL DEFAULT 'system',
  target_channel_id TEXT,
  escalate_turn_failed INTEGER NOT NULL DEFAULT 1,
  escalate_deadlettered INTEGER NOT NULL DEFAULT 1,
  cooldown_ms INTEGER NOT NULL DEFAULT 300000,
  updated_at INTEGER NOT NULL
);
