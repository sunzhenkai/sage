BEGIN;

CREATE TABLE IF NOT EXISTS mcp_servers (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  transport text NOT NULL,
  endpoint_url text,
  command text,
  args jsonb NOT NULL DEFAULT '[]'::jsonb,
  headers_template jsonb NOT NULL DEFAULT '{}'::jsonb,
  env_template jsonb NOT NULL DEFAULT '{}'::jsonb,
  tool_allowlist text[] NOT NULL DEFAULT '{}'::text[],
  tool_denylist text[] NOT NULL DEFAULT '{}'::text[],
  timeout_ms integer NOT NULL DEFAULT 15000,
  enabled boolean NOT NULL DEFAULT true,
  cached_tools jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_probed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS mcp_servers_tenant_enabled_idx
  ON mcp_servers (tenant_id, enabled, updated_at DESC);

COMMIT;
