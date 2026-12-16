-- Slice S-G (docs/33 §4.8): open-ended work needs an explicit range baseline.
-- `scope_json` holds the 3–5 phrases the front desk confirmed with the owner;
-- `explore` marks a plan/diagnose-only task that must not write until the owner
-- confirms the plan. NULL / 'execute' for every task created before this slice.
ALTER TABLE tasks ADD COLUMN scope_json TEXT;
ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'execute';
