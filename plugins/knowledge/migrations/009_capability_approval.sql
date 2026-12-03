-- docs/25 I-5c: bind a proposal to the Feishu approval card that decides it.
-- `task_id` is the originating task thread; `approval_id` is ③'s ticket. Only
-- proposals with a task can be delivered back to a chat, so both are nullable.

ALTER TABLE capability_proposals ADD COLUMN task_id TEXT;
ALTER TABLE capability_proposals ADD COLUMN approval_id TEXT;

CREATE INDEX IF NOT EXISTS ix_capability_proposals_approval
  ON capability_proposals(approval_id);
