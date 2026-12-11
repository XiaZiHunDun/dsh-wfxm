-- Slice CI: keep the owner's original sentence on the task.
-- The front desk hands the model a rewritten `intent`; a path, unit or
-- recipient that only survives in the owner's wording used to disappear before
-- the executor saw it, so `read_image` / write assertions had nothing to use.
-- NULL for rows written before this migration and for tasks without a source.
ALTER TABLE tasks ADD COLUMN source_text TEXT;
