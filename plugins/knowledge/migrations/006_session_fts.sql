-- docs/25 D-1: cross-session retrieval lives in this repository's SQLite.
-- agent-rag stays the long-term memory; session transcripts are indexed here.
--
-- `trigram` gives substring matching for Chinese and English without a custom
-- tokenizer. Queries shorter than three characters fall back to LIKE in code.

CREATE TABLE IF NOT EXISTS session_turns (
  session_id  TEXT NOT NULL,
  turn_id     TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
  text        TEXT NOT NULL,
  project_id  TEXT,
  created_at  TEXT NOT NULL,
  PRIMARY KEY (session_id, turn_id, role)
);

CREATE INDEX IF NOT EXISTS ix_session_turns_project
  ON session_turns(project_id, created_at);
CREATE INDEX IF NOT EXISTS ix_session_turns_created
  ON session_turns(created_at);

CREATE VIRTUAL TABLE IF NOT EXISTS session_turns_fts USING fts5(
  text,
  session_id UNINDEXED,
  turn_id UNINDEXED,
  content = 'session_turns',
  content_rowid = 'rowid',
  tokenize = 'trigram'
);

CREATE TRIGGER IF NOT EXISTS session_turns_ai AFTER INSERT ON session_turns BEGIN
  INSERT INTO session_turns_fts(rowid, text, session_id, turn_id)
  VALUES (new.rowid, new.text, new.session_id, new.turn_id);
END;

CREATE TRIGGER IF NOT EXISTS session_turns_ad AFTER DELETE ON session_turns BEGIN
  INSERT INTO session_turns_fts(session_turns_fts, rowid, text, session_id, turn_id)
  VALUES ('delete', old.rowid, old.text, old.session_id, old.turn_id);
END;

CREATE TRIGGER IF NOT EXISTS session_turns_au AFTER UPDATE ON session_turns BEGIN
  INSERT INTO session_turns_fts(session_turns_fts, rowid, text, session_id, turn_id)
  VALUES ('delete', old.rowid, old.text, old.session_id, old.turn_id);
  INSERT INTO session_turns_fts(rowid, text, session_id, turn_id)
  VALUES (new.rowid, new.text, new.session_id, new.turn_id);
END;
