-- 生活项目与食材清单本地存储（S-T）。
-- 项目 = 「项目 + 步骤清单」，不是任务内核里的任务：这里只记步骤，不会被 worker 执行。
CREATE TABLE IF NOT EXISTS home_projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS home_project_steps (
  project_id TEXT NOT NULL REFERENCES home_projects(id) ON DELETE CASCADE,
  position   INTEGER NOT NULL,
  text       TEXT NOT NULL,
  done       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, position)
);
CREATE TABLE IF NOT EXISTS pantry_items (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  quantity   REAL NOT NULL CHECK (quantity >= 0),
  unit       TEXT NOT NULL,
  expires_on TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_pantry_expires ON pantry_items(expires_on);
