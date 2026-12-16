-- 月度预算（S-Q）。按「分类 + 上海自然月」唯一；限额同样以「分」存整数。
-- `alerted_at` 是超支提醒的去重位：成功入队后写入，改限额时清空以重新评估。
CREATE TABLE IF NOT EXISTS finance_budgets (
  id          TEXT PRIMARY KEY,
  category    TEXT NOT NULL,
  period      TEXT NOT NULL,
  limit_cents INTEGER NOT NULL CHECK (limit_cents > 0),
  alerted_at  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  UNIQUE (category, period)
);
