-- docs/25 B-1: per-project post-write verification command. NULL means the
-- executor falls back to the `lint` / `typecheck` / `test` scripts that exist
-- in `package.json`. Existing rows stay NULL (no behaviour change).
ALTER TABLE projects ADD COLUMN verify_cmd TEXT;
