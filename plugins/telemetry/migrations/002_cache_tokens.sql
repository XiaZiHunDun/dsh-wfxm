-- docs/25 C-1: provider cache observation, plus a first-class session column.
--
-- `input_tokens` stays "uncached prompt input"; cache reads/writes are disjoint
-- counters from the provider (dsh `TokenUsage`). They are observation-only and
-- never enter the token budget.
ALTER TABLE trace_events ADD COLUMN session_ref TEXT;
ALTER TABLE trace_events ADD COLUMN cache_read_tokens INTEGER;
ALTER TABLE trace_events ADD COLUMN cache_write_tokens INTEGER;

ALTER TABLE task_attempts ADD COLUMN cache_read_tokens INTEGER;
ALTER TABLE task_attempts ADD COLUMN cache_write_tokens INTEGER;

CREATE INDEX IF NOT EXISTS ix_trace_events_session
  ON trace_events(session_ref, ts)
  WHERE session_ref IS NOT NULL;
