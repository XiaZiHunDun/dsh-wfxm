CREATE TABLE IF NOT EXISTS watch_subscriptions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  interval_minutes INTEGER NOT NULL,
  thread_id TEXT,
  last_checked_at TEXT,
  last_changed_at TEXT,
  last_hash TEXT,
  last_content TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_watch_checked
  ON watch_subscriptions(last_checked_at);
