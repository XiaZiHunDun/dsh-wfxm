-- 健康记录本地存储（S-L）。体重/饮水/睡眠/运动各用 value_num；
-- 血压另存 value_second（舒张压），单位随类型固定。
CREATE TABLE IF NOT EXISTS health_records (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL CHECK (kind IN ('water', 'weight', 'blood_pressure', 'sleep', 'exercise')),
  value_num    REAL NOT NULL CHECK (value_num > 0),
  value_second REAL,
  unit         TEXT NOT NULL,
  note         TEXT,
  recorded_at  TEXT NOT NULL,
  recorded_ms  INTEGER NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_health_records_recorded ON health_records(recorded_ms);
