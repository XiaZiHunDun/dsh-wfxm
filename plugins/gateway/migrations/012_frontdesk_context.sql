-- Slice S-BQ (docs/25 E-2): one row per front-desk model turn recording how
-- many characters of context were injected. `chars_json` is a flat
-- `{block: chars}` map (`prefix` / `facts` / `history` / …); `trimmed` is the
-- '+' joined list of blocks the ContextPack had to shrink. Keyed by the inbox
-- id so a retry cannot double-count a turn.
CREATE TABLE IF NOT EXISTS frontdesk_context (
  trigger_id     TEXT PRIMARY KEY,
  prompt_version TEXT,
  total_chars    INTEGER NOT NULL,
  chars_json     TEXT NOT NULL,
  trimmed        TEXT,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_frontdesk_context_created ON frontdesk_context(created_at);
