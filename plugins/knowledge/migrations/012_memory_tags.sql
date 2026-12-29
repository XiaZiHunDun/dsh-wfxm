-- docs/36 #20: document conclusions keep source references in tags (path#line),
-- never the document body itself.

ALTER TABLE memory_facts ADD COLUMN tags_json TEXT;
ALTER TABLE memory_proposals ADD COLUMN tags_json TEXT;
