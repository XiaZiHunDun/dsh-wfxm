-- docs/25 I-5a: local skill install proposals.
-- The model files a proposal; the host approves and executes it on the control
-- plane. This table is metadata + audit, never the live skill state.

CREATE TABLE IF NOT EXISTS capability_proposals (
  id           TEXT PRIMARY KEY,
  type         TEXT NOT NULL CHECK (type IN ('tool','skill','mcp','plugin')),
  name         TEXT NOT NULL,
  source_kind  TEXT NOT NULL CHECK (source_kind IN
                 ('builtin','workspace','filesystem','npm','git','http','market')),
  source_ref   TEXT NOT NULL,
  checksum     TEXT NOT NULL,
  reason       TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN
                 ('pending','approved','rejected','expired','installed','failed','rolled-back')),
  actor        TEXT NOT NULL,
  detail_json  TEXT NOT NULL DEFAULT '{}',
  result_json  TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  resolved_at  TEXT,
  installed_at TEXT
);

CREATE INDEX IF NOT EXISTS ix_capability_proposals_status
  ON capability_proposals(status, created_at);
