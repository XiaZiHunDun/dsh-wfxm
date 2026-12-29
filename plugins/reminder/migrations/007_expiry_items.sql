CREATE TABLE IF NOT EXISTS expiry_items (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  due_date TEXT NOT NULL,
  repeat TEXT NOT NULL,
  lead_days INTEGER NOT NULL,
  thread_id TEXT,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_done_at TEXT,
  alerted_for TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_expiry_due
  ON expiry_items(status, due_date);
