-- 跨助手记忆上报队列（15 §十七 / 16 §12.141）。
-- 任务进入终态时在同一事务里入队，由后台 flusher 投递到 agent-rag；
-- agent-rag 不可用时保留重试，不阻塞任务收尾。
CREATE TABLE IF NOT EXISTS agent_rag_outbox (
  id              TEXT PRIMARY KEY,
  task_id         TEXT NOT NULL,
  payload_json    TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  delivered_at    TEXT,
  last_error      TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_agent_rag_outbox_pending
  ON agent_rag_outbox(next_attempt_at)
  WHERE delivered_at IS NULL;
