-- T-D8 (FR-T12): idempotent task creation keyed by inbound message id.
-- Inbox already dedupes (channel_id, msg_id); this guards cross-process replay
-- or races that reach ⑤ before disposition is visible.
CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_origin_msg_id
  ON tasks(origin_msg_id) WHERE origin_msg_id IS NOT NULL;