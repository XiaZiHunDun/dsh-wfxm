-- 邮件规则订阅（Slice S-X）。规则只有一件事：关键词命中 → 先问 → 确认后加高优先级待办。
-- 不做任意动作 DSL；`confirm` 目前恒为 1（先问是产品边界，不是可配项）。
CREATE TABLE IF NOT EXISTS mail_rules (
  id         TEXT PRIMARY KEY,
  keyword    TEXT NOT NULL,
  priority   TEXT NOT NULL CHECK (priority IN ('normal','high')),
  confirm    INTEGER NOT NULL DEFAULT 1,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- 命中台账：`(rule_id, message_uid)` 唯一，重启/重复巡检都不会重复问 owner。
-- `status='pending'` 表示已问过、还没答复；confirmed / ignored 是终态。
CREATE TABLE IF NOT EXISTS mail_rule_hits (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT NOT NULL REFERENCES mail_rules(id) ON DELETE CASCADE,
  message_uid TEXT NOT NULL,
  subject     TEXT NOT NULL,
  from_addr   TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending','confirmed','ignored')),
  created_at  TEXT NOT NULL,
  UNIQUE (rule_id, message_uid)
);

CREATE INDEX IF NOT EXISTS ix_mail_hits_status ON mail_rule_hits(status);
