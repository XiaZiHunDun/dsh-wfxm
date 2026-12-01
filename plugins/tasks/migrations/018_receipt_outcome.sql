-- Slice CC (docs/23 §4.11 / §4.13 / §4.17 T-D1/T-D2):
--   * `tasks.priority` lets the single worker claim owner-initiated work first;
--   * `receipts.outcome` freezes the report vocabulary;
--   * `receipts.seq` gives receipts a per-task delivery order and lets more than
--     one receipt exist per round (the old unique `(task_id, round)` is dropped).
-- Only columns/indexes change, so old databases upgrade in place.

ALTER TABLE tasks ADD COLUMN priority TEXT NOT NULL DEFAULT 'human'
  CHECK (priority IN ('human','background'));

-- Claim order is `status` -> `priority` -> wake time, so the composite index
-- matches exactly that prefix.
CREATE INDEX IF NOT EXISTS ix_tasks_claim
  ON tasks(status, priority, next_attempt_at, created_at);

ALTER TABLE receipts ADD COLUMN outcome TEXT NOT NULL DEFAULT 'failed'
  CHECK (outcome IN
    ('progress','waiting_input','waiting_approval','ready','blocked','failed','dropped'));

ALTER TABLE receipts ADD COLUMN seq INTEGER;

-- Backfill from the task's terminal status (the only receipts written so far).
UPDATE receipts SET outcome = CASE (SELECT t.status FROM tasks t WHERE t.id = receipts.task_id)
  WHEN 'succeeded' THEN 'ready'
  WHEN 'cancelled' THEN 'dropped'
  ELSE 'failed' END;

-- `seq` is 1-based per task, ordered by creation time (rowid breaks ties).
UPDATE receipts SET seq = (
  SELECT COUNT(*) FROM receipts r2
   WHERE r2.task_id = receipts.task_id
     AND (r2.created_at < receipts.created_at
          OR (r2.created_at = receipts.created_at AND r2.rowid <= receipts.rowid))
);

DROP INDEX IF EXISTS ux_receipts_round;
CREATE UNIQUE INDEX IF NOT EXISTS ux_receipts_seq ON receipts(task_id, seq);
