import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';

const checksum = (sql: string): string => createHash('sha256').update(sql).digest('hex');

const forwardUrl = new URL('../migrations/003_runtime_kernel_broker.sql', import.meta.url);
const rollbackUrl = new URL('../migrations/003_runtime_kernel_broker.down.sql', import.meta.url);
const releaseRegistryUrl = new URL('../migrations/004_agent_package_release_registry.sql', import.meta.url);
const releaseRegistryRollbackUrl = new URL('../migrations/004_agent_package_release_registry.down.sql', import.meta.url);

describe('runtime kernel broker migration', () => {
  it('defines additive usage/artifact/checkpoint authorities with idempotent constraints', async () => {
    const sql = await readFile(forwardUrl, 'utf8');
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.endsWith('COMMIT;\n')).toBe(true);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_usage_reservations');
    expect(sql).toContain('PRIMARY KEY (tenant_id, invocation_id)');
    expect(sql).toContain('UNIQUE (tenant_id, reservation_ref)');
    expect(sql).toContain("state IN ('reserved','committed','released','expired')");
    expect(sql).toContain('fence text NOT NULL');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_usage_receipts');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_artifact_finalize_operations');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_artifact_finalize_outbox');
    expect(sql).toContain('ALTER TABLE sealed_agent_checkpoints');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS receipt_refs');
    expect(sql).not.toContain('DROP TABLE');
    expect(checksum(sql)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('defines tenant-scoped immutable Release Registry authorities and append-only audit', async () => {
    const sql = await readFile(releaseRegistryUrl, 'utf8');
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.endsWith('COMMIT;\n')).toBe(true);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_package_releases');
    expect(sql).toContain('PRIMARY KEY (tenant_id, release_ref)');
    expect(sql).toContain('UNIQUE (tenant_id, content_digest)');
    expect(sql).toContain('release_payload jsonb NOT NULL');
    expect(sql).toContain('lock_payload jsonb NOT NULL');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_release_attestations');
    expect(sql).toContain('FOREIGN KEY (tenant_id, release_ref) REFERENCES agent_package_releases');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_release_channels');
    expect(sql).toContain('pointer_revision bigint NOT NULL');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_release_audit');
    expect(sql).toContain("action IN ('submit', 'verify', 'publish', 'rollback', 'reject')");
    expect(sql).toContain('agent_release_audit_append_only');
    expect(sql).toContain('BEFORE UPDATE OR DELETE ON agent_package_releases');
    expect(sql).toContain("ARRAY['principalRef', 'secret', 'secretBytes', 'target', 'liveGrant', 'remainingBudget']");
    expect(checksum(sql)).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rolls back only Release Registry-owned objects', async () => {
    const sql = await readFile(releaseRegistryRollbackUrl, 'utf8');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_release_audit');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_release_channels');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_release_attestations');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_package_releases');
    expect(sql).toContain('DROP FUNCTION IF EXISTS sage_agent_release_immutable_guard');
    expect(sql).not.toContain('agent_task_specs');
    expect(sql).not.toContain('sealed_agent_checkpoints');
  });

  it('rollback only removes objects and columns owned by the runtime migration', async () => {
    const sql = await readFile(rollbackUrl, 'utf8');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_artifact_finalize_outbox');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_artifact_finalize_operations');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_usage_receipts');
    expect(sql).toContain('DROP TABLE IF EXISTS agent_usage_reservations');
    expect(sql).toContain('DROP COLUMN IF EXISTS metadata_digest');
    expect(sql).not.toContain('DROP TABLE IF EXISTS agent_run_receipts');
    expect(sql).not.toContain('DROP TABLE IF EXISTS sealed_agent_checkpoints');
  });
});

describe('Schedule plane migration', () => {
  it('defines control-plane schedules, append-only trigger events, and ledger schedule budget accounts', async () => {
    const sql = await readFile(new URL('../migrations/009_p8_schedule_plane.sql', import.meta.url), 'utf8');
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.endsWith('COMMIT;\n')).toBe(true);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_schedules');
    expect(sql).toContain('PRIMARY KEY (tenant_id,schedule_id)');
    expect(sql).toContain("state IN ('ACTIVE','PAUSED','DELETED')");
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_schedule_trigger_events');
    expect(sql).toContain("kind IN ('SUCCEEDED','FAILED','SKIPPED','MISSED')");
    expect(sql).toContain('PRIMARY KEY (tenant_id,schedule_id,occurrence_id,kind)');
    expect(sql).toContain('agent_schedule_trigger_events_immutable');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_schedule_budget_accounts');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS agent_schedule_budget_accruals');
    expect(sql).toContain('PRIMARY KEY (tenant_id,schedule_id,invocation_id)');
    expect(sql).toContain('agent_schedule_budget_accruals_immutable');
    expect(sql.match(/sage_tenant_isolation/g)?.length).toBeGreaterThanOrEqual(4);
    expect(sql).not.toContain('DROP TABLE');
    expect(checksum(sql)).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('012_schedule_app_link migration', () => {
  it('adds app_id, managed_by_app, index, and idempotent backfill with matching rollback', async () => {
    const sql = await readFile(new URL('../migrations/012_schedule_app_link.sql', import.meta.url), 'utf8');
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.endsWith('COMMIT;\n')).toBe(true);
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS app_id text');
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS managed_by_app boolean NOT NULL DEFAULT false');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS agent_schedules_app_idx ON agent_schedules (tenant_id, app_id, state)');
    expect(sql).toContain('UPDATE agent_schedules AS s');
    expect(sql).not.toContain('DROP TABLE');

    const down = await readFile(new URL('../migrations/012_schedule_app_link.down.sql', import.meta.url), 'utf8');
    expect(down).toContain('DROP INDEX IF EXISTS agent_schedules_app_idx');
    expect(down).toContain('DROP COLUMN IF EXISTS managed_by_app');
    expect(down).toContain('DROP COLUMN IF EXISTS app_id');
  });
});

describe('migration ordering', () => {
  it('runs the RLS bootstrap before any migration whose table policies reference sage_security', async () => {
    const source = await readFile(new URL('./index.ts', import.meta.url), 'utf8');
    const list: string[] = source.match(/'(?:001|002|003|004|005|006|007|008|009|010|011|012)_[a-z0-9_]+\.sql'/g) ?? [];
    expect(list.length).toBeGreaterThanOrEqual(12);
    expect(list.indexOf("'004_production_rls_bootstrap.sql'")).toBeGreaterThan(-1);
    expect(list.indexOf("'004_production_rls_bootstrap.sql'")).toBeLessThan(list.indexOf("'005_production_governance_core.sql'"));
    expect(list.indexOf("'010_agent_apps.sql'")).toBe(list.length - 3);
    expect(list.indexOf("'011_agent_release_channel_history.sql'")).toBe(list.length - 2);
    expect(list.indexOf("'012_schedule_app_link.sql'")).toBe(list.length - 1);
  });
});
