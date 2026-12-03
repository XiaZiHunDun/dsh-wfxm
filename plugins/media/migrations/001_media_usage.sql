CREATE TABLE media_usage (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('understand','generate')),
  model      TEXT NOT NULL,
  units      INTEGER NOT NULL,
  bytes      INTEGER,
  task_id    TEXT,
  actor_id   TEXT,
  status     TEXT NOT NULL CHECK (status IN ('ok','failed')),
  error_code TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX ix_media_usage_day ON media_usage(created_at, status);
