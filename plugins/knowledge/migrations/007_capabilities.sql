-- docs/25 I-1: unified capability inventory (tool / skill / mcp / plugin).
-- Metadata + audit only; the live state remains authoritative in dsh services.
-- Writer: module ⑥ (knowledge). Rows are rebuilt by `syncCapabilities`.

CREATE TABLE IF NOT EXISTS capabilities (
  id               TEXT PRIMARY KEY,              -- 'tool:name' / 'skill:name' / ...
  type             TEXT NOT NULL CHECK (type IN ('tool','skill','mcp','plugin')),
  name             TEXT NOT NULL,
  version          TEXT,
  scope            TEXT NOT NULL CHECK (scope IN ('builtin','user','project','workspace')),
  source_kind      TEXT NOT NULL CHECK (source_kind IN
                     ('builtin','workspace','filesystem','npm','git','http','market')),
  source_ref       TEXT NOT NULL,
  checksum         TEXT,
  status           TEXT NOT NULL CHECK (status IN
                     ('enabled','disabled','unavailable','pending','error')),
  permissions_json TEXT NOT NULL DEFAULT '{}',
  health_json      TEXT NOT NULL DEFAULT '{}',
  detail_json      TEXT NOT NULL DEFAULT '{}',
  installed_at     TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_capabilities_type
  ON capabilities(type, name);

CREATE TABLE IF NOT EXISTS capability_audit (
  id            TEXT PRIMARY KEY,
  capability_id TEXT,
  action        TEXT NOT NULL CHECK (action IN
                  ('discover','enable','disable','install','remove','inspect','sync')),
  actor         TEXT NOT NULL,
  detail_json   TEXT NOT NULL DEFAULT '{}',
  created_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_capability_audit_cap
  ON capability_audit(capability_id, created_at);
