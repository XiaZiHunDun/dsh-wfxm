-- J5: 个人待办清单。与提醒不同，待办没有时间、按 owner 全局可见（docs/15 §三）。
CREATE TABLE IF NOT EXISTS todos (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT,
  thread_id     TEXT NOT NULL,
  text          TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('open','done')),
  source_msg_id TEXT,
  created_at    TEXT NOT NULL,
  done_at       TEXT
);
CREATE INDEX IF NOT EXISTS ix_todos_owner ON todos(owner_id, status, created_at);
CREATE INDEX IF NOT EXISTS ix_todos_thread ON todos(thread_id, status);
