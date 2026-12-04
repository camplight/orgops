CREATE TABLE IF NOT EXISTS marketplace_catalogs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by_human_id TEXT,
  created_at INTEGER NOT NULL,
  last_synced_at INTEGER,
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS marketplace_listings (
  id TEXT PRIMARY KEY,
  agent_name TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'Community',
  tags_json TEXT NOT NULL DEFAULT '[]',
  pricing_model TEXT NOT NULL DEFAULT 'free',
  price_cents_per_turn INTEGER NOT NULL DEFAULT 0,
  monthly_price_cents INTEGER NOT NULL DEFAULT 0,
  top_up_min_cents INTEGER NOT NULL DEFAULT 500,
  currency TEXT NOT NULL DEFAULT 'usd',
  published INTEGER NOT NULL DEFAULT 1,
  created_by_human_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS marketplace_wallets (
  id TEXT PRIMARY KEY,
  buyer_key TEXT NOT NULL UNIQUE,
  buyer_email TEXT,
  stripe_customer_id TEXT,
  balance_micros INTEGER NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'usd',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS marketplace_ledger (
  id TEXT PRIMARY KEY,
  wallet_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  amount_micros INTEGER NOT NULL,
  stripe_session_id TEXT,
  listing_id TEXT,
  agent_name TEXT,
  channel_id TEXT,
  note TEXT,
  created_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_marketplace_ledger_stripe_session
  ON marketplace_ledger (stripe_session_id)
  WHERE stripe_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_marketplace_ledger_wallet_created
  ON marketplace_ledger (wallet_id, created_at DESC);

CREATE TABLE IF NOT EXISTS marketplace_hires (
  id TEXT PRIMARY KEY,
  listing_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  buyer_key TEXT NOT NULL,
  buyer_email TEXT,
  buyer_instance_url TEXT,
  invite_url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
  stripe_checkout_session_id TEXT,
  redeemed_runner_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_marketplace_hires_session
  ON marketplace_hires (stripe_checkout_session_id);
