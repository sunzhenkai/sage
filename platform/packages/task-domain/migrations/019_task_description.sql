BEGIN;

ALTER TABLE task_routing ADD COLUMN IF NOT EXISTS description text;

COMMIT;
