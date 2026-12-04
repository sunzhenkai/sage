BEGIN;

ALTER TABLE chat_sessions
  ADD COLUMN IF NOT EXISTS harness_kind text CHECK (harness_kind IN ('native', 'pi', 'acp'));
ALTER TABLE chat_sessions
  ADD COLUMN IF NOT EXISTS acp_agent_id text;

COMMIT;
