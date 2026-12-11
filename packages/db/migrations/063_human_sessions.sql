CREATE TABLE IF NOT EXISTS human_sessions (
  token_hash TEXT PRIMARY KEY,
  human_id TEXT NOT NULL REFERENCES humans(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  human_role TEXT NOT NULL DEFAULT 'MEMBER',
  must_change_password INTEGER NOT NULL DEFAULT 0,
  google INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_human_sessions_human ON human_sessions (human_id);
CREATE INDEX IF NOT EXISTS idx_human_sessions_expires_at ON human_sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_human_sessions_last_seen_at ON human_sessions (last_seen_at);
