-- docs/36 §4.3: butler recall record ids per inbound turn (keyed by gateway msg id).

CREATE TABLE IF NOT EXISTS memory_turn_ledger (
  turn_key TEXT PRIMARY KEY,
  record_ids_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_turn_ledger_created
  ON memory_turn_ledger(created_at);