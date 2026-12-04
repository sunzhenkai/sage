BEGIN;

CREATE TABLE IF NOT EXISTS vault_secrets (
  tenant_id text NOT NULL,
  name text NOT NULL,
  description text,
  tags text[] NOT NULL DEFAULT '{}'::text[],
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS vault_secret_values (
  tenant_id text NOT NULL,
  name text NOT NULL,
  ciphertext bytea NOT NULL,
  key_version integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, name),
  FOREIGN KEY (tenant_id, name) REFERENCES vault_secrets (tenant_id, name) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS runtime_profiles (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  description text,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_default boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS runtime_profiles_default_idx
  ON runtime_profiles (tenant_id, is_default)
  WHERE is_default = true;

CREATE TABLE IF NOT EXISTS app_runtime_bindings (
  tenant_id text NOT NULL,
  app_id text NOT NULL,
  profile_id text,
  override jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, app_id)
);

CREATE TABLE IF NOT EXISTS schedule_runtime_bindings (
  tenant_id text NOT NULL,
  schedule_id text NOT NULL,
  profile_id text,
  override jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, schedule_id)
);

CREATE TABLE IF NOT EXISTS task_standalone_inputs (
  tenant_id text NOT NULL,
  task_id text NOT NULL,
  title text NOT NULL,
  prompt text NOT NULL,
  runtime_env jsonb,
  resolved_snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text,
  PRIMARY KEY (tenant_id, task_id)
);

ALTER TABLE task_package_input
  ADD COLUMN IF NOT EXISTS resolved_runtime_env jsonb;

COMMIT;
