BEGIN;
DROP INDEX IF EXISTS agent_schedules_app_idx;
ALTER TABLE agent_schedules DROP COLUMN IF EXISTS managed_by_app;
ALTER TABLE agent_schedules DROP COLUMN IF EXISTS app_id;
COMMIT;
