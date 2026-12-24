-- 08 §七 #3 / 11 §5.3.1: route stickiness (tasks, 点名) vs memory assembly scope (/use, 在 X 项目里).
ALTER TABLE threads ADD COLUMN memory_project_id TEXT;
ALTER TABLE route_decisions ADD COLUMN memory_project_id TEXT;
ALTER TABLE route_decisions ADD COLUMN memory_project_matched_by TEXT;