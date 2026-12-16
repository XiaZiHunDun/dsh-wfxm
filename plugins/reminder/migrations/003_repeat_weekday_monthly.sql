-- S-I（docs/34 §四 reminder.repeat.weekday / monthly）：repeat 取值扩到
-- none/daily/weekly/weekday/monthly。SQLite 不能原地改 CHECK，整表重建
-- （同 tasks v10 / eval v2 的做法）。
CREATE TABLE reminders_v3 (
  id            TEXT PRIMARY KEY,
  thread_id     TEXT NOT NULL,
  text          TEXT NOT NULL,
  due_at        TEXT NOT NULL,
  repeat        TEXT NOT NULL CHECK (repeat IN ('none','daily','weekly','weekday','monthly')),
  status        TEXT NOT NULL CHECK (status IN ('pending','done','cancelled')),
  source_msg_id TEXT,
  created_at    TEXT NOT NULL,
  fired_at      TEXT
);
INSERT INTO reminders_v3 (
  id, thread_id, text, due_at, repeat, status, source_msg_id, created_at, fired_at
) SELECT
  id, thread_id, text, due_at, repeat, status, source_msg_id, created_at, fired_at
FROM reminders;
DROP TABLE reminders;
ALTER TABLE reminders_v3 RENAME TO reminders;
CREATE INDEX IF NOT EXISTS ix_reminders_due ON reminders(status, due_at);
CREATE INDEX IF NOT EXISTS ix_reminders_thread ON reminders(thread_id, status, due_at);
