-- Slice CD (P1-3): evidence refs behind a receipt conclusion.
-- JSON string array; NULL for rows written before this migration.
ALTER TABLE receipts ADD COLUMN evidence_refs TEXT;
