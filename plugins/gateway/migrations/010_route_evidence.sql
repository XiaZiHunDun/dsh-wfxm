-- Slice CD (P1-3): the evidence a spoken answer cited.
-- JSON string array; NULL for rows written before this migration.
ALTER TABLE route_decisions ADD COLUMN evidence_refs TEXT;
