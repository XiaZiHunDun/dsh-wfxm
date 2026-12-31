-- docs/25 E-3: per-attempt tool calls and large-output spills.
ALTER TABLE task_attempts ADD COLUMN tool_calls INTEGER;
ALTER TABLE task_attempts ADD COLUMN spill_count INTEGER;
