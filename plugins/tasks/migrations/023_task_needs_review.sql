-- docs/16 §12.270「未达成即不算成功」：
--   * `tasks.status` 增加 `needs_review`——执行器自述目标未达成时，改动保留、
--     判据照常跑，但终态不是 `succeeded`；
--   * `receipts.outcome` 同步增加 `needs_review`，聊天侧标题读作「待复核」而不是
--     「已完成」。
-- SQLite 不能改 CHECK 约束，只能「建新表 → 搬数据 → 删旧表 → 改名 → 重建索引」。
-- 列与默认值必须和 001–022 应用后的真实形状逐字一致，否则搬数据时会静默丢列。
-- `v_task_anchors`（004）JOIN 了 `tasks`：视图存在时 DROP/RENAME 都会被拒，所以先摘掉、
-- 后面按原定义重建。

DROP VIEW IF EXISTS v_task_anchors;

CREATE TABLE tasks_new (
  id              TEXT PRIMARY KEY,
  project_id      TEXT,
  conversation_id TEXT,
  session_id      TEXT,
  start_cursor    TEXT,
  intent          TEXT NOT NULL,
  risk_level      TEXT NOT NULL CHECK (risk_level IN ('R0','R1','R2','R3')),
  status          TEXT NOT NULL CHECK (status IN
                    ('queued','running','waiting_approval','waiting_input',
                     'paused','succeeded','needs_review','failed','cancelled')),
  plan_json       TEXT,
  attempt         INTEGER NOT NULL DEFAULT 0,
  max_attempts    INTEGER NOT NULL DEFAULT 2,
  lease_owner     TEXT,
  lease_expires_at TEXT,
  correlation_id  TEXT NOT NULL,
  round           INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL,
  started_at      TEXT,
  finished_at     TEXT,
  origin_msg_id   TEXT,
  task_ref        TEXT,
  next_attempt_at TEXT,
  isolation       TEXT NOT NULL DEFAULT 'serial' CHECK (isolation IN ('serial','worktree')),
  worktree_path   TEXT,
  base_commit     TEXT,
  branch          TEXT,
  merge_state     TEXT NOT NULL DEFAULT 'none'
    CHECK (merge_state IN ('none','pending','merged','conflict','abandoned')),
  prepare_state   TEXT NOT NULL DEFAULT 'none'
    CHECK (prepare_state IN ('none','running','done','failed')),
  prepared_at     TEXT,
  input_tokens    INTEGER,
  output_tokens   INTEGER,
  cost_usd        REAL,
  approved_level  TEXT CHECK (approved_level IN ('R2','R3')),
  expert          TEXT,
  suggestion_id   TEXT,
  priority        TEXT NOT NULL DEFAULT 'human' CHECK (priority IN ('human','background')),
  source_text     TEXT,
  scope_json      TEXT,
  mode            TEXT NOT NULL DEFAULT 'execute'
);

INSERT INTO tasks_new (
  id, project_id, conversation_id, session_id, start_cursor, intent, risk_level, status,
  plan_json, attempt, max_attempts, lease_owner, lease_expires_at, correlation_id, round,
  created_at, started_at, finished_at, origin_msg_id, task_ref, next_attempt_at, isolation,
  worktree_path, base_commit, branch, merge_state, prepare_state, prepared_at, input_tokens,
  output_tokens, cost_usd, approved_level, expert, suggestion_id, priority, source_text,
  scope_json, mode
)
SELECT
  id, project_id, conversation_id, session_id, start_cursor, intent, risk_level, status,
  plan_json, attempt, max_attempts, lease_owner, lease_expires_at, correlation_id, round,
  created_at, started_at, finished_at, origin_msg_id, task_ref, next_attempt_at, isolation,
  worktree_path, base_commit, branch, merge_state, prepare_state, prepared_at, input_tokens,
  output_tokens, cost_usd, approved_level, expert, suggestion_id, priority, source_text,
  scope_json, mode
FROM tasks;

DROP TABLE tasks;
ALTER TABLE tasks_new RENAME TO tasks;

CREATE INDEX IF NOT EXISTS ix_tasks_status ON tasks(status, created_at);
CREATE INDEX IF NOT EXISTS ix_tasks_lease  ON tasks(status, lease_expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_task_ref
  ON tasks(task_ref) WHERE task_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_tasks_wake ON tasks(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS ix_tasks_isolation ON tasks(isolation, merge_state);
CREATE UNIQUE INDEX IF NOT EXISTS ux_tasks_worktree_path
  ON tasks(worktree_path) WHERE worktree_path IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_tasks_claim
  ON tasks(status, priority, next_attempt_at, created_at);

CREATE VIEW v_task_anchors AS
SELECT tt.task_id,
       tt.thread_id,
       COALESCE(tt.anchor_msg_id, tk.origin_msg_id) AS anchor_msg_id,
       tk.round,
       tk.status,
       tk.project_id
FROM task_threads tt
JOIN tasks tk ON tk.id = tt.task_id
WHERE tt.released_at IS NULL;

CREATE TABLE receipts_new (
  id               TEXT PRIMARY KEY,
  task_id          TEXT NOT NULL,
  round            INTEGER,
  summary          TEXT NOT NULL,
  evidence_locator TEXT,
  external_msg_id  TEXT,
  delivered_at     TEXT,
  created_at       TEXT NOT NULL,
  outcome          TEXT NOT NULL DEFAULT 'failed'
    CHECK (outcome IN
      ('progress','waiting_input','waiting_approval','ready','needs_review','blocked','failed','dropped')),
  seq              INTEGER,
  evidence_refs    TEXT
);

INSERT INTO receipts_new (
  id, task_id, round, summary, evidence_locator, external_msg_id, delivered_at, created_at,
  outcome, seq, evidence_refs
)
SELECT
  id, task_id, round, summary, evidence_locator, external_msg_id, delivered_at, created_at,
  outcome, seq, evidence_refs
FROM receipts;

DROP TABLE receipts;
ALTER TABLE receipts_new RENAME TO receipts;

CREATE INDEX IF NOT EXISTS ix_receipts_task ON receipts(task_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_receipts_seq ON receipts(task_id, seq);
