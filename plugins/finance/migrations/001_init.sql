-- 本地账本（S-L）。金额统一以「分」为单位存整数，避免浮点误差；
-- 另存带偏移的原始 ISO 与 epoch 毫秒，窗口查询只走毫秒索引。
CREATE TABLE IF NOT EXISTS finance_entries (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('expense', 'income')),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  currency     TEXT NOT NULL,
  category     TEXT NOT NULL,
  merchant     TEXT,
  note         TEXT,
  occurred_at  TEXT NOT NULL,
  occurred_ms  INTEGER NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_finance_entries_occurred ON finance_entries(occurred_ms);
