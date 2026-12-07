CREATE TABLE IF NOT EXISTS provider_subscriptions (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  label TEXT NOT NULL,
  scope_type TEXT NOT NULL,
  scope_id TEXT,
  auth_kind TEXT NOT NULL,
  account_email TEXT,
  account_subject TEXT,
  client_id TEXT,
  ext_agent_host_id TEXT,
  granted_scopes_json TEXT NOT NULL DEFAULT '[]',
  synced_models_json TEXT NOT NULL DEFAULT '[]',
  expires_at INTEGER,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  last_refreshed_at INTEGER,
  last_verified_at INTEGER,
  last_error TEXT,
  ciphertext_b64 TEXT NOT NULL,
  created_by_human_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_provider_subscriptions_provider_scope
  ON provider_subscriptions(provider, scope_type, scope_id);
