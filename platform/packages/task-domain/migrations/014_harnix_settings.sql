BEGIN;

-- Persist normalized HarnixSettings JSON alongside provider_connection_id.
ALTER TABLE run_agent_settings ADD COLUMN IF NOT EXISTS harnix_settings jsonb;
ALTER TABLE run_agent_settings ALTER COLUMN provider_connection_id DROP NOT NULL;

COMMIT;
