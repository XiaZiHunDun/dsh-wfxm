-- S-BU (docs/23 FR-B3): 「确认一次」落成线程状态。
-- 一次 ack 记住"已确认但还没开始做"的回复；后续 answer/ask 不清，
-- accept/attach/stop 清掉；宿主读取时再按 TTL（默认 2 小时）过期。
CREATE TABLE IF NOT EXISTS thread_ack_state (
  thread_id  TEXT PRIMARY KEY,
  ack_text   TEXT NOT NULL,
  created_at TEXT NOT NULL
);
