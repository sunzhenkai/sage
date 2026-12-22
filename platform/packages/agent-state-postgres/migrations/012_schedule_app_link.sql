BEGIN;
-- App↔Schedule 一等关联与托管标志（支持按 app_id 查询、发版/删 App 安全闸门与声明式同步）。
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS app_id text;
ALTER TABLE agent_schedules ADD COLUMN IF NOT EXISTS managed_by_app boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS agent_schedules_app_idx ON agent_schedules (tenant_id, app_id, state);

-- 幂等回填历史记录的 app_id：优先通过 anchor_release_id 或 FIXED binding releaseId 关联 agent_package_releases。
UPDATE agent_schedules AS s
SET app_id = r.package_id
FROM agent_package_releases AS r
WHERE s.app_id IS NULL
  AND r.tenant_id = s.tenant_id
  AND (
    (s.anchor_release_id IS NOT NULL AND (r.release_id = s.anchor_release_id OR r.release_ref = 'release://' || s.anchor_release_id))
    OR (
      s.snapshot->'definition'->'releaseBinding'->>'strategy' = 'FIXED'
      AND (
        r.release_id = s.snapshot->'definition'->'releaseBinding'->>'releaseId'
        OR r.release_ref = 'release://' || (s.snapshot->'definition'->'releaseBinding'->>'releaseId')
      )
    )
  );
COMMIT;
