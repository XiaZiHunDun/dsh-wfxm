-- S-R: 条件提醒（docs/34 §四 `reminder.conditional.calendar`）。
-- 条件只在宿主点火时判定一次：到点若日历正忙，就把 `due_at` 挪到 `fallback_at`，
-- 并置 `fallback_used = 1`（「只顺延一次」）。普通提醒三列为 NULL / 0，语义不变。
ALTER TABLE reminders ADD COLUMN condition_kind TEXT;
ALTER TABLE reminders ADD COLUMN fallback_at TEXT;
ALTER TABLE reminders ADD COLUMN fallback_used INTEGER NOT NULL DEFAULT 0;
