BEGIN;

CREATE TABLE IF NOT EXISTS runtime_skills (
  tenant_id text NOT NULL,
  slug text NOT NULL,
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  version text NOT NULL DEFAULT '1.0.0',
  skill_md text NOT NULL,
  assets jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags text[] NOT NULL DEFAULT '{}'::text[],
  source_kind text NOT NULL DEFAULT 'manual',
  enabled boolean NOT NULL DEFAULT true,
  digest text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS runtime_skills_tenant_enabled_idx
  ON runtime_skills (tenant_id, enabled, updated_at DESC);

COMMIT;
