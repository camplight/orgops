CREATE TABLE IF NOT EXISTS human_sidebar_folders (
  id TEXT PRIMARY KEY,
  human_id TEXT NOT NULL REFERENCES humans(id) ON DELETE CASCADE,
  parent_folder_id TEXT REFERENCES human_sidebar_folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  collapsed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_human_sidebar_folders_human
  ON human_sidebar_folders(human_id, parent_folder_id, sort_order);

CREATE TABLE IF NOT EXISTS human_sidebar_folder_channels (
  human_id TEXT NOT NULL REFERENCES humans(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  folder_id TEXT NOT NULL REFERENCES human_sidebar_folders(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (human_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_human_sidebar_folder_channels_folder
  ON human_sidebar_folder_channels(human_id, folder_id, sort_order);

CREATE TABLE IF NOT EXISTS human_sidebar_preferences (
  human_id TEXT PRIMARY KEY REFERENCES humans(id) ON DELETE CASCADE,
  group_order_json TEXT NOT NULL DEFAULT '["pinned","recents","folders","direct","channels","shared"]',
  collapsed_groups_json TEXT NOT NULL DEFAULT '{}',
  pinned_channel_ids_json TEXT NOT NULL DEFAULT '[]',
  recent_channel_ids_json TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
