CREATE TABLE IF NOT EXISTS api_access_logs (
  id BIGSERIAL PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  method TEXT NOT NULL,
  route_template TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
  auth_type TEXT NOT NULL,
  user_id TEXT NULL,
  api_key_id TEXT NULL,
  api_key_prefix TEXT NULL,
  api_key_name TEXT NULL,
  auth_outcome TEXT NOT NULL,
  client_ip TEXT NULL,
  user_agent TEXT NULL,
  error_code TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_access_logs_occurred_at
  ON api_access_logs (occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_access_logs_route_occurred
  ON api_access_logs (route_template, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_access_logs_status_occurred
  ON api_access_logs (status_code, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_api_access_logs_api_key_occurred
  ON api_access_logs (api_key_id, occurred_at DESC);
