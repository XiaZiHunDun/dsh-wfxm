-- S-O: 待办元数据（docs/34 §四 `todo.meta`）。优先级/截止/备注都是可选列，
-- 老行按 0 / NULL / NULL 补齐，列表与完成语义不变。
ALTER TABLE todos ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE todos ADD COLUMN due_at TEXT;
ALTER TABLE todos ADD COLUMN note TEXT;
ALTER TABLE todos ADD COLUMN updated_at TEXT;
CREATE INDEX IF NOT EXISTS ix_todos_owner_due ON todos(owner_id, status, priority, due_at);
