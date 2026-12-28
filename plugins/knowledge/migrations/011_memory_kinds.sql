-- docs/36 §5.1 phase 2: task-writable convention/decision facts and proposals.
-- SQLite cannot alter a CHECK constraint, so both tables are rebuilt in place.

CREATE TABLE memory_facts_new (
  id               TEXT PRIMARY KEY,
  scope            TEXT NOT NULL CHECK (scope IN ('project','global')),
  project_id       TEXT,
  subject          TEXT NOT NULL,
  predicate        TEXT NOT NULL,
  value_json       TEXT NOT NULL,
  source           TEXT NOT NULL CHECK (source IN
                     ('user-confirmed','observed','inferred','summary')),
  kind             TEXT NOT NULL CHECK (kind IN ('environment','preference','convention','decision')),
  evidence_json    TEXT,
  last_injected_at TEXT,
  confidence       REAL,
  valid_from       TEXT NOT NULL,
  superseded_by    TEXT,
  created_at       TEXT NOT NULL
);
INSERT INTO memory_facts_new(
  id, scope, project_id, subject, predicate, value_json, source, kind,
  evidence_json, last_injected_at, confidence, valid_from, superseded_by, created_at
)
SELECT
  id, scope, project_id, subject, predicate, value_json, source, kind,
  evidence_json, last_injected_at, confidence, valid_from, superseded_by, created_at
FROM memory_facts;
DROP TABLE memory_facts;
ALTER TABLE memory_facts_new RENAME TO memory_facts;
CREATE INDEX IF NOT EXISTS ix_facts_live
  ON memory_facts(scope, project_id, subject, predicate) WHERE superseded_by IS NULL;

CREATE TABLE memory_proposals_new (
  id             TEXT PRIMARY KEY,
  scope          TEXT NOT NULL CHECK (scope IN ('project','global')),
  project_id     TEXT,
  subject        TEXT NOT NULL,
  predicate      TEXT NOT NULL,
  value_json     TEXT NOT NULL,
  source         TEXT NOT NULL CHECK (source IN
                   ('user-confirmed','observed','inferred','summary')),
  kind           TEXT NOT NULL CHECK (kind IN ('environment','preference','convention','decision')),
  evidence_json  TEXT,
  confidence     REAL,
  valid_from     TEXT NOT NULL,
  reason         TEXT NOT NULL,
  status         TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected','expired')),
  fact_id        TEXT,
  supersedes     TEXT,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  resolved_at    TEXT
);
INSERT INTO memory_proposals_new(
  id, scope, project_id, subject, predicate, value_json, source, kind,
  evidence_json, confidence, valid_from, reason, status, fact_id, supersedes,
  created_at, expires_at, resolved_at
)
SELECT
  id, scope, project_id, subject, predicate, value_json, source, kind,
  evidence_json, confidence, valid_from, reason, status, fact_id, supersedes,
  created_at, expires_at, resolved_at
FROM memory_proposals;
DROP TABLE memory_proposals;
ALTER TABLE memory_proposals_new RENAME TO memory_proposals;
CREATE INDEX IF NOT EXISTS ix_proposals_status
  ON memory_proposals(status, created_at);
