BEGIN;

CREATE TABLE IF NOT EXISTS notification_channels (
  tenant_id text NOT NULL,
  id text NOT NULL,
  name text NOT NULL,
  kind text NOT NULL,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS notification_channels_tenant_enabled_idx
  ON notification_channels (tenant_id, enabled, updated_at DESC);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  tenant_id text NOT NULL,
  id text NOT NULL,
  channel_id text NOT NULL,
  task_id text,
  trigger_kind text NOT NULL,
  severity text NOT NULL DEFAULT 'info',
  status text NOT NULL,
  http_status integer,
  error_message text,
  payload_preview text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS notification_deliveries_tenant_created_idx
  ON notification_deliveries (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS notification_deliveries_tenant_task_idx
  ON notification_deliveries (tenant_id, task_id, created_at DESC);

COMMIT;
