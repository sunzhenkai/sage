import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient, type PoolConfig, type QueryResultRow } from 'pg';
import {
  connectionModels, isAgentSliceResult, normalizeConnectionModels, isRouteDecision, isTaskProjection, isTaskRoutingRecord, TASK_DESCRIPTION_MAX_LENGTH,
  type AgentSliceResult, type ExecuteAgentSliceInput, type ProviderConnectionAdapterKind, type ProviderConnectionRecord, type ProviderConnectionSource,
  type ProviderConnectionWrite, type ProviderCredentialSealed, type RouteDecision,
  type RunAgentSettingsRecord,
  type SshCredentialSealed, type SshTargetRecord, type SshTargetStore, type SshTargetWrite,
  type NetProbeRuleRecord, type NetProbeRuleStore, type NetProbeRuleWrite,
  type SliceClaim, type TaskArtifactReference, type TaskListFilter, type TaskPackageInputRecord, type TaskPackageRunIndexEntry,
  type TaskPackageRunIndexFilter, type TaskProjection, type TaskProjectionEvent,
  type TaskRunOutputRecord,
  type TaskProjectionView, type ProjectionRepairAudit, type ReconciliationCandidate, type TaskRoutingRecord,
  type TaskStorePort, type TaskReconciliationStore, type TaskLifecyclePath, type TaskStartClaim,
  type VaultSecretRecord, type VaultSecretSealed, type VaultSecretStore, type VaultSecretWrite,
  type RuntimeProfileRecord, type RuntimeProfileStore, type RuntimeProfileWrite, type TaskRuntimeEnvInput,
  type AppRuntimeBindingRecord, type AppRuntimeBindingStore, type AppRuntimeBindingWrite,
  type ScheduleRuntimeBindingRecord, type ScheduleRuntimeBindingStore, type ScheduleRuntimeBindingWrite,
  type StandaloneTaskInputRecord, type StandaloneTaskInputStore, type ResolvedRuntimeEnvSnapshot,
  type RuntimeSkillAsset, type RuntimeSkillRecord, type RuntimeSkillSourceKind, type RuntimeSkillStore, type RuntimeSkillWrite,
  type McpServerRecord, type McpServerStore, type McpServerToolSummary, type McpServerTransport, type McpServerWrite,
  type NotificationChannelKind, type NotificationChannelRecord, type NotificationChannelWrite,
  type NotificationDeliveryFilter, type NotificationDeliveryRecord, type NotificationDeliveryStatus,
  type NotificationDeliveryWrite, type NotificationSeverity, type NotificationStore, type NotificationTriggerKind
} from '@sage/task-domain';

export class TaskStoreError extends Error {
  readonly code = 'TASK_STORE_UNAVAILABLE';
  readonly retryable = true;
  constructor(operation: string, options?: ErrorOptions) { super(`Task Store operation unavailable: ${operation}`, options); }
}

export interface PostgresTaskStorePools {
  readonly primary: PoolConfig | Pool;
  readonly projection: PoolConfig | Pool;
}

interface LedgerRow extends QueryResultRow { status: 'claimed' | 'committed' | 'effect_unknown' | 'cancelled' | 'failed'; lease_expires_at: Date | string | null; result: unknown }
interface ProjectionRow extends QueryResultRow {
  tenant_id: string; task_id: string; workflow_id: string; task_type: TaskProjection['taskType']; target_id: string;
  attempt: number; status: TaskProjection['status']; revision: number; projection_source: TaskProjection['projectionSource']; history_event_id: string | number;
  checkpoint_ref: string | null; artifact_ref: string | null;
  last_control_id: string | null; projection_updated_at: Date | string; history_observed_at: Date | string;
  lifecycle_path: TaskProjection['lifecyclePath'] | null; owner_token: string | null; adapter_ref: string | null; runtime_ref: string | null;
  logical_cursor: string | null; authority_receipt_digest: string | null; projection_freshness: TaskProjection['projectionFreshness'] | null;
  freshness_reason: string | null; last_reconciled_at: Date | string | null; last_repair_id: string | null;
  last_reconciliation_error: string | null; projection_audit_version: string | number | null;
  failure_code: string | null; failure_detail: string | null;
}
interface OutboxRow extends QueryResultRow { outbox_id: string | number; idempotency_key: string; projection: unknown }
interface PendingRepairRow extends QueryResultRow { audit: unknown }
interface RoutingRow extends QueryResultRow {
  tenant_id: string; task_id: string; workflow_id: string; task_type: TaskRoutingRecord['taskType'];
  status: TaskRoutingRecord['status']; target_snapshot: unknown; route_decision: unknown; start_envelope: unknown;
  created_at: Date | string; workflow_started_at: Date | string | null; start_failure_code: string | null;
  lifecycle_path: TaskRoutingRecord['lifecyclePath'] | null; owner_token: string | null; owner_state: TaskRoutingRecord['ownerState'] | null;
  start_idempotency_key: string | null; adapter_ref: string | null; runtime_ref: string | null; logical_cursor: string | null;
  prepared_at: Date | string | null; starting_at: Date | string | null; owner_acquired_at: Date | string | null;
  owner_released_at: Date | string | null; last_owner_conflict_at: Date | string | null; last_start_error_code: string | null;
  description?: string | null;
}
interface PackageInputRow extends QueryResultRow {
  tenant_id: string; task_id: string; release_id: string; release_digest: string;
  assembled_input: string; asset_digests: unknown; run_contract: unknown; resolved_runtime_env: unknown; created_at: Date | string;
}

interface PackageRunIndexRow extends QueryResultRow {
  task_id: string;
  release_id: string;
  release_digest: string;
  task_name?: string | null;
  schedule_id?: string | null;
  trigger_source?: string | null;
  created_at: Date | string;
}

interface RunOutputRow extends QueryResultRow {
  tenant_id: string; task_id: string; artifact_ref: string; output: string | null;
  package_bytes: Buffer | null; file_manifest: unknown; media_type: string; created_at: Date | string;
}

interface RunAgentSettingsRow extends QueryResultRow {
  /** 可能含 legacy 值（echo/auto/minimax），读取时归一为 unset（undefined）。 */
  tenant_id: string; default_provider: string;
  provider_connection_id: string | null;
  harnix_settings: unknown | null;
  updated_at: Date | string; updated_by: string;
}

interface ProviderConnectionRow extends QueryResultRow {
  tenant_id: string; id: string; name: string; source: ProviderConnectionSource;
  adapter_kind: ProviderConnectionAdapterKind; base_url: string; model_id: string;
  /** 009 迁移新增；空数组 = 旧二进制写入的行，读取时按 [model_id] 解释。 */
  models: string[] | null;
  provider_name: string | null; model_name: string | null; enabled: boolean;
  credential_present: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
}

interface ProviderCredentialRow extends QueryResultRow {
  ciphertext: Buffer; key_version: number; updated_at: Date | string;
}

interface SshTargetRow extends QueryResultRow {
  tenant_id: string; alias: string; host: string; port: number; username: string;
  known_host_entry: string | null; custom_checks: unknown; enabled: boolean;
  credential_present: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
}

interface NetProbeRuleRow extends QueryResultRow {
  tenant_id: string; id: string; pattern: string; ports: number[];
  enabled: boolean; description: string | null; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
}
const iso = (value: Date | string): string => value instanceof Date ? value.toISOString() : new Date(value).toISOString();

interface TaskViewRow extends RoutingRow {
  projection_task_id: string | null; attempt?: number; projection_status?: TaskProjection['status']; revision?: number;
  projection_source?: TaskProjection['projectionSource']; history_event_id?: string | number;
  checkpoint_ref?: string | null; artifact_ref?: string | null; last_control_id?: string | null;
  projection_updated_at?: Date | string; history_observed_at?: Date | string;
  projection_lifecycle_path?: TaskProjection['lifecyclePath'] | null; projection_owner_token?: string | null;
  projection_adapter_ref?: string | null; projection_runtime_ref?: string | null; projection_logical_cursor?: string | null;
  projection_authority_receipt_digest?: string | null; projection_freshness?: TaskProjection['projectionFreshness'] | null;
  projection_freshness_reason?: string | null; projection_last_reconciled_at?: Date | string | null;
  projection_last_repair_id?: string | null; projection_last_reconciliation_error?: string | null;
  projection_audit_version?: string | number | null;
  projection_failure_code?: string | null; projection_failure_detail?: string | null;
}
const json = (value: unknown): string => JSON.stringify(value);
const poolOf = (config: PoolConfig | Pool): Pool => config instanceof Pool ? config : new Pool(config);
const isSplitConfig = (config: PoolConfig | Pool | PostgresTaskStorePools): config is PostgresTaskStorePools =>
  !(config instanceof Pool) && 'primary' in config && 'projection' in config;

export class PostgresTaskStore implements TaskStorePort, TaskReconciliationStore {
  readonly #pool: Pool;
  readonly #projectionPool: Pool;
  #projectionWritesEnabled = true;
  #repairAuditWritesEnabled = true;

  constructor(config: PoolConfig | Pool | PostgresTaskStorePools) {
    if (isSplitConfig(config)) {
      this.#pool = poolOf(config.primary);
      this.#projectionPool = poolOf(config.projection);
    } else {
      this.#pool = poolOf(config);
      this.#projectionPool = this.#pool;
    }
  }

  setProjectionWritesEnabled(enabled: boolean): void { this.#projectionWritesEnabled = enabled; }
  setRepairAuditWritesEnabled(enabled: boolean): void { this.#repairAuditWritesEnabled = enabled; }

  async migrate(): Promise<void> {
    const migrationUrls = [
      new URL('../../task-domain/migrations/001_task_store.sql', import.meta.url),
      new URL('../../task-domain/migrations/002_durable_coordinator_task_persistence.sql', import.meta.url),
      new URL('../../task-domain/migrations/003_task_package_input.sql', import.meta.url),
      new URL('../../task-domain/migrations/004_task_run_output.sql', import.meta.url),
      new URL('../../task-domain/migrations/005_run_agent_settings.sql', import.meta.url),
      new URL('../../task-domain/migrations/006_provider_connections.sql', import.meta.url),
      new URL('../../task-domain/migrations/007_task_package_run_contract.sql', import.meta.url),
      new URL('../../task-domain/migrations/008_output_package_and_failure.sql', import.meta.url),
      new URL('../../task-domain/migrations/009_provider_connection_models.sql', import.meta.url),
      new URL('../../task-domain/migrations/010_task_state_generation.sql', import.meta.url),
      new URL('../../task-domain/migrations/011_artifact_role.sql', import.meta.url),
      new URL('../../task-domain/migrations/012_ssh_targets.sql', import.meta.url),
      new URL('../../task-domain/migrations/013_net_probe_rules.sql', import.meta.url),
      new URL('../../task-domain/migrations/014_harnix_settings.sql', import.meta.url),
      new URL('../../task-domain/migrations/015_runtime_vault_and_profiles.sql', import.meta.url),
      new URL('../../task-domain/migrations/016_runtime_skills.sql', import.meta.url),
      new URL('../../task-domain/migrations/017_runtime_mcp_servers.sql', import.meta.url),
      new URL('../../task-domain/migrations/018_runtime_notifications.sql', import.meta.url),
      new URL('../../task-domain/migrations/019_task_description.sql', import.meta.url),
      new URL('../../task-domain/migrations/020_task_package_input_subtask_idx.sql', import.meta.url)
    ];
    const migrations = (await Promise.all(migrationUrls.map((url) => readFile(url, 'utf8'))))
      .map((sql) => sql.replace(/^\s*BEGIN;\s*/, '').replace(/\s*COMMIT;\s*$/, '').trim());
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('sage.task-store.migrations', 0))");
      await client.query(migrations.join('\n'));
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new TaskStoreError('migrate', { cause });
    } finally {
      client.release();
    }
  }
  async close(): Promise<void> {
    if (this.#projectionPool !== this.#pool) await this.#projectionPool.end();
    await this.#pool.end();
  }

  async claimSlice(input: ExecuteAgentSliceInput, idempotencyKey: string, ownerToken: string, leaseExpiresAt: string): Promise<SliceClaim> {
    const inserted = await this.#query<LedgerRow>('claimSlice.insert', `INSERT INTO task_effect_ledger
      (idempotency_key,tenant_id,task_id,workflow_id,attempt,slice_number,generation,owner_token,status,lease_expires_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'claimed',$9) ON CONFLICT DO NOTHING RETURNING status,lease_expires_at,result`,
    [idempotencyKey, input.tenantId, input.taskId, input.workflowId, input.attempt, input.sliceNumber,
      input.generation ?? 1, ownerToken, leaseExpiresAt]);
    if (inserted.rowCount === 1) return { status: 'claimed' };
    const existing = (await this.#query<LedgerRow>('claimSlice.get', `SELECT status,lease_expires_at,result FROM task_effect_ledger
      WHERE idempotency_key=$1`, [idempotencyKey])).rows[0];
    if (!existing) throw new TaskStoreError('claimSlice.missing');
    if (existing.status === 'cancelled') return { status: 'cancelled' };
    if (existing.status === 'committed') {
      if (!isAgentSliceResult(existing.result)) throw new TaskStoreError('claimSlice.invalidCommittedResult');
      return { status: 'committed', result: existing.result };
    }
    if (existing.status === 'effect_unknown') {
      if (!isAgentSliceResult(existing.result)) throw new TaskStoreError('claimSlice.invalidUnknownResult');
      return { status: 'effect_unknown', result: existing.result };
    }
    if (existing.status === 'failed') {
      if (!isAgentSliceResult(existing.result)) throw new TaskStoreError('claimSlice.invalidFailedResult');
      return { status: 'failed', result: existing.result };
    }
    if (existing.status === 'claimed') {
      const reclaimed = await this.#query<LedgerRow>('claimSlice.reclaimExpired', `UPDATE task_effect_ledger
        SET owner_token=$2,lease_expires_at=$3,updated_at=now()
        WHERE idempotency_key=$1 AND status='claimed' AND lease_expires_at <= now()
        RETURNING status,lease_expires_at,result`, [idempotencyKey, ownerToken, leaseExpiresAt]);
      if (reclaimed.rowCount === 1) return { status: 'claimed' };
      const latest = (await this.#query<LedgerRow>('claimSlice.refresh', 'SELECT status,lease_expires_at,result FROM task_effect_ledger WHERE idempotency_key=$1', [idempotencyKey])).rows[0];
      if (latest?.status === 'cancelled') return { status: 'cancelled' };
      if (latest?.status === 'committed' && isAgentSliceResult(latest.result)) return { status: 'committed', result: latest.result };
      if (latest?.status === 'effect_unknown' && isAgentSliceResult(latest.result)) return { status: 'effect_unknown', result: latest.result };
      if (latest?.status === 'failed' && isAgentSliceResult(latest.result)) return { status: 'failed', result: latest.result };
    }
    return { status: 'in_progress' };
  }

  async renewLease(idempotencyKey: string, ownerToken: string, leaseExpiresAt: string): Promise<boolean> {
    const renewed = await this.#query<LedgerRow>('renewLease', `UPDATE task_effect_ledger
      SET lease_expires_at=$3,updated_at=now()
      WHERE idempotency_key=$1 AND owner_token=$2 AND status='claimed'
      RETURNING status,lease_expires_at,result`, [idempotencyKey, ownerToken, leaseExpiresAt]);
    return (renewed.rowCount ?? 0) === 1;
  }

  async releaseLease(idempotencyKey: string, ownerToken: string): Promise<boolean> {
    const released = await this.#query<LedgerRow>('releaseLease', `UPDATE task_effect_ledger
      SET lease_expires_at=now(),updated_at=now()
      WHERE idempotency_key=$1 AND owner_token=$2 AND status='claimed'
      RETURNING status,lease_expires_at,result`, [idempotencyKey, ownerToken]);
    return (released.rowCount ?? 0) === 1;
  }

  /** 把长期未续租的认领置为过期，供后续投递重新认领；不改动已结算结果。 */
  async expireStaleClaims(olderThanMs: number): Promise<number> {
    if (!Number.isFinite(olderThanMs) || olderThanMs < 0) throw new Error('INVALID_STALE_CLAIM_THRESHOLD');
    const expired = await this.#query('expireStaleClaims', `UPDATE task_effect_ledger
      SET lease_expires_at=now(),updated_at=now()
      WHERE status='claimed' AND lease_expires_at IS NOT NULL
        AND lease_expires_at < now() - ($1::double precision * interval '1 second')`, [olderThanMs / 1_000]);
    return expired.rowCount ?? 0;
  }

  async commitSlice(idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void> {
    await this.#finishSlice('committed', idempotencyKey, ownerToken, result, projection);
  }
  async markEffectUnknown(idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void> {
    await this.#finishSlice('effect_unknown', idempotencyKey, ownerToken, result, projection);
  }
  async markSliceFailed(idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void> {
    await this.#finishSlice('failed', idempotencyKey, ownerToken, result, projection);
  }
  async cancelSlice(idempotencyKey: string, ownerToken: string, projection: TaskProjection): Promise<void> {
    if (!isTaskProjection(projection) || projection.status !== 'cancelled') throw new Error('INVALID_TASK_CANCELLATION');
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const cancelled = await client.query(`UPDATE task_effect_ledger SET status='cancelled',result=NULL,checkpoint_ref=NULL,artifact_ref=NULL,
        committed_at=now(),updated_at=now(),lease_expires_at=NULL WHERE idempotency_key=$1 AND owner_token=$2 AND status='claimed'`,
      [idempotencyKey, ownerToken]);
      if (cancelled.rowCount !== 1) throw new Error('TASK_EFFECT_CLAIM_LOST');
      await client.query(`INSERT INTO task_projection_outbox (idempotency_key,tenant_id,task_id,revision,projection)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (idempotency_key) DO NOTHING`,
      [idempotencyKey, projection.tenantId, projection.taskId, projection.revision, json(projection)]);
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (cause instanceof Error && cause.message === 'TASK_EFFECT_CLAIM_LOST') throw cause;
      throw new TaskStoreError('cancelSlice', { cause });
    } finally { client.release(); }
    await this.#projectBestEffort(idempotencyKey, projection);
  }

  async #finishSlice(status: 'committed' | 'effect_unknown' | 'failed', idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void> {
    if (!isAgentSliceResult(result) || !isTaskProjection(projection)) throw new Error('INVALID_TASK_COMMIT');
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const finished = await client.query(`UPDATE task_effect_ledger SET status=$3,result=$4,checkpoint_ref=$5,artifact_ref=$6,
        committed_at=now(),updated_at=now(),lease_expires_at=NULL WHERE idempotency_key=$1 AND owner_token=$2 AND status='claimed'`,
      [idempotencyKey, ownerToken, status, json(result), result.checkpointRef ?? null, result.artifactRef ?? null]);
      if (finished.rowCount !== 1) throw new Error('TASK_EFFECT_CLAIM_LOST');
      await client.query(`INSERT INTO task_projection_outbox (idempotency_key,tenant_id,task_id,revision,projection)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (idempotency_key) DO NOTHING`,
      [idempotencyKey, projection.tenantId, projection.taskId, projection.revision, json(projection)]);
      await client.query('COMMIT');
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (cause instanceof Error && cause.message === 'TASK_EFFECT_CLAIM_LOST') throw cause;
      throw new TaskStoreError('finishSlice', { cause });
    } finally { client.release(); }
    await this.#projectBestEffort(idempotencyKey, projection);
  }

  async #projectBestEffort(idempotencyKey: string, projection: TaskProjection): Promise<void> {
    try {
      await this.writeProjection(projection);
      await this.#query('finishSlice.markProjected', 'UPDATE task_projection_outbox SET processed_at=now() WHERE idempotency_key=$1', [idempotencyKey]);
    } catch { /* Projection is explicitly repairable from the committed outbox. */ }
  }

  async writeProjection(projection: TaskProjection): Promise<void> {
    if (!this.#projectionWritesEnabled) throw new TaskStoreError('writeProjection.injectedOutage');
    if (!isTaskProjection(projection)) throw new Error('INVALID_TASK_PROJECTION');
    const client=await this.#projectionPool.connect();
    try{await this.#writeProjection(client,projection);}catch(cause){throw new TaskStoreError('writeProjection',{cause});}finally{client.release();}
  }

  async writeProjectionWithRepairAudit(projection:TaskProjection,audit:ProjectionRepairAudit):Promise<ProjectionRepairAudit>{
    if(!this.#projectionWritesEnabled)throw new TaskStoreError('writeProjectionWithRepairAudit.injectedOutage');
    if(!isTaskProjection(projection)||audit.taskId!==projection.taskId||audit.tenantId!==projection.tenantId)throw new Error('INVALID_TASK_PROJECTION_REPAIR');
    const client=await this.#projectionPool.connect();
    try{
      await client.query('BEGIN');
      const changed=await this.#writeProjection(client,projection);
      const durableAudit:ProjectionRepairAudit=changed?audit:{...audit,outcome:'noop',repairedEventCount:0};
      await client.query(`INSERT INTO task_projection_repair_pending (repair_id,tenant_id,task_id,audit)
        VALUES ($1,$2,$3,$4) ON CONFLICT (repair_id) DO NOTHING`,[durableAudit.repairId,durableAudit.tenantId,durableAudit.taskId,json(durableAudit)]);
      await client.query('COMMIT');return durableAudit;
    }catch(cause){await client.query('ROLLBACK').catch(()=>undefined);throw new TaskStoreError('writeProjectionWithRepairAudit',{cause});}
    finally{client.release();}
  }

  async getPendingRepairAudit(tenantId:string,taskId:string):Promise<ProjectionRepairAudit|undefined>{
    const row=(await this.#projectionQuery<PendingRepairRow>('getPendingRepairAudit','SELECT audit FROM task_projection_repair_pending WHERE tenant_id=$1 AND task_id=$2 ORDER BY created_at,repair_id LIMIT 1',[tenantId,taskId])).rows[0];
    if(!row)return undefined;const audit=row.audit as ProjectionRepairAudit;
    if(!audit||typeof audit.repairId!=='string'||audit.tenantId!==tenantId||audit.taskId!==taskId)throw new TaskStoreError('getPendingRepairAudit.invalid');
    return audit;
  }

  async completePendingRepairAudit(repairId:string):Promise<void>{
    await this.#projectionQuery('completePendingRepairAudit','DELETE FROM task_projection_repair_pending WHERE repair_id=$1',[repairId]);
  }

  async #writeProjection(client:PoolClient,projection:TaskProjection):Promise<boolean>{
    const lifecyclePath = projection.lifecyclePath ?? 'LEGACY_TEMPORAL_TASK';
    const ownerToken = projection.ownerToken ?? `owner://legacy-temporal/${projection.tenantId}/${projection.taskId}`;
    const adapterRef = projection.adapterRef ?? 'adapter://legacy-temporal';
    const runtimeRef = projection.runtimeRef ?? 'runtime://legacy-temporal';
    const logicalCursor = projection.logicalCursor ?? `cursor://legacy/${projection.historyEventId}`;
    const freshness = projection.projectionFreshness ?? 'unavailable';
    const result=await client.query(`INSERT INTO task_projection
      (tenant_id,task_id,workflow_id,task_type,target_id,attempt,status,revision,projection_source,history_event_id,checkpoint_ref,artifact_ref,last_control_id,projection_updated_at,history_observed_at,
       lifecycle_path,owner_token,adapter_ref,runtime_ref,logical_cursor,authority_receipt_digest,projection_freshness,freshness_reason,last_reconciled_at,last_repair_id,last_reconciliation_error,projection_audit_version,failure_code,failure_detail)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::bigint,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29)
      ON CONFLICT (tenant_id,task_id) DO UPDATE SET workflow_id=EXCLUDED.workflow_id,task_type=EXCLUDED.task_type,target_id=EXCLUDED.target_id,
      attempt=EXCLUDED.attempt,status=EXCLUDED.status,revision=EXCLUDED.revision,projection_source=EXCLUDED.projection_source,
      history_event_id=EXCLUDED.history_event_id,checkpoint_ref=EXCLUDED.checkpoint_ref,
      artifact_ref=EXCLUDED.artifact_ref,last_control_id=COALESCE(EXCLUDED.last_control_id,task_projection.last_control_id),projection_updated_at=EXCLUDED.projection_updated_at,
      history_observed_at=EXCLUDED.history_observed_at,lifecycle_path=EXCLUDED.lifecycle_path,owner_token=EXCLUDED.owner_token,
      adapter_ref=EXCLUDED.adapter_ref,runtime_ref=EXCLUDED.runtime_ref,logical_cursor=EXCLUDED.logical_cursor,
      authority_receipt_digest=EXCLUDED.authority_receipt_digest,projection_freshness=EXCLUDED.projection_freshness,
      freshness_reason=EXCLUDED.freshness_reason,last_reconciled_at=EXCLUDED.last_reconciled_at,last_repair_id=EXCLUDED.last_repair_id,
      last_reconciliation_error=EXCLUDED.last_reconciliation_error,projection_audit_version=EXCLUDED.projection_audit_version,
      failure_code=CASE
        WHEN EXCLUDED.status='failed' AND EXCLUDED.failure_code='ACTIVITY_RETRIES_EXHAUSTED'
          AND task_projection.attempt=EXCLUDED.attempt AND task_projection.status='failed'
          AND task_projection.failure_code IS NOT NULL AND task_projection.failure_code<>'ACTIVITY_RETRIES_EXHAUSTED'
        THEN task_projection.failure_code
        ELSE EXCLUDED.failure_code
      END,
      failure_detail=CASE
        WHEN EXCLUDED.status='failed' AND EXCLUDED.failure_detail IS NULL
          AND task_projection.attempt=EXCLUDED.attempt AND task_projection.status='failed'
        THEN task_projection.failure_detail
        ELSE EXCLUDED.failure_detail
      END
      WHERE task_projection.attempt < EXCLUDED.attempt OR (task_projection.attempt=EXCLUDED.attempt AND (
        (EXCLUDED.projection_source='history' AND (task_projection.projection_source='writer' OR task_projection.history_event_id < EXCLUDED.history_event_id))
        OR (EXCLUDED.projection_source='writer' AND task_projection.projection_source='writer'
          AND (task_projection.revision < EXCLUDED.revision OR (task_projection.revision=EXCLUDED.revision AND task_projection.projection_updated_at < EXCLUDED.projection_updated_at))
          -- failed 不是写死终态：手动重试会把它推进到 running；succeeded/cancelled/effect_unknown 才不可回退。
          AND NOT (task_projection.status IN ('succeeded','cancelled','effect_unknown') AND EXCLUDED.status IN ('running','paused')))
      ))`,[projection.tenantId,projection.taskId,projection.workflowId,projection.taskType,projection.targetId,projection.attempt,projection.status,projection.revision,projection.projectionSource,projection.historyEventId,projection.checkpointRef??null,projection.artifactRef??null,projection.lastControlId??null,projection.projectionUpdatedAt,projection.historyObservedAt,lifecyclePath,ownerToken,adapterRef,runtimeRef,logicalCursor,projection.authorityReceiptDigest??null,freshness,projection.freshnessReason??null,projection.lastReconciledAt??null,projection.lastRepairId??null,projection.lastReconciliationError??null,projection.projectionAuditVersion??0,projection.failureCode??null,projection.failureDetail??null]);
    return (result.rowCount??0)>0;
  }

  async getProjection(tenantId: string, taskId: string): Promise<TaskProjection | undefined> {
    const row = (await this.#projectionQuery<ProjectionRow>('getProjection', 'SELECT * FROM task_projection WHERE tenant_id=$1 AND task_id=$2', [tenantId, taskId])).rows[0];
    if (!row) return undefined;
    const projection: TaskProjection = {
      schemaVersion: '1', taskType: row.task_type, tenantId: row.tenant_id, taskId: row.task_id, workflowId: row.workflow_id,
      targetId: row.target_id, attempt: row.attempt, status: row.status, revision: row.revision,
      projectionSource: row.projection_source, historyEventId: String(row.history_event_id),
      ...(row.checkpoint_ref === null ? {} : { checkpointRef: row.checkpoint_ref as `checkpoint://${string}` }),
      ...(row.artifact_ref === null ? {} : { artifactRef: row.artifact_ref as `artifact://${string}` }),
      ...(row.last_control_id === null ? {} : { lastControlId: row.last_control_id }),
      ...(row.lifecycle_path == null ? {} : { lifecyclePath: row.lifecycle_path }),
      ...(row.owner_token == null ? {} : { ownerToken: row.owner_token }),
      ...(row.adapter_ref == null ? {} : { adapterRef: row.adapter_ref }),
      ...(row.runtime_ref == null ? {} : { runtimeRef: row.runtime_ref }),
      ...(row.logical_cursor == null ? {} : { logicalCursor: row.logical_cursor }),
      ...(row.authority_receipt_digest == null ? {} : { authorityReceiptDigest: row.authority_receipt_digest }),
      ...(row.projection_freshness == null ? {} : { projectionFreshness: row.projection_freshness }),
      ...(row.freshness_reason == null ? {} : { freshnessReason: row.freshness_reason }),
      ...(row.last_reconciled_at == null ? {} : { lastReconciledAt: iso(row.last_reconciled_at) }),
      ...(row.last_repair_id == null ? {} : { lastRepairId: row.last_repair_id }),
      ...(row.last_reconciliation_error == null ? {} : { lastReconciliationError: row.last_reconciliation_error }),
      ...(row.projection_audit_version == null ? {} : { projectionAuditVersion: Number(row.projection_audit_version) }),
      ...(row.failure_code == null ? {} : { failureCode: row.failure_code }),
      ...(row.failure_detail == null ? {} : { failureDetail: row.failure_detail }),
      projectionUpdatedAt: iso(row.projection_updated_at), historyObservedAt: iso(row.history_observed_at)
    };
    if (!isTaskProjection(projection)) throw new TaskStoreError('getProjection.invalid');
    return projection;
  }

  async backfillProjection(limit = 100): Promise<number> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1_000) throw new Error('INVALID_BACKFILL_LIMIT');
    const rows = (await this.#query<OutboxRow>('backfill.list', `SELECT outbox_id,idempotency_key,projection FROM task_projection_outbox
      WHERE processed_at IS NULL ORDER BY outbox_id LIMIT $1`, [limit])).rows;
    let processed = 0;
    for (const row of rows) {
      if (!isTaskProjection(row.projection)) throw new TaskStoreError('backfill.invalidProjection');
      await this.writeProjection(row.projection);
      await this.#query('backfill.mark', 'UPDATE task_projection_outbox SET processed_at=now() WHERE outbox_id=$1 AND processed_at IS NULL', [row.outbox_id]);
      processed += 1;
    }
    return processed;
  }

  async reserveTaskStart(record: TaskRoutingRecord): Promise<{ readonly status: 'created' | 'existing'; readonly record: TaskRoutingRecord }> {
    if (!isTaskRoutingRecord(record) || record.status !== 'start_pending') throw new Error('INVALID_TASK_ROUTING_RECORD');
    const lifecyclePath = record.lifecyclePath ?? 'LEGACY_TEMPORAL_TASK';
    const ownerToken = record.ownerToken ?? `owner://legacy-temporal/${record.tenantId}/${record.taskId}`;
    const ownerState = record.ownerState ?? 'PREPARED';
    const startIdempotencyKey = record.startIdempotencyKey ?? `start://legacy-temporal/${record.tenantId}/${record.taskId}`;
    const adapterRef = record.adapterRef ?? 'adapter://legacy-temporal';
    const runtimeRef = record.runtimeRef ?? 'runtime://legacy-temporal';
    const logicalCursor = record.logicalCursor ?? 'cursor://legacy/0';
    const inserted = await this.#query<RoutingRow>('reserveTaskStart.insert', `INSERT INTO task_routing
      (tenant_id,task_id,workflow_id,task_type,status,target_snapshot,route_decision,start_envelope,created_at,lifecycle_path,owner_token,owner_state,start_idempotency_key,adapter_ref,runtime_ref,logical_cursor,prepared_at)
      VALUES ($1,$2,$3,$4,'start_pending',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$8) ON CONFLICT (tenant_id,task_id) DO NOTHING RETURNING *`,
    [record.tenantId, record.taskId, record.workflowId, record.taskType, json(record.snapshot), json(record.decision), json(record.startEnvelope), record.createdAt,
      lifecyclePath, ownerToken, ownerState, startIdempotencyKey, adapterRef, runtimeRef, logicalCursor]);
    const row = inserted.rows[0] ?? (await this.#query<RoutingRow>('reserveTaskStart.get',
      'SELECT * FROM task_routing WHERE tenant_id=$1 AND task_id=$2', [record.tenantId, record.taskId])).rows[0];
    if (!row) throw new TaskStoreError('reserveTaskStart.missing');
    const existing = this.#routingRecord(row);
    if (existing.workflowId !== record.workflowId || existing.taskType !== record.taskType) throw new Error('TASK_CREATE_CONFLICT');
    return { status: inserted.rowCount === 1 ? 'created' : 'existing', record: existing };
  }

  async getTaskRouting(tenantId: string, taskId: string): Promise<TaskRoutingRecord | undefined> {
    const row = (await this.#query<RoutingRow>('getTaskRouting', 'SELECT * FROM task_routing WHERE tenant_id=$1 AND task_id=$2', [tenantId, taskId])).rows[0];
    return row === undefined ? undefined : this.#routingRecord(row);
  }

  async claimTaskStart(tenantId: string, taskId: string, lifecyclePath: TaskLifecyclePath, ownerToken: string, startIdempotencyKey: string): Promise<TaskStartClaim> {
    if (ownerToken.length === 0 || startIdempotencyKey.length === 0) throw new Error('INVALID_TASK_START_CLAIM');
    const claimed = await this.#query<RoutingRow>('claimTaskStart.claim', `UPDATE task_routing
      SET owner_state='STARTING',starting_at=COALESCE(starting_at,now())
      WHERE tenant_id=$1 AND task_id=$2 AND lifecycle_path=$3 AND owner_token=$4
        AND start_idempotency_key=$5 AND owner_state='PREPARED'
      RETURNING *`, [tenantId, taskId, lifecyclePath, ownerToken, startIdempotencyKey]);
    if (claimed.rows[0]) return { status: 'claimed', record: this.#routingRecord(claimed.rows[0]) };
    const currentRow = (await this.#query<RoutingRow>('claimTaskStart.current',
      'SELECT * FROM task_routing WHERE tenant_id=$1 AND task_id=$2', [tenantId, taskId])).rows[0];
    if (!currentRow) throw new TaskStoreError('claimTaskStart.missing');
    const current = this.#routingRecord(currentRow);
    if (current.lifecyclePath === lifecyclePath && current.ownerToken === ownerToken && current.startIdempotencyKey === startIdempotencyKey
      && (current.ownerState === 'STARTING' || current.ownerState === 'STARTED')) return { status: 'already_claimed', record: current };
    return { status: 'owner_conflict', record: current };
  }

  async markWorkflowStarted(tenantId: string, taskId: string, startedAt: string, ownerToken: string, startIdempotencyKey: string): Promise<void> {
    const result = await this.#query('markWorkflowStarted', `UPDATE task_routing SET status='started',workflow_started_at=$3,start_failure_code=NULL,
      owner_state='STARTED',owner_acquired_at=COALESCE(owner_acquired_at,$3),starting_at=COALESCE(starting_at,created_at)
      WHERE tenant_id=$1 AND task_id=$2 AND status IN ('start_pending','started') AND owner_state='STARTING'
        AND owner_token=$4 AND start_idempotency_key=$5`, [tenantId, taskId, startedAt, ownerToken, startIdempotencyKey]);
    if (result.rowCount !== 1) throw new TaskStoreError('markWorkflowStarted.missing');
  }

  async markTargetUnavailable(tenantId: string, taskId: string, failureCode: string, ownerToken: string, startIdempotencyKey: string): Promise<void> {
    const result = await this.#query('markTargetUnavailable', `UPDATE task_routing SET status='target_unavailable',workflow_started_at=NULL,start_failure_code=$3,
      owner_state='TARGET_UNAVAILABLE',last_start_error_code=$3
      WHERE tenant_id=$1 AND task_id=$2 AND status='start_pending' AND owner_state='STARTING'
        AND owner_token=$4 AND start_idempotency_key=$5`, [tenantId, taskId, failureCode, ownerToken, startIdempotencyKey]);
    if (result.rowCount !== 1) throw new TaskStoreError('markTargetUnavailable.missing');
  }

  async recordRoutingRejection(decision: RouteDecision): Promise<void> {
    if (!isRouteDecision(decision) || decision.rejectionCode !== 'ROUTING_UNAVAILABLE') throw new Error('INVALID_ROUTING_REJECTION');
    await this.#query('recordRoutingRejection', `INSERT INTO task_routing_rejection
      (decision_id,tenant_id,task_id,route_decision,rejection_code,decided_at) VALUES ($1,$2,$3,$4,$5,$6)
      ON CONFLICT (decision_id) DO NOTHING`,
    [decision.decisionId, decision.tenantId, decision.taskId, json(decision), decision.rejectionCode, decision.decidedAt]);
  }

  async listTaskViews(tenantId: string, filter: TaskListFilter = {}, now = new Date(), freshnessThresholdMs = 30_000): Promise<readonly TaskProjectionView[]> {
    const limit = filter.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isFinite(freshnessThresholdMs) || freshnessThresholdMs < 0) throw new Error('INVALID_TASK_LIST_FILTER');
    const rows = (await this.#query<TaskViewRow>('listTaskViews', `SELECT r.*,
      p.task_id AS projection_task_id,p.attempt,p.status AS projection_status,p.revision,p.projection_source,p.history_event_id,p.checkpoint_ref,p.artifact_ref,p.last_control_id,p.projection_updated_at,p.history_observed_at,p.failure_code AS projection_failure_code,p.failure_detail AS projection_failure_detail
      FROM task_routing r LEFT JOIN task_projection p ON p.tenant_id=r.tenant_id AND p.task_id=r.task_id
      WHERE r.tenant_id=$1 AND ($2::text IS NULL OR COALESCE(p.status,'running')=$2) AND ($3::text IS NULL OR r.task_type=$3)
        AND ($4::text IS NULL OR r.target_snapshot->>'environment'=$4)
      ORDER BY r.created_at DESC LIMIT $5`, [tenantId,filter.status ?? null,filter.taskType ?? null,filter.environment ?? null,limit])).rows;
    return rows.map((row) => this.#viewFromRow(row, now, freshnessThresholdMs));
  }

  async getTaskView(tenantId: string, taskId: string, now = new Date(), freshnessThresholdMs = 30_000): Promise<TaskProjectionView | undefined> {
    const rows = (await this.#query<TaskViewRow>('getTaskView', `SELECT r.*,
      p.task_id AS projection_task_id,p.attempt,p.status AS projection_status,p.revision,p.projection_source,p.history_event_id,p.checkpoint_ref,p.artifact_ref,p.last_control_id,p.projection_updated_at,p.history_observed_at,p.failure_code AS projection_failure_code,p.failure_detail AS projection_failure_detail
      FROM task_routing r LEFT JOIN task_projection p ON p.tenant_id=r.tenant_id AND p.task_id=r.task_id
      WHERE r.tenant_id=$1 AND r.task_id=$2`,[tenantId,taskId])).rows;
    return rows[0] === undefined ? undefined : this.#viewFromRow(rows[0],now,freshnessThresholdMs);
  }

  async updateTaskDescription(tenantId: string, taskId: string, description: string | null): Promise<boolean> {
    if (typeof tenantId !== 'string' || typeof taskId !== 'string') throw new TaskStoreError('updateTaskDescription.invalid');
    let value: string | null = null;
    if (description !== null) {
      if (typeof description !== 'string' || description.length > TASK_DESCRIPTION_MAX_LENGTH) {
        throw new TaskStoreError('updateTaskDescription.invalid');
      }
      const trimmed = description.trim();
      value = trimmed.length === 0 ? null : trimmed;
    }
    const result = await this.#query('updateTaskDescription',
      'UPDATE task_routing SET description=$3 WHERE tenant_id=$1 AND task_id=$2 RETURNING task_id',
      [tenantId, taskId, value]);
    return result.rowCount === 1;
  }

  async listTaskEvents(tenantId: string, taskId: string): Promise<readonly TaskProjectionEvent[]> {
    const rows = (await this.#query<QueryResultRow & { event_id:string;source_event_id:string;workflow_id:string;target_id:string;attempt:number;sequence:string|number;kind:'task'|'agent';event_type:string;occurred_at:Date|string;payload:Record<string,unknown> }>(
      'listTaskEvents','SELECT * FROM task_event_projection WHERE tenant_id=$1 AND task_id=$2 ORDER BY sequence,event_id',[tenantId,taskId])).rows;
    return rows.map((row) => ({schemaVersion:'1',eventId:row.event_id,sourceEventId:row.source_event_id,tenantId,taskId,workflowId:row.workflow_id,
      targetId:row.target_id,attempt:row.attempt,sequence:Number(row.sequence),kind:row.kind,type:row.event_type,occurredAt:iso(row.occurred_at),payload:row.payload}));
  }

  async listTaskArtifacts(tenantId: string, taskId: string): Promise<readonly TaskArtifactReference[]> {
    const rows = (await this.#query<QueryResultRow & { artifact_id:string;artifact_ref:string;attempt:number;name:string;media_type:string;role:string }>(
      'listTaskArtifacts','SELECT * FROM task_artifact_reference WHERE tenant_id=$1 AND task_id=$2 AND role=$3 ORDER BY artifact_id',[tenantId,taskId,'file'])).rows;
    return rows.map((row) => this.#artifactReference(taskId, row));
  }

  async getTaskArtifact(tenantId: string, taskId: string, artifactId: string): Promise<TaskArtifactReference | undefined> {
    const rows = (await this.#query<QueryResultRow & { artifact_id:string;artifact_ref:string;attempt:number;name:string;media_type:string;role:string }>(
      'getTaskArtifact','SELECT * FROM task_artifact_reference WHERE tenant_id=$1 AND task_id=$2 AND artifact_id=$3 LIMIT 1',[tenantId,taskId,artifactId])).rows;
    const row = rows[0];
    return row === undefined ? undefined : this.#artifactReference(taskId, row);
  }

  async getTaskArtifactBundle(tenantId: string, taskId: string): Promise<TaskArtifactReference | undefined> {
    const rows = (await this.#query<QueryResultRow & { artifact_id:string;artifact_ref:string;attempt:number;name:string;media_type:string;role:string }>(
      'getTaskArtifactBundle','SELECT * FROM task_artifact_reference WHERE tenant_id=$1 AND task_id=$2 AND role=$3 ORDER BY artifact_id LIMIT 1',[tenantId,taskId,'bundle'])).rows;
    const row = rows[0];
    return row === undefined ? undefined : this.#artifactReference(taskId, row);
  }

  #artifactReference(taskId: string, row: { artifact_id:string;artifact_ref:string;attempt:number;name:string;media_type:string;role:string }): TaskArtifactReference {
    const role = row.role === 'bundle' ? 'bundle' : 'file';
    return {artifactId:row.artifact_id,artifactRef:row.artifact_ref as TaskArtifactReference['artifactRef'],taskId,attempt:row.attempt,name:row.name,mediaType:row.media_type,role};
  }

  async listReconciliationCandidates(tenantId: string, limit: number, now: Date, freshnessThresholdMs: number): Promise<readonly ReconciliationCandidate[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('INVALID_RECONCILE_LIMIT');
    const staleBefore = new Date(now.getTime()-freshnessThresholdMs).toISOString();
    const rows = (await this.#query<RoutingRow>('listReconciliationCandidates', `SELECT r.* FROM task_routing r LEFT JOIN task_projection p
      ON p.tenant_id=r.tenant_id AND p.task_id=r.task_id WHERE r.tenant_id=$1 AND r.status='started'
      AND (p.task_id IS NULL OR p.projection_updated_at < $2 OR EXISTS (
        SELECT 1 FROM task_projection_repair_pending pending WHERE pending.tenant_id=r.tenant_id AND pending.task_id=r.task_id
      )) ORDER BY COALESCE(p.projection_updated_at,r.created_at),r.task_id LIMIT $3`,
    [tenantId,staleBefore,limit])).rows;
    return Promise.all(rows.map(async (row) => { const projection=await this.getProjection(tenantId,row.task_id);return {routing:this.#routingRecord(row),...(projection===undefined?{}:{projection})}; }));
  }

  async appendProjectionEvents(events: readonly TaskProjectionEvent[]): Promise<number> {
    let inserted = 0;
    for (const event of events) {
      const result = await this.#query('appendProjectionEvent',`INSERT INTO task_event_projection
        (tenant_id,task_id,event_id,source_event_id,workflow_id,target_id,attempt,sequence,kind,event_type,occurred_at,payload)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (tenant_id,task_id,source_event_id) DO NOTHING`,
      [event.tenantId,event.taskId,event.eventId,event.sourceEventId,event.workflowId,event.targetId,event.attempt,event.sequence,event.kind,event.type,event.occurredAt,json(event.payload)]);
      inserted += result.rowCount ?? 0;
      // Artifact rows are owned by writeRunOutput (bundle/file roles). Projection events must not
      // insert a competing base artifact_ref with name=task-output.
    }
    return inserted;
  }

  async appendRepairAudit(audit: ProjectionRepairAudit): Promise<void> {
    if(!this.#repairAuditWritesEnabled)throw new TaskStoreError('appendRepairAudit.injectedOutage');
    await this.#query('appendRepairAudit',`INSERT INTO task_projection_repair_audit
      (repair_id,tenant_id,task_id,workflow_id,target_id,snapshot_id,observed_history_event_id,outcome,retryable,repaired_event_count,previous_revision,repaired_revision,failure_code,repaired_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ON CONFLICT (repair_id) DO NOTHING`,
    [audit.repairId,audit.tenantId,audit.taskId,audit.workflowId,audit.targetId,audit.snapshotId,audit.observedHistoryEventId,audit.outcome,audit.retryable,
      audit.repairedEventCount,audit.previousRevision ?? null,audit.repairedRevision ?? null,audit.failureCode ?? null,audit.repairedAt]);
  }

  async listRepairAudits(tenantId: string, taskId: string): Promise<readonly ProjectionRepairAudit[]> {
    const rows = (await this.#query<QueryResultRow & { repair_id:string;workflow_id:string;target_id:string;snapshot_id:string;observed_history_event_id:string;outcome:ProjectionRepairAudit['outcome'];retryable:boolean;repaired_event_count:number;previous_revision:number|null;repaired_revision:number|null;failure_code:ProjectionRepairAudit['failureCode']|null;repaired_at:Date|string }>(
      'listRepairAudits','SELECT * FROM task_projection_repair_audit WHERE tenant_id=$1 AND task_id=$2 ORDER BY repair_sequence',[tenantId,taskId])).rows;
    return rows.map((row) => ({repairId:row.repair_id,tenantId,taskId,workflowId:row.workflow_id,targetId:row.target_id,snapshotId:row.snapshot_id,
      observedHistoryEventId:row.observed_history_event_id,outcome:row.outcome,retryable:row.retryable,repairedEventCount:row.repaired_event_count,
      ...(row.previous_revision===null?{}:{previousRevision:row.previous_revision}),...(row.repaired_revision===null?{}:{repairedRevision:row.repaired_revision}),
      ...(row.failure_code==null?{}:{failureCode:row.failure_code as NonNullable<ProjectionRepairAudit['failureCode']>}),repairedAt:iso(row.repaired_at)}));
  }

  #viewFromRow(row: TaskViewRow, now: Date, thresholdMs: number): TaskProjectionView {
    const routing = this.#routingRecord(row);
    const description = typeof row.description === 'string' && row.description.trim().length > 0 ? row.description : undefined;
    const timingBase = {
      createdAt: routing.createdAt,
      ...(routing.workflowStartedAt === undefined ? {} : { startedAt: routing.workflowStartedAt })
    };
    if (row.projection_task_id === null || row.projection_updated_at === undefined) return {
      taskId:routing.taskId,taskType:routing.taskType,workflowId:routing.workflowId,targetId:routing.snapshot.targetId,attempt:routing.startEnvelope.input.attempt ?? 1,status:'running',revision:0,
      ...(description===undefined?{}:{description}),
      ...timingBase,
      freshness:'unavailable',staleReason:routing.status==='target_unavailable'?'target_unavailable':'projection_unavailable',targetSnapshot:routing.snapshot,
      ...(routing.startEnvelope.input.sessionId?{sessionId:routing.startEnvelope.input.sessionId}:{}),...(routing.startEnvelope.input.runId?{runId:routing.startEnvelope.input.runId}:{}),
      ...(routing.startEnvelope.input.messageId?{messageId:routing.startEnvelope.input.messageId}:{})
    };
    const updatedAtIso = iso(row.projection_updated_at);
    const updatedAtMs = new Date(updatedAtIso).getTime();
    const age = Math.max(0,now.getTime()-updatedAtMs);
    const status = row.projection_status ?? 'running';
    // 终态投影已定稿、不会再被刷新，age 不代表漂移；只有非终态任务按新鲜度阈值判定。
    const terminal = status==='succeeded'||status==='failed'||status==='cancelled';
    const freshness = !terminal && age > thresholdMs ? 'stale' as const : 'fresh' as const;
    const startOriginMs = new Date(routing.workflowStartedAt ?? routing.createdAt).getTime();
    const durationMs = terminal && Number.isFinite(startOriginMs) && Number.isFinite(updatedAtMs)
      ? Math.max(0, updatedAtMs - startOriginMs)
      : undefined;
    return {taskId:routing.taskId,taskType:routing.taskType,workflowId:routing.workflowId,targetId:routing.snapshot.targetId,attempt:row.attempt ?? 1,
      status,revision:row.revision ?? 0,
      ...(description===undefined?{}:{description}),
      ...timingBase,
      ...(terminal ? { completedAt: updatedAtIso } : {}),
      ...(durationMs === undefined ? {} : { durationMs }),
      projectionUpdatedAt:updatedAtIso,freshness,
      ...(freshness==='stale'?{staleReason:'age_threshold_exceeded' as const}:{}),targetSnapshot:routing.snapshot,
      ...(routing.startEnvelope.input.sessionId?{sessionId:routing.startEnvelope.input.sessionId}:{}),
      ...(routing.startEnvelope.input.runId?{runId:routing.startEnvelope.input.runId}:{}),
      ...(routing.startEnvelope.input.messageId?{messageId:routing.startEnvelope.input.messageId}:{}),
      ...(row.checkpoint_ref?{checkpointRef:row.checkpoint_ref as NonNullable<TaskProjectionView['checkpointRef']>}:{}),...(row.artifact_ref?{artifactRef:row.artifact_ref as NonNullable<TaskProjectionView['artifactRef']>}:{}),
      ...(row.projection_failure_code?{failureCode:row.projection_failure_code}:{}),...(row.projection_failure_detail?{failureDetail:row.projection_failure_detail}:{})};
  }

  #routingRecord(row: RoutingRow): TaskRoutingRecord {
    const record: TaskRoutingRecord = {
      schemaVersion: '1', tenantId: row.tenant_id, taskId: row.task_id, workflowId: row.workflow_id,
      taskType: row.task_type, status: row.status, snapshot: row.target_snapshot as TaskRoutingRecord['snapshot'],
      decision: row.route_decision as RouteDecision, startEnvelope: row.start_envelope as TaskRoutingRecord['startEnvelope'], createdAt: iso(row.created_at),
      ...(row.workflow_started_at === null ? {} : { workflowStartedAt: iso(row.workflow_started_at) }),
      ...(row.start_failure_code === null ? {} : { startFailureCode: row.start_failure_code }),
      ...(row.lifecycle_path == null ? {} : { lifecyclePath: row.lifecycle_path }),
      ...(row.owner_token == null ? {} : { ownerToken: row.owner_token }),
      ...(row.owner_state == null ? {} : { ownerState: row.owner_state }),
      ...(row.start_idempotency_key == null ? {} : { startIdempotencyKey: row.start_idempotency_key }),
      ...(row.adapter_ref == null ? {} : { adapterRef: row.adapter_ref }),
      ...(row.runtime_ref == null ? {} : { runtimeRef: row.runtime_ref }),
      ...(row.logical_cursor == null ? {} : { logicalCursor: row.logical_cursor }),
      ...(row.prepared_at == null ? {} : { preparedAt: iso(row.prepared_at) }),
      ...(row.starting_at == null ? {} : { startingAt: iso(row.starting_at) }),
      ...(row.owner_acquired_at == null ? {} : { ownerAcquiredAt: iso(row.owner_acquired_at) }),
      ...(row.owner_released_at == null ? {} : { ownerReleasedAt: iso(row.owner_released_at) }),
      ...(row.last_owner_conflict_at == null ? {} : { lastOwnerConflictAt: iso(row.last_owner_conflict_at) }),
      ...(row.last_start_error_code == null ? {} : { lastStartErrorCode: row.last_start_error_code })
    };
    if (!isTaskRoutingRecord(record)) throw new TaskStoreError('getTaskRouting.invalid');
    return record;
  }

  async #query<R extends QueryResultRow = QueryResultRow>(operation: string, text: string, values?: readonly unknown[]) {
    try { return await this.#pool.query<R>(text, values as unknown[] | undefined); }
    catch (cause) { throw new TaskStoreError(operation, { cause }); }
  }
  async #projectionQuery<R extends QueryResultRow = QueryResultRow>(operation: string, text: string, values?: readonly unknown[]) {
    try { return await this.#projectionPool.query<R>(text, values as unknown[] | undefined); }
    catch (cause) { throw new TaskStoreError(operation, { cause }); }
  }

  async writePackageInput(record: TaskPackageInputRecord): Promise<{ readonly status: 'stored' | 'existing' }> {
    if (record === null || typeof record !== 'object' || typeof record.tenantId !== 'string' || typeof record.taskId !== 'string'
      || typeof record.releaseId !== 'string' || typeof record.releaseDigest !== 'string'
      || typeof record.assembledInput !== 'string' || record.assembledInput.length === 0
      || record.assetDigests === null || typeof record.assetDigests !== 'object') {
      throw new TaskStoreError('writePackageInput.invalid');
    }
    const inserted = await this.#query('writePackageInput.insert', `INSERT INTO task_package_input
      (tenant_id, task_id, release_id, release_digest, assembled_input, asset_digests, run_contract, resolved_runtime_env, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (tenant_id, task_id) DO NOTHING RETURNING tenant_id`,
    [record.tenantId, record.taskId, record.releaseId, record.releaseDigest, record.assembledInput, json(record.assetDigests), record.runContract === undefined ? null : json(record.runContract), record.resolvedRuntimeEnv === undefined ? null : json(record.resolvedRuntimeEnv), iso(record.createdAt)]);
    if (inserted.rowCount === 1) return { status: 'stored' };
    const existing = await this.#query<PackageInputRow>('writePackageInput.get', `SELECT
      tenant_id, task_id, release_id, release_digest, assembled_input, asset_digests, run_contract, resolved_runtime_env, created_at
      FROM task_package_input WHERE tenant_id=$1 AND task_id=$2`, [record.tenantId, record.taskId]);
    const row = existing.rows[0];
    if (row === undefined) throw new TaskStoreError('writePackageInput.missing');
    if (row.assembled_input !== record.assembledInput || row.release_id !== record.releaseId
      || row.release_digest !== record.releaseDigest || JSON.stringify(row.asset_digests) !== JSON.stringify(record.assetDigests)
      || JSON.stringify(row.run_contract ?? null) !== JSON.stringify(record.runContract ?? null)
      || JSON.stringify(row.resolved_runtime_env ?? null) !== JSON.stringify(record.resolvedRuntimeEnv ?? null)) {
      throw new TaskStoreError('writePackageInput.conflict');
    }
    return { status: 'existing' };
  }

  async getPackageInput(tenantId: string, taskId: string): Promise<TaskPackageInputRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof taskId !== 'string') throw new TaskStoreError('getPackageInput.invalid');
    const result = await this.#query<PackageInputRow>('getPackageInput', `SELECT
      tenant_id, task_id, release_id, release_digest, assembled_input, asset_digests, run_contract, resolved_runtime_env, created_at
      FROM task_package_input WHERE tenant_id=$1 AND task_id=$2`, [tenantId, taskId]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    const contract = row.run_contract;
    const typedContract = contract !== null && contract !== undefined
      ? contract as NonNullable<TaskPackageInputRecord['runContract']>
      : undefined;
    const resolvedEnv = row.resolved_runtime_env;
    const typedResolvedEnv = resolvedEnv !== null && resolvedEnv !== undefined
      ? resolvedEnv as ResolvedRuntimeEnvSnapshot
      : undefined;
    const record: TaskPackageInputRecord = {
      tenantId: row.tenant_id,
      taskId: row.task_id,
      releaseId: row.release_id,
      releaseDigest: row.release_digest,
      assembledInput: row.assembled_input,
      assetDigests: row.asset_digests as Readonly<Record<string, string>>,
      ...(typedContract === undefined ? {} : { runContract: typedContract }),
      ...(typedResolvedEnv === undefined ? {} : { resolvedRuntimeEnv: typedResolvedEnv }),
      createdAt: iso(row.created_at)
    };
    return record;
  }

  async listPackageRuns(tenantId: string, filter: TaskPackageRunIndexFilter): Promise<readonly TaskPackageRunIndexEntry[]> {
    if (typeof tenantId !== 'string' || filter === null || typeof filter !== 'object'
      || !Array.isArray(filter.releaseIds) || filter.releaseIds.some((releaseId) => typeof releaseId !== 'string' || releaseId.length === 0)
      || !Number.isInteger(filter.limit) || filter.limit < 1 || filter.limit > 100) {
      throw new TaskStoreError('listPackageRuns.invalid');
    }
    if (filter.releaseIds.length === 0) return [];
    const conditions: string[] = ['tenant_id=$1', 'release_id=ANY($2::text[])'];
    const params: unknown[] = [tenantId, filter.releaseIds];
    if (filter.taskName !== undefined && filter.taskName.length > 0) {
      params.push(filter.taskName);
      conditions.push(`run_contract->>'task'=$${params.length}`);
    }
    if (filter.scheduleId !== undefined && filter.scheduleId.length > 0) {
      params.push(filter.scheduleId);
      conditions.push(`run_contract->>'scheduleId'=$${params.length}`);
    }
    if (filter.source === 'schedule') {
      conditions.push(`(run_contract->>'triggerSource'='schedule' OR (run_contract->>'triggerSource' IS NULL AND task_id LIKE 'pkg-sched-%'))`);
    } else if (filter.source === 'manual') {
      conditions.push(`(run_contract->>'triggerSource'='manual' OR (run_contract->>'triggerSource' IS NULL AND task_id NOT LIKE 'pkg-sched-%'))`);
    }
    params.push(filter.limit);
    const result = await this.#query<PackageRunIndexRow>('listPackageRuns', `SELECT
      task_id, release_id, release_digest,
      run_contract->>'task' AS task_name,
      run_contract->>'scheduleId' AS schedule_id,
      run_contract->>'triggerSource' AS trigger_source,
      created_at
      FROM task_package_input
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, task_id DESC
      LIMIT $${params.length}`, params);
    return result.rows.map((row) => {
      const triggerSource =
        row.trigger_source === 'schedule' || row.trigger_source === 'manual' ? row.trigger_source : undefined;
      return {
        taskId: row.task_id,
        releaseId: row.release_id,
        releaseDigest: row.release_digest,
        ...(row.task_name ? { taskName: row.task_name } : {}),
        ...(row.schedule_id ? { scheduleId: row.schedule_id } : {}),
        ...(triggerSource ? { triggerSource } : {}),
        createdAt: iso(row.created_at),
      };
    });
  }

  #isFailedRunResultRow(row: RunOutputRow): boolean {
    if (row.package_bytes !== null || row.media_type !== 'application/json' || row.output === null) {
      return false;
    }
    try {
      const parsed = JSON.parse(row.output) as { readonly schemaVersion?: unknown; readonly status?: unknown };
      return parsed.schemaVersion === 'RunResult.v1' && parsed.status === 'failed';
    } catch {
      return false;
    }
  }

  async writeRunOutput(record: TaskRunOutputRecord): Promise<{ readonly status: 'stored' | 'existing' }> {
    if (record === null || typeof record !== 'object' || typeof record.tenantId !== 'string' || typeof record.taskId !== 'string'
      || typeof record.artifactRef !== 'string' || !record.artifactRef.startsWith('artifact://')
      || typeof record.mediaType !== 'string') {
      throw new TaskStoreError('writeRunOutput.invalid');
    }
    const textOutput = typeof record.output === 'string' && record.output.length > 0 ? record.output : undefined;
    const packageBytes = record.packageBytes !== undefined && record.packageBytes.byteLength > 0
      ? Buffer.from(record.packageBytes) : undefined;
    if (textOutput === undefined && packageBytes === undefined) throw new TaskStoreError('writeRunOutput.invalid');
    const manifest = record.fileManifest ?? (record.files ?? []).map((name) => ({ name, sizeBytes: 0, mediaType: record.mediaType }));
    const inserted = await this.#query('writeRunOutput.insert', `INSERT INTO task_run_output
      (tenant_id, task_id, artifact_ref, output, package_bytes, file_manifest, media_type, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (tenant_id, task_id) DO NOTHING RETURNING tenant_id`,
      [record.tenantId, record.taskId, record.artifactRef, textOutput ?? null, packageBytes ?? null, json(manifest), record.mediaType, iso(record.createdAt)]);
    const artifactId = `artifact-${record.artifactRef.split('/').slice(-2).join('-')}`;
    const packageName = packageBytes === undefined ? 'task-output' : 'output.tar.gz';
    // Plain text outputs are the deliverable (role=file). Packaged runs keep an internal bundle row
    // plus one file row per manifest entry.
    const baseRole = packageBytes === undefined ? 'file' : 'bundle';
    await this.#query('writeRunOutput.artifactRef', `INSERT INTO task_artifact_reference
      (tenant_id, task_id, artifact_id, artifact_ref, attempt, name, media_type, role) VALUES ($1,$2,$3,$4,1,$5,$6,$7)
      ON CONFLICT (tenant_id, task_id, artifact_ref) DO UPDATE SET
        name = EXCLUDED.name, media_type = EXCLUDED.media_type, role = EXCLUDED.role
        WHERE task_artifact_reference.role IS DISTINCT FROM EXCLUDED.role
           OR task_artifact_reference.name IS DISTINCT FROM EXCLUDED.name
           OR task_artifact_reference.media_type IS DISTINCT FROM EXCLUDED.media_type`,
      [record.tenantId, record.taskId, artifactId, record.artifactRef, packageName, record.mediaType, baseRole]);
    for (const entry of manifest) {
      await this.#query('writeRunOutput.artifactFile', `INSERT INTO task_artifact_reference
        (tenant_id, task_id, artifact_id, artifact_ref, attempt, name, media_type, role) VALUES ($1,$2,$3,$4,1,$5,$6,'file')
        ON CONFLICT (tenant_id, task_id, artifact_ref) DO UPDATE SET
          name = EXCLUDED.name, media_type = EXCLUDED.media_type, role = 'file'`,
        [record.tenantId, record.taskId, `${artifactId}-file-${entry.name}`, `${record.artifactRef}#file/${entry.name}`, entry.name, entry.mediaType]);
    }
    if (inserted.rowCount === 1) return { status: 'stored' };
    const existing = await this.#query<RunOutputRow>('writeRunOutput.get', `SELECT
      tenant_id, task_id, artifact_ref, output, package_bytes, file_manifest, media_type, created_at
      FROM task_run_output WHERE tenant_id=$1 AND task_id=$2`, [record.tenantId, record.taskId]);
    const row = existing.rows[0];
    if (row === undefined) throw new TaskStoreError('writeRunOutput.missing');
    if (this.#isFailedRunResultRow(row)) {
      await this.#query('writeRunOutput.overwriteFailed', `UPDATE task_run_output
        SET artifact_ref=$3, output=$4, package_bytes=$5, file_manifest=$6, media_type=$7, created_at=$8
        WHERE tenant_id=$1 AND task_id=$2`,
        [record.tenantId, record.taskId, record.artifactRef, textOutput ?? null, packageBytes ?? null, json(manifest), record.mediaType, iso(record.createdAt)]);
      return { status: 'stored' };
    }
    const existingBytes = row.package_bytes === null ? undefined : row.package_bytes;
    const sameText = (row.output ?? undefined) === textOutput;
    const samePackage = (existingBytes === undefined && packageBytes === undefined)
      || (existingBytes !== undefined && packageBytes !== undefined && existingBytes.equals(packageBytes));
    if (row.artifact_ref !== record.artifactRef || !sameText || !samePackage) {
      throw new TaskStoreError('writeRunOutput.conflict');
    }
    return { status: 'existing' };
  }

  async getRunOutput(tenantId: string, taskId: string): Promise<TaskRunOutputRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof taskId !== 'string') throw new TaskStoreError('getRunOutput.invalid');
    const result = await this.#query<RunOutputRow>('getRunOutput', `SELECT
      tenant_id, task_id, artifact_ref, output, package_bytes, file_manifest, media_type, created_at
      FROM task_run_output WHERE tenant_id=$1 AND task_id=$2`, [tenantId, taskId]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    const manifest = Array.isArray(row.file_manifest) ? row.file_manifest as TaskRunOutputRecord['fileManifest'] : undefined;
    const record: TaskRunOutputRecord = {
      tenantId: row.tenant_id,
      taskId: row.task_id,
      artifactRef: row.artifact_ref as TaskRunOutputRecord['artifactRef'],
      mediaType: row.media_type,
      createdAt: iso(row.created_at),
      ...(row.output === null || row.output.length === 0 ? {} : { output: row.output }),
      ...(row.package_bytes === null ? {} : { packageBytes: new Uint8Array(row.package_bytes) }),
      ...(manifest === undefined ? {} : { fileManifest: manifest, files: manifest.map((entry) => entry.name) })
    };
    return record;
  }

  async getRunAgentSettings(tenantId: string): Promise<RunAgentSettingsRecord | undefined> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('getRunAgentSettings.invalid');
    const result = await this.#query<RunAgentSettingsRow>('getRunAgentSettings', `SELECT
      tenant_id, default_provider, provider_connection_id, harnix_settings, updated_at, updated_by
      FROM run_agent_settings WHERE tenant_id=$1`, [tenantId]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    const hasConnection = row.default_provider === 'connection' && typeof row.provider_connection_id === 'string' && row.provider_connection_id.length > 0;
    const hasHarnix = row.harnix_settings !== null && row.harnix_settings !== undefined;
    // legacy 形态（default_provider 为 echo/auto/minimax 且无 harnix_settings）读取时归一为 unset，不写回。
    if (!hasConnection && !hasHarnix) {
      return undefined;
    }
    return {
      tenantId: row.tenant_id,
      ...(hasConnection ? { providerConnectionId: row.provider_connection_id! } : {}),
      ...(hasHarnix ? { harnixSettings: row.harnix_settings } : {}),
      updatedAt: iso(row.updated_at),
      updatedBy: row.updated_by
    };
  }

  async upsertRunAgentSettings(record: RunAgentSettingsRecord): Promise<{ readonly status: 'stored' | 'existing' }> {
    const hasConnection = typeof record?.providerConnectionId === 'string' && record.providerConnectionId.length > 0;
    const hasHarnix = record?.harnixSettings !== undefined && record.harnixSettings !== null;
    if (record === null || typeof record !== 'object' || typeof record.tenantId !== 'string'
      || (!hasConnection && !hasHarnix)
      || typeof record.updatedAt !== 'string' || typeof record.updatedBy !== 'string') {
      throw new TaskStoreError('upsertRunAgentSettings.invalid');
    }
    const upserted = await this.#query('upsertRunAgentSettings', `INSERT INTO run_agent_settings
      (tenant_id, default_provider, provider_connection_id, harnix_settings, updated_at, updated_by)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6)
      ON CONFLICT (tenant_id) DO UPDATE SET
        default_provider=EXCLUDED.default_provider,
        provider_connection_id=EXCLUDED.provider_connection_id,
        harnix_settings=EXCLUDED.harnix_settings,
        updated_at=EXCLUDED.updated_at,
        updated_by=EXCLUDED.updated_by
      RETURNING (xmax = 0) AS inserted`,
    [
      record.tenantId,
      hasConnection ? 'connection' : 'auto',
      hasConnection ? record.providerConnectionId! : null,
      hasHarnix ? JSON.stringify(record.harnixSettings) : null,
      iso(record.updatedAt),
      record.updatedBy
    ]);
    // 单例 upsert：无并发写者场景下同值重写视为 existing，语义与 package input 幂等一致。
    return { status: upserted.rows[0]?.inserted === true ? 'stored' : 'existing' };
  }

  #connectionOf(row: ProviderConnectionRow): ProviderConnectionRecord {
    return {
      tenantId: row.tenant_id,
      id: row.id,
      name: row.name,
      source: row.source,
      adapterKind: row.adapter_kind,
      baseUrl: row.base_url,
      modelId: row.model_id,
      models: connectionModels({ modelId: row.model_id, models: row.models ?? [] }),
      ...(row.provider_name === null ? {} : { providerName: row.provider_name }),
      ...(row.model_name === null ? {} : { modelName: row.model_name }),
      enabled: row.enabled,
      credentialPresent: row.credential_present,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by })
    };
  }

  async listProviderConnections(tenantId: string): Promise<readonly ProviderConnectionRecord[]> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('listProviderConnections.invalid');
    const result = await this.#query<ProviderConnectionRow>('listProviderConnections', `SELECT
      c.tenant_id, c.id, c.name, c.source, c.adapter_kind, c.base_url, c.model_id, c.models,
      c.provider_name, c.model_name, c.enabled, c.created_at, c.updated_at, c.updated_by,
      (k.connection_id IS NOT NULL) AS credential_present
      FROM provider_connections c
      LEFT JOIN provider_credentials k ON k.tenant_id = c.tenant_id AND k.connection_id = c.id
      WHERE c.tenant_id=$1 ORDER BY c.created_at, c.id`, [tenantId]);
    return result.rows.map((row) => this.#connectionOf(row));
  }

  async getProviderConnection(tenantId: string, id: string): Promise<ProviderConnectionRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof id !== 'string') throw new TaskStoreError('getProviderConnection.invalid');
    const result = await this.#query<ProviderConnectionRow>('getProviderConnection', `SELECT
      c.tenant_id, c.id, c.name, c.source, c.adapter_kind, c.base_url, c.model_id, c.models,
      c.provider_name, c.model_name, c.enabled, c.created_at, c.updated_at, c.updated_by,
      (k.connection_id IS NOT NULL) AS credential_present
      FROM provider_connections c
      LEFT JOIN provider_credentials k ON k.tenant_id = c.tenant_id AND k.connection_id = c.id
      WHERE c.tenant_id=$1 AND c.id=$2`, [tenantId, id]);
    const row = result.rows[0];
    return row === undefined ? undefined : this.#connectionOf(row);
  }

  #validateConnectionWrite(write: ProviderConnectionWrite): boolean {
    if (write === null || typeof write !== 'object') return false;
    if (typeof write.name !== 'string' || write.name.trim().length === 0 || write.name.length > 128) return false;
    if (write.source !== 'user' && write.source !== 'deployment-env') return false;
    if (write.adapterKind !== 'openai-compatible' && write.adapterKind !== 'anthropic') return false;
    // 存储层只挡明显非法（非 https 前缀）；完整公网端点校验在 API 层（isPublicHttpsUrl）。
    if (typeof write.baseUrl !== 'string' || !write.baseUrl.startsWith('https://') || write.baseUrl.length > 2_048) return false;
    if (typeof write.modelId !== 'string' || write.modelId.length === 0 || write.modelId.length > 256) return false;
    if (write.models !== undefined && (!Array.isArray(write.models) || normalizeConnectionModels(write.modelId, write.models) === undefined)) return false;
    if (typeof write.enabled !== 'boolean') return false;
    if (write.providerName !== undefined && (typeof write.providerName !== 'string' || write.providerName.length > 128)) return false;
    if (write.modelName !== undefined && (typeof write.modelName !== 'string' || write.modelName.length > 256)) return false;
    if (write.updatedBy !== undefined && (typeof write.updatedBy !== 'string' || write.updatedBy.length > 256)) return false;
    if (write.credential !== undefined) {
      const credential = write.credential;
      if (!Buffer.isBuffer(credential.ciphertext) || credential.ciphertext.length === 0) return false;
      if (!Number.isInteger(credential.keyVersion) || credential.keyVersion < 0) return false;
      if (typeof credential.updatedAt !== 'string') return false;
    }
    return true;
  }

  async createProviderConnection(tenantId: string, id: string, write: ProviderConnectionWrite, createdAt: string): Promise<ProviderConnectionRecord> {
    if (typeof tenantId !== 'string' || typeof id !== 'string' || id.length === 0 || id.length > 128
      || typeof createdAt !== 'string' || !this.#validateConnectionWrite(write)) {
      throw new TaskStoreError('createProviderConnection.invalid');
    }
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const inserted = await client.query<ProviderConnectionRow>(`INSERT INTO provider_connections
        (tenant_id, id, name, source, adapter_kind, base_url, model_id, provider_name, model_name, enabled, created_at, updated_at, updated_by, models)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$13)
        ON CONFLICT (tenant_id, id) DO NOTHING RETURNING
        tenant_id, id, name, source, adapter_kind, base_url, model_id, models, provider_name, model_name, enabled, created_at, updated_at, updated_by`,
      [tenantId, id, write.name.trim(), write.source, write.adapterKind, write.baseUrl, write.modelId,
        write.providerName ?? null, write.modelName ?? null, write.enabled, iso(createdAt), write.updatedBy ?? null,
        [...normalizeConnectionModels(write.modelId, write.models)!]]);
      if (inserted.rows[0] === undefined) throw new TaskStoreError('createProviderConnection.conflict');
      if (write.credential !== undefined) {
        await client.query(`INSERT INTO provider_credentials (tenant_id, connection_id, ciphertext, key_version, updated_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, connection_id) DO UPDATE SET
          ciphertext=EXCLUDED.ciphertext, key_version=EXCLUDED.key_version, updated_at=EXCLUDED.updated_at`,
        [tenantId, id, write.credential.ciphertext, write.credential.keyVersion, iso(write.credential.updatedAt)]);
      }
      await client.query('COMMIT');
      return this.#connectionOf({ ...inserted.rows[0]!, credential_present: write.credential !== undefined });
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (cause instanceof TaskStoreError) throw cause;
      throw new TaskStoreError('createProviderConnection', { cause });
    } finally {
      client.release();
    }
  }

  async updateProviderConnection(tenantId: string, id: string, write: ProviderConnectionWrite, updatedAt: string): Promise<ProviderConnectionRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof id !== 'string' || typeof updatedAt !== 'string' || !this.#validateConnectionWrite(write)) {
      throw new TaskStoreError('updateProviderConnection.invalid');
    }
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query<ProviderConnectionRow>(`UPDATE provider_connections SET
        name=$3, source=$4, adapter_kind=$5, base_url=$6, model_id=$7, provider_name=$8, model_name=$9,
        enabled=$10, updated_at=$11, updated_by=$12, models=COALESCE($13::text[], models)
        WHERE tenant_id=$1 AND id=$2 RETURNING
        tenant_id, id, name, source, adapter_kind, base_url, model_id, models, provider_name, model_name, enabled, created_at, updated_at, updated_by`,
      [tenantId, id, write.name.trim(), write.source, write.adapterKind, write.baseUrl, write.modelId,
        write.providerName ?? null, write.modelName ?? null, write.enabled, iso(updatedAt), write.updatedBy ?? null,
        // models 缺省 = 保留既有列表（旧客户端只改元数据时不清空）；读取时默认模型恒并入。
        write.models === undefined ? null : [...normalizeConnectionModels(write.modelId, write.models)!]]);
      const row = updated.rows[0];
      if (row === undefined) { await client.query('COMMIT'); return undefined; }
      let credentialPresent = false;
      if (write.credential !== undefined) {
        await client.query(`INSERT INTO provider_credentials (tenant_id, connection_id, ciphertext, key_version, updated_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, connection_id) DO UPDATE SET
          ciphertext=EXCLUDED.ciphertext, key_version=EXCLUDED.key_version, updated_at=EXCLUDED.updated_at`,
        [tenantId, id, write.credential.ciphertext, write.credential.keyVersion, iso(write.credential.updatedAt)]);
        credentialPresent = true;
      } else {
        const existing = await client.query('SELECT connection_id FROM provider_credentials WHERE tenant_id=$1 AND connection_id=$2', [tenantId, id]);
        credentialPresent = existing.rows[0] !== undefined;
      }
      await client.query('COMMIT');
      return this.#connectionOf({ ...row, credential_present: credentialPresent });
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new TaskStoreError('updateProviderConnection', { cause });
    } finally {
      client.release();
    }
  }

  async getProviderCredential(tenantId: string, id: string): Promise<ProviderCredentialSealed | undefined> {
    if (typeof tenantId !== 'string' || typeof id !== 'string') throw new TaskStoreError('getProviderCredential.invalid');
    const result = await this.#query<ProviderCredentialRow>('getProviderCredential', `SELECT
      ciphertext, key_version, updated_at FROM provider_credentials WHERE tenant_id=$1 AND connection_id=$2`, [tenantId, id]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return { ciphertext: row.ciphertext, keyVersion: row.key_version, updatedAt: iso(row.updated_at) };
  }

  async deleteProviderConnection(tenantId: string, id: string): Promise<boolean> {
    if (typeof tenantId !== 'string' || typeof id !== 'string') throw new TaskStoreError('deleteProviderConnection.invalid');
    const deleted = await this.#query('deleteProviderConnection', `DELETE FROM provider_connections
      WHERE tenant_id=$1 AND id=$2 RETURNING id`, [tenantId, id]);
    return deleted.rowCount === 1;
  }

  #sshTargetOf(row: SshTargetRow): SshTargetRecord {
    const rawChecks = typeof row.custom_checks === 'object' && row.custom_checks !== null && !Array.isArray(row.custom_checks)
      ? row.custom_checks as Record<string, unknown>
      : {};
    const customChecks: Record<string, string> = {};
    for (const [k, v] of Object.entries(rawChecks)) {
      if (typeof v === 'string') customChecks[k] = v;
    }
    return {
      tenantId: row.tenant_id,
      alias: row.alias,
      host: row.host,
      port: row.port,
      username: row.username,
      ...(row.known_host_entry === null ? {} : { knownHostEntry: row.known_host_entry }),
      customChecks,
      enabled: row.enabled,
      credentialPresent: row.credential_present,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async listSshTargets(tenantId: string): Promise<readonly SshTargetRecord[]> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('listSshTargets.invalid');
    const result = await this.#query<SshTargetRow>('listSshTargets', `SELECT
      t.tenant_id, t.alias, t.host, t.port, t.username, t.known_host_entry, t.custom_checks,
      t.enabled, t.created_at, t.updated_at, t.updated_by,
      (c.alias IS NOT NULL) AS credential_present
      FROM ssh_targets t
      LEFT JOIN ssh_credentials c ON c.tenant_id = t.tenant_id AND c.alias = t.alias
      WHERE t.tenant_id=$1 ORDER BY t.alias`, [tenantId]);
    return result.rows.map((row) => this.#sshTargetOf(row));
  }

  async getSshTarget(tenantId: string, alias: string): Promise<SshTargetRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof alias !== 'string') throw new TaskStoreError('getSshTarget.invalid');
    const result = await this.#query<SshTargetRow>('getSshTarget', `SELECT
      t.tenant_id, t.alias, t.host, t.port, t.username, t.known_host_entry, t.custom_checks,
      t.enabled, t.created_at, t.updated_at, t.updated_by,
      (c.alias IS NOT NULL) AS credential_present
      FROM ssh_targets t
      LEFT JOIN ssh_credentials c ON c.tenant_id = t.tenant_id AND c.alias = t.alias
      WHERE t.tenant_id=$1 AND t.alias=$2`, [tenantId, alias]);
    const row = result.rows[0];
    return row === undefined ? undefined : this.#sshTargetOf(row);
  }

  async upsertSshTarget(tenantId: string, alias: string, write: SshTargetWrite, nowIso: string): Promise<SshTargetRecord> {
    if (typeof tenantId !== 'string' || typeof alias !== 'string' || alias.length === 0 || typeof nowIso !== 'string' || write === null || typeof write !== 'object') {
      throw new TaskStoreError('upsertSshTarget.invalid');
    }
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const upserted = await client.query<SshTargetRow>(`INSERT INTO ssh_targets
        (tenant_id, alias, host, port, username, known_host_entry, custom_checks, enabled, created_at, updated_at, updated_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9,$10)
        ON CONFLICT (tenant_id, alias) DO UPDATE SET
          host=EXCLUDED.host,
          port=EXCLUDED.port,
          username=EXCLUDED.username,
          known_host_entry=EXCLUDED.known_host_entry,
          custom_checks=EXCLUDED.custom_checks,
          enabled=EXCLUDED.enabled,
          updated_at=EXCLUDED.updated_at,
          updated_by=EXCLUDED.updated_by
        RETURNING tenant_id, alias, host, port, username, known_host_entry, custom_checks, enabled, created_at, updated_at, updated_by, false AS credential_present`,
      [tenantId, alias, write.host, write.port, write.username, write.knownHostEntry ?? null,
        json(write.customChecks ?? {}), write.enabled, iso(nowIso), write.updatedBy ?? null]);
      let credentialPresent = false;
      if (write.credential !== undefined) {
        await client.query(`INSERT INTO ssh_credentials (tenant_id, alias, ciphertext, key_version, updated_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, alias) DO UPDATE SET
          ciphertext=EXCLUDED.ciphertext, key_version=EXCLUDED.key_version, updated_at=EXCLUDED.updated_at`,
        [tenantId, alias, write.credential.ciphertext, write.credential.keyVersion, iso(write.credential.updatedAt)]);
        credentialPresent = true;
      } else {
        const existing = await client.query('SELECT alias FROM ssh_credentials WHERE tenant_id=$1 AND alias=$2', [tenantId, alias]);
        credentialPresent = existing.rows[0] !== undefined;
      }
      await client.query('COMMIT');
      return this.#sshTargetOf({ ...upserted.rows[0]!, credential_present: credentialPresent });
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new TaskStoreError('upsertSshTarget', { cause });
    } finally {
      client.release();
    }
  }

  async getSshCredential(tenantId: string, alias: string): Promise<SshCredentialSealed | undefined> {
    if (typeof tenantId !== 'string' || typeof alias !== 'string') throw new TaskStoreError('getSshCredential.invalid');
    const result = await this.#query<ProviderCredentialRow>('getSshCredential', `SELECT
      ciphertext, key_version, updated_at FROM ssh_credentials WHERE tenant_id=$1 AND alias=$2`, [tenantId, alias]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return { ciphertext: row.ciphertext, keyVersion: row.key_version, updatedAt: iso(row.updated_at) };
  }

  async deleteSshTarget(tenantId: string, alias: string): Promise<boolean> {
    if (typeof tenantId !== 'string' || typeof alias !== 'string') throw new TaskStoreError('deleteSshTarget.invalid');
    const deleted = await this.#query('deleteSshTarget', `DELETE FROM ssh_targets
      WHERE tenant_id=$1 AND alias=$2 RETURNING alias`, [tenantId, alias]);
    return deleted.rowCount === 1;
  }

  #netProbeRuleOf(row: NetProbeRuleRow): NetProbeRuleRecord {
    return {
      tenantId: row.tenant_id,
      id: row.id,
      pattern: row.pattern,
      ports: row.ports,
      enabled: row.enabled,
      ...(row.description === null ? {} : { description: row.description }),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async listNetProbeRules(tenantId: string): Promise<readonly NetProbeRuleRecord[]> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('listNetProbeRules.invalid');
    const result = await this.#query<NetProbeRuleRow>('listNetProbeRules', `SELECT
      tenant_id, id, pattern, ports, enabled, description, created_at, updated_at, updated_by
      FROM net_probe_rules WHERE tenant_id=$1 ORDER BY id`, [tenantId]);
    return result.rows.map((row) => this.#netProbeRuleOf(row));
  }

  async upsertNetProbeRule(tenantId: string, id: string, write: NetProbeRuleWrite, nowIso: string): Promise<NetProbeRuleRecord> {
    if (typeof tenantId !== 'string' || typeof id !== 'string' || id.length === 0 || typeof nowIso !== 'string' || write === null || typeof write !== 'object') {
      throw new TaskStoreError('upsertNetProbeRule.invalid');
    }
    const result = await this.#query<NetProbeRuleRow>('upsertNetProbeRule', `INSERT INTO net_probe_rules
      (tenant_id, id, pattern, ports, enabled, description, created_at, updated_at, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8)
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        pattern=EXCLUDED.pattern,
        ports=EXCLUDED.ports,
        enabled=EXCLUDED.enabled,
        description=EXCLUDED.description,
        updated_at=EXCLUDED.updated_at,
        updated_by=EXCLUDED.updated_by
      RETURNING tenant_id, id, pattern, ports, enabled, description, created_at, updated_at, updated_by`,
    [tenantId, id, write.pattern, [...write.ports], write.enabled, write.description ?? null, iso(nowIso), write.updatedBy ?? null]);
    return this.#netProbeRuleOf(result.rows[0]!);
  }

  async deleteNetProbeRule(tenantId: string, id: string): Promise<boolean> {
    if (typeof tenantId !== 'string' || typeof id !== 'string') throw new TaskStoreError('deleteNetProbeRule.invalid');
    const deleted = await this.#query('deleteNetProbeRule', `DELETE FROM net_probe_rules
      WHERE tenant_id=$1 AND id=$2 RETURNING id`, [tenantId, id]);
    return deleted.rowCount === 1;
  }

  async listVaultSecrets(tenantId: string): Promise<readonly VaultSecretRecord[]> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('listVaultSecrets.invalid');
    const result = await this.#query<{
      tenant_id: string; name: string; description: string | null; tags: string[] | null;
      created_at: Date | string; updated_at: Date | string; updated_by: string | null;
      secret_present: boolean; key_version: number | null;
    }>('listVaultSecrets', `SELECT
      s.tenant_id, s.name, s.description, s.tags, s.created_at, s.updated_at, s.updated_by,
      (v.name IS NOT NULL) AS secret_present, v.key_version
      FROM vault_secrets s
      LEFT JOIN vault_secret_values v ON v.tenant_id = s.tenant_id AND v.name = s.name
      WHERE s.tenant_id=$1 ORDER BY s.name`, [tenantId]);
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      name: row.name,
      ...(row.description === null ? {} : { description: row.description }),
      tags: row.tags ?? [],
      secretPresent: row.secret_present,
      ...(row.key_version === null ? {} : { keyVersion: row.key_version }),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    }));
  }

  async getVaultSecret(tenantId: string, name: string): Promise<VaultSecretRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof name !== 'string') throw new TaskStoreError('getVaultSecret.invalid');
    const result = await this.#query<{
      tenant_id: string; name: string; description: string | null; tags: string[] | null;
      created_at: Date | string; updated_at: Date | string; updated_by: string | null;
      secret_present: boolean; key_version: number | null;
    }>('getVaultSecret', `SELECT
      s.tenant_id, s.name, s.description, s.tags, s.created_at, s.updated_at, s.updated_by,
      (v.name IS NOT NULL) AS secret_present, v.key_version
      FROM vault_secrets s
      LEFT JOIN vault_secret_values v ON v.tenant_id = s.tenant_id AND v.name = s.name
      WHERE s.tenant_id=$1 AND s.name=$2`, [tenantId, name]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return {
      tenantId: row.tenant_id,
      name: row.name,
      ...(row.description === null ? {} : { description: row.description }),
      tags: row.tags ?? [],
      secretPresent: row.secret_present,
      ...(row.key_version === null ? {} : { keyVersion: row.key_version }),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async upsertVaultSecret(tenantId: string, name: string, write: VaultSecretWrite, nowIso: string): Promise<VaultSecretRecord> {
    if (typeof tenantId !== 'string' || typeof name !== 'string' || name.length === 0 || typeof nowIso !== 'string' || write === null || typeof write !== 'object') {
      throw new TaskStoreError('upsertVaultSecret.invalid');
    }
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      const upserted = await client.query<{
        tenant_id: string; name: string; description: string | null; tags: string[] | null;
        created_at: Date | string; updated_at: Date | string; updated_by: string | null;
      }>(`INSERT INTO vault_secrets
        (tenant_id, name, description, tags, created_at, updated_at, updated_by)
        VALUES ($1,$2,$3,$4,$5,$5,$6)
        ON CONFLICT (tenant_id, name) DO UPDATE SET
          description=EXCLUDED.description,
          tags=EXCLUDED.tags,
          updated_at=EXCLUDED.updated_at,
          updated_by=EXCLUDED.updated_by
        RETURNING tenant_id, name, description, tags, created_at, updated_at, updated_by`,
      [tenantId, name, write.description ?? null, [...(write.tags ?? [])], iso(nowIso), write.updatedBy ?? null]);
      let secretPresent = false;
      let keyVersion: number | undefined;
      if (write.secret !== undefined) {
        await client.query(`INSERT INTO vault_secret_values (tenant_id, name, ciphertext, key_version, updated_at)
          VALUES ($1,$2,$3,$4,$5) ON CONFLICT (tenant_id, name) DO UPDATE SET
          ciphertext=EXCLUDED.ciphertext, key_version=EXCLUDED.key_version, updated_at=EXCLUDED.updated_at`,
        [tenantId, name, write.secret.ciphertext, write.secret.keyVersion, iso(write.secret.updatedAt)]);
        secretPresent = true;
        keyVersion = write.secret.keyVersion;
      } else {
        const existing = await client.query<{ key_version: number }>(
          'SELECT key_version FROM vault_secret_values WHERE tenant_id=$1 AND name=$2', [tenantId, name]
        );
        if (existing.rows[0] !== undefined) {
          secretPresent = true;
          keyVersion = existing.rows[0].key_version;
        }
      }
      await client.query('COMMIT');
      const row = upserted.rows[0]!;
      return {
        tenantId: row.tenant_id,
        name: row.name,
        ...(row.description === null ? {} : { description: row.description }),
        tags: row.tags ?? [],
        secretPresent,
        ...(keyVersion === undefined ? {} : { keyVersion }),
        createdAt: iso(row.created_at),
        updatedAt: iso(row.updated_at),
        ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
      };
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new TaskStoreError('upsertVaultSecret', { cause });
    } finally {
      client.release();
    }
  }

  async getVaultSecretValue(tenantId: string, name: string): Promise<VaultSecretSealed | undefined> {
    if (typeof tenantId !== 'string' || typeof name !== 'string') throw new TaskStoreError('getVaultSecretValue.invalid');
    const result = await this.#query<ProviderCredentialRow>('getVaultSecretValue', `SELECT
      ciphertext, key_version, updated_at FROM vault_secret_values WHERE tenant_id=$1 AND name=$2`, [tenantId, name]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return { ciphertext: row.ciphertext, keyVersion: row.key_version, updatedAt: iso(row.updated_at) };
  }

  async deleteVaultSecret(tenantId: string, name: string): Promise<boolean> {
    if (typeof tenantId !== 'string' || typeof name !== 'string') throw new TaskStoreError('deleteVaultSecret.invalid');
    const deleted = await this.#query('deleteVaultSecret', `DELETE FROM vault_secrets
      WHERE tenant_id=$1 AND name=$2 RETURNING name`, [tenantId, name]);
    return deleted.rowCount === 1;
  }

  #runtimeProfileOf(row: {
    tenant_id: string; id: string; name: string; description: string | null; config: unknown;
    is_default: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
  }): RuntimeProfileRecord {
    return {
      tenantId: row.tenant_id,
      id: row.id,
      name: row.name,
      ...(row.description === null ? {} : { description: row.description }),
      config: (typeof row.config === 'object' && row.config !== null ? row.config : {}) as TaskRuntimeEnvInput,
      isDefault: row.is_default,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async listRuntimeProfiles(tenantId: string): Promise<readonly RuntimeProfileRecord[]> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('listRuntimeProfiles.invalid');
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; description: string | null; config: unknown;
      is_default: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('listRuntimeProfiles', `SELECT
      tenant_id, id, name, description, config, is_default, created_at, updated_at, updated_by
      FROM runtime_profiles WHERE tenant_id=$1 ORDER BY is_default DESC, name ASC, id ASC`, [tenantId]);
    return result.rows.map((row) => this.#runtimeProfileOf(row));
  }

  async getRuntimeProfile(tenantId: string, id: string): Promise<RuntimeProfileRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof id !== 'string') throw new TaskStoreError('getRuntimeProfile.invalid');
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; description: string | null; config: unknown;
      is_default: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('getRuntimeProfile', `SELECT
      tenant_id, id, name, description, config, is_default, created_at, updated_at, updated_by
      FROM runtime_profiles WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
    return result.rows[0] === undefined ? undefined : this.#runtimeProfileOf(result.rows[0]);
  }

  async getDefaultRuntimeProfile(tenantId: string): Promise<RuntimeProfileRecord | undefined> {
    if (typeof tenantId !== 'string') throw new TaskStoreError('getDefaultRuntimeProfile.invalid');
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; description: string | null; config: unknown;
      is_default: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('getDefaultRuntimeProfile', `SELECT
      tenant_id, id, name, description, config, is_default, created_at, updated_at, updated_by
      FROM runtime_profiles WHERE tenant_id=$1 AND is_default=true LIMIT 1`, [tenantId]);
    return result.rows[0] === undefined ? undefined : this.#runtimeProfileOf(result.rows[0]);
  }

  async createRuntimeProfile(tenantId: string, id: string, write: RuntimeProfileWrite, nowIso: string): Promise<RuntimeProfileRecord> {
    if (typeof tenantId !== 'string' || typeof id !== 'string' || id.length === 0 || typeof nowIso !== 'string') {
      throw new TaskStoreError('createRuntimeProfile.invalid');
    }
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      if (write.isDefault === true) {
        await client.query('UPDATE runtime_profiles SET is_default=false WHERE tenant_id=$1 AND is_default=true', [tenantId]);
      }
      const inserted = await client.query<{
        tenant_id: string; id: string; name: string; description: string | null; config: unknown;
        is_default: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
      }>(`INSERT INTO runtime_profiles
        (tenant_id, id, name, description, config, is_default, created_at, updated_at, updated_by)
        VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$7,$8)
        RETURNING tenant_id, id, name, description, config, is_default, created_at, updated_at, updated_by`,
      [tenantId, id, write.name, write.description ?? null, json(write.config), write.isDefault ?? false, iso(nowIso), write.updatedBy ?? null]);
      await client.query('COMMIT');
      return this.#runtimeProfileOf(inserted.rows[0]!);
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new TaskStoreError('createRuntimeProfile', { cause });
    } finally {
      client.release();
    }
  }

  async updateRuntimeProfile(tenantId: string, id: string, write: RuntimeProfileWrite, nowIso: string): Promise<RuntimeProfileRecord | undefined> {
    if (typeof tenantId !== 'string' || typeof id !== 'string' || id.length === 0 || typeof nowIso !== 'string') {
      throw new TaskStoreError('updateRuntimeProfile.invalid');
    }
    const client = await this.#pool.connect();
    try {
      await client.query('BEGIN');
      if (write.isDefault === true) {
        await client.query('UPDATE runtime_profiles SET is_default=false WHERE tenant_id=$1 AND is_default=true AND id<>$2', [tenantId, id]);
      }
      const updated = await client.query<{
        tenant_id: string; id: string; name: string; description: string | null; config: unknown;
        is_default: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
      }>(`UPDATE runtime_profiles SET
        name=$3, description=$4, config=$5::jsonb, is_default=COALESCE($6, is_default), updated_at=$7, updated_by=$8
        WHERE tenant_id=$1 AND id=$2
        RETURNING tenant_id, id, name, description, config, is_default, created_at, updated_at, updated_by`,
      [tenantId, id, write.name, write.description ?? null, json(write.config), write.isDefault ?? null, iso(nowIso), write.updatedBy ?? null]);
      await client.query('COMMIT');
      return updated.rows[0] === undefined ? undefined : this.#runtimeProfileOf(updated.rows[0]);
    } catch (cause) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new TaskStoreError('updateRuntimeProfile', { cause });
    } finally {
      client.release();
    }
  }

  async deleteRuntimeProfile(tenantId: string, id: string): Promise<boolean> {
    if (typeof tenantId !== 'string' || typeof id !== 'string') throw new TaskStoreError('deleteRuntimeProfile.invalid');
    const deleted = await this.#query('deleteRuntimeProfile', `DELETE FROM runtime_profiles
      WHERE tenant_id=$1 AND id=$2 RETURNING id`, [tenantId, id]);
    return deleted.rowCount === 1;
  }

  async getAppRuntimeBinding(tenantId: string, appId: string): Promise<AppRuntimeBindingRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; app_id: string; profile_id: string | null; override: unknown;
      updated_at: Date | string; updated_by: string | null;
    }>('getAppRuntimeBinding', `SELECT tenant_id, app_id, profile_id, override, updated_at, updated_by
      FROM app_runtime_bindings WHERE tenant_id=$1 AND app_id=$2`, [tenantId, appId]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return {
      tenantId: row.tenant_id,
      appId: row.app_id,
      ...(row.profile_id === null ? {} : { profileId: row.profile_id }),
      override: (typeof row.override === 'object' && row.override !== null ? row.override : {}) as TaskRuntimeEnvInput,
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async upsertAppRuntimeBinding(tenantId: string, appId: string, write: AppRuntimeBindingWrite, nowIso: string): Promise<AppRuntimeBindingRecord> {
    const result = await this.#query<{
      tenant_id: string; app_id: string; profile_id: string | null; override: unknown;
      updated_at: Date | string; updated_by: string | null;
    }>('upsertAppRuntimeBinding', `INSERT INTO app_runtime_bindings
      (tenant_id, app_id, profile_id, override, updated_at, updated_by)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6)
      ON CONFLICT (tenant_id, app_id) DO UPDATE SET
        profile_id=EXCLUDED.profile_id, override=EXCLUDED.override, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by
      RETURNING tenant_id, app_id, profile_id, override, updated_at, updated_by`,
    [tenantId, appId, write.profileId ?? null, json(write.override), iso(nowIso), write.updatedBy ?? null]);
    const row = result.rows[0]!;
    return {
      tenantId: row.tenant_id,
      appId: row.app_id,
      ...(row.profile_id === null ? {} : { profileId: row.profile_id }),
      override: (typeof row.override === 'object' && row.override !== null ? row.override : {}) as TaskRuntimeEnvInput,
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async deleteAppRuntimeBinding(tenantId: string, appId: string): Promise<boolean> {
    const deleted = await this.#query('deleteAppRuntimeBinding', `DELETE FROM app_runtime_bindings
      WHERE tenant_id=$1 AND app_id=$2 RETURNING app_id`, [tenantId, appId]);
    return deleted.rowCount === 1;
  }

  async getScheduleRuntimeBinding(tenantId: string, scheduleId: string): Promise<ScheduleRuntimeBindingRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; schedule_id: string; profile_id: string | null; override: unknown;
      updated_at: Date | string; updated_by: string | null;
    }>('getScheduleRuntimeBinding', `SELECT tenant_id, schedule_id, profile_id, override, updated_at, updated_by
      FROM schedule_runtime_bindings WHERE tenant_id=$1 AND schedule_id=$2`, [tenantId, scheduleId]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return {
      tenantId: row.tenant_id,
      scheduleId: row.schedule_id,
      ...(row.profile_id === null ? {} : { profileId: row.profile_id }),
      override: (typeof row.override === 'object' && row.override !== null ? row.override : {}) as TaskRuntimeEnvInput,
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async upsertScheduleRuntimeBinding(tenantId: string, scheduleId: string, write: ScheduleRuntimeBindingWrite, nowIso: string): Promise<ScheduleRuntimeBindingRecord> {
    const result = await this.#query<{
      tenant_id: string; schedule_id: string; profile_id: string | null; override: unknown;
      updated_at: Date | string; updated_by: string | null;
    }>('upsertScheduleRuntimeBinding', `INSERT INTO schedule_runtime_bindings
      (tenant_id, schedule_id, profile_id, override, updated_at, updated_by)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6)
      ON CONFLICT (tenant_id, schedule_id) DO UPDATE SET
        profile_id=EXCLUDED.profile_id, override=EXCLUDED.override, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by
      RETURNING tenant_id, schedule_id, profile_id, override, updated_at, updated_by`,
    [tenantId, scheduleId, write.profileId ?? null, json(write.override), iso(nowIso), write.updatedBy ?? null]);
    const row = result.rows[0]!;
    return {
      tenantId: row.tenant_id,
      scheduleId: row.schedule_id,
      ...(row.profile_id === null ? {} : { profileId: row.profile_id }),
      override: (typeof row.override === 'object' && row.override !== null ? row.override : {}) as TaskRuntimeEnvInput,
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async deleteScheduleRuntimeBinding(tenantId: string, scheduleId: string): Promise<boolean> {
    const deleted = await this.#query('deleteScheduleRuntimeBinding', `DELETE FROM schedule_runtime_bindings
      WHERE tenant_id=$1 AND schedule_id=$2 RETURNING schedule_id`, [tenantId, scheduleId]);
    return deleted.rowCount === 1;
  }

  async writeStandaloneTaskInput(record: StandaloneTaskInputRecord): Promise<{ readonly status: 'stored' | 'existing' }> {
    const inserted = await this.#query('writeStandaloneTaskInput.insert', `INSERT INTO task_standalone_inputs
      (tenant_id, task_id, title, prompt, runtime_env, resolved_snapshot, created_at, created_by)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8)
      ON CONFLICT (tenant_id, task_id) DO NOTHING RETURNING task_id`,
    [record.tenantId, record.taskId, record.title, record.prompt,
      record.runtimeEnv === undefined ? null : json(record.runtimeEnv),
      json(record.resolvedSnapshot), iso(record.createdAt), record.createdBy ?? null]);
    return { status: inserted.rowCount === 1 ? 'stored' : 'existing' };
  }

  async getStandaloneTaskInput(tenantId: string, taskId: string): Promise<StandaloneTaskInputRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; task_id: string; title: string; prompt: string;
      runtime_env: unknown; resolved_snapshot: unknown; created_at: Date | string; created_by: string | null;
    }>('getStandaloneTaskInput', `SELECT tenant_id, task_id, title, prompt, runtime_env, resolved_snapshot, created_at, created_by
      FROM task_standalone_inputs WHERE tenant_id=$1 AND task_id=$2`, [tenantId, taskId]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return {
      tenantId: row.tenant_id,
      taskId: row.task_id,
      title: row.title,
      prompt: row.prompt,
      ...(row.runtime_env === null ? {} : { runtimeEnv: row.runtime_env as TaskRuntimeEnvInput }),
      resolvedSnapshot: row.resolved_snapshot as ResolvedRuntimeEnvSnapshot,
      createdAt: iso(row.created_at),
      ...(row.created_by === null ? {} : { createdBy: row.created_by }),
    };
  }

  async listRuntimeSkills(tenantId: string): Promise<readonly RuntimeSkillRecord[]> {
    const result = await this.#query<{
      tenant_id: string; slug: string; name: string; description: string; version: string;
      skill_md: string; assets: unknown; tags: string[] | null; source_kind: string; enabled: boolean;
      digest: string; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('listRuntimeSkills', `SELECT tenant_id, slug, name, description, version, skill_md, assets, tags, source_kind, enabled, digest, created_at, updated_at, updated_by
      FROM runtime_skills WHERE tenant_id=$1 ORDER BY updated_at DESC, slug ASC`, [tenantId]);
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      version: row.version,
      skillMd: row.skill_md,
      assets: Array.isArray(row.assets) ? (row.assets as RuntimeSkillAsset[]) : [],
      tags: Array.isArray(row.tags) ? row.tags : [],
      sourceKind: (row.source_kind === 'zip' || row.source_kind === 'directory' ? row.source_kind : 'manual') as RuntimeSkillSourceKind,
      enabled: row.enabled,
      digest: row.digest,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    }));
  }

  async getRuntimeSkill(tenantId: string, slug: string): Promise<RuntimeSkillRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; slug: string; name: string; description: string; version: string;
      skill_md: string; assets: unknown; tags: string[] | null; source_kind: string; enabled: boolean;
      digest: string; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('getRuntimeSkill', `SELECT tenant_id, slug, name, description, version, skill_md, assets, tags, source_kind, enabled, digest, created_at, updated_at, updated_by
      FROM runtime_skills WHERE tenant_id=$1 AND slug=$2`, [tenantId, slug]);
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return {
      tenantId: row.tenant_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      version: row.version,
      skillMd: row.skill_md,
      assets: Array.isArray(row.assets) ? (row.assets as RuntimeSkillAsset[]) : [],
      tags: Array.isArray(row.tags) ? row.tags : [],
      sourceKind: (row.source_kind === 'zip' || row.source_kind === 'directory' ? row.source_kind : 'manual') as RuntimeSkillSourceKind,
      enabled: row.enabled,
      digest: row.digest,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async upsertRuntimeSkill(tenantId: string, slug: string, write: RuntimeSkillWrite, nowIso: string): Promise<RuntimeSkillRecord> {
    const result = await this.#query<{
      tenant_id: string; slug: string; name: string; description: string; version: string;
      skill_md: string; assets: unknown; tags: string[] | null; source_kind: string; enabled: boolean;
      digest: string; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('upsertRuntimeSkill', `INSERT INTO runtime_skills
      (tenant_id, slug, name, description, version, skill_md, assets, tags, source_kind, enabled, digest, created_at, updated_at, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$12,$13)
      ON CONFLICT (tenant_id, slug) DO UPDATE SET
        name=EXCLUDED.name, description=EXCLUDED.description, version=EXCLUDED.version,
        skill_md=EXCLUDED.skill_md, assets=EXCLUDED.assets, tags=EXCLUDED.tags,
        source_kind=EXCLUDED.source_kind, enabled=EXCLUDED.enabled, digest=EXCLUDED.digest,
        updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by
      RETURNING tenant_id, slug, name, description, version, skill_md, assets, tags, source_kind, enabled, digest, created_at, updated_at, updated_by`,
    [
      tenantId, slug, write.name, write.description ?? '', write.version ?? '1.0.0',
      write.skillMd, json(write.assets ?? []), [...(write.tags ?? [])],
      write.sourceKind ?? 'manual', write.enabled ?? true, write.digest, iso(nowIso), write.updatedBy ?? null,
    ]);
    const row = result.rows[0]!;
    return {
      tenantId: row.tenant_id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      version: row.version,
      skillMd: row.skill_md,
      assets: Array.isArray(row.assets) ? (row.assets as RuntimeSkillAsset[]) : [],
      tags: Array.isArray(row.tags) ? row.tags : [],
      sourceKind: (row.source_kind === 'zip' || row.source_kind === 'directory' ? row.source_kind : 'manual') as RuntimeSkillSourceKind,
      enabled: row.enabled,
      digest: row.digest,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async deleteRuntimeSkill(tenantId: string, slug: string): Promise<boolean> {
    const deleted = await this.#query('deleteRuntimeSkill', `DELETE FROM runtime_skills
      WHERE tenant_id=$1 AND slug=$2 RETURNING slug`, [tenantId, slug]);
    return deleted.rowCount === 1;
  }

  #mapMcpServerRow(row: {
    tenant_id: string; id: string; name: string; transport: string;
    endpoint_url: string | null; command: string | null; args: unknown;
    headers_template: unknown; env_template: unknown;
    tool_allowlist: string[] | null; tool_denylist: string[] | null;
    timeout_ms: number; enabled: boolean; cached_tools: unknown;
    last_probed_at: Date | string | null; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
  }): McpServerRecord {
    const transport: McpServerTransport =
      row.transport === 'sse' || row.transport === 'stdio' ? row.transport : 'streamable-http';
    return {
      tenantId: row.tenant_id,
      id: row.id,
      name: row.name,
      transport,
      ...(row.endpoint_url === null ? {} : { endpointUrl: row.endpoint_url }),
      ...(row.command === null ? {} : { command: row.command }),
      args: Array.isArray(row.args) ? (row.args as string[]) : [],
      headersTemplate: (typeof row.headers_template === 'object' && row.headers_template !== null && !Array.isArray(row.headers_template)
        ? row.headers_template
        : {}) as Readonly<Record<string, string>>,
      envTemplate: (typeof row.env_template === 'object' && row.env_template !== null && !Array.isArray(row.env_template)
        ? row.env_template
        : {}) as Readonly<Record<string, string>>,
      toolAllowlist: Array.isArray(row.tool_allowlist) ? row.tool_allowlist : [],
      toolDenylist: Array.isArray(row.tool_denylist) ? row.tool_denylist : [],
      timeoutMs: row.timeout_ms,
      enabled: row.enabled,
      cachedTools: Array.isArray(row.cached_tools) ? (row.cached_tools as McpServerToolSummary[]) : [],
      ...(row.last_probed_at === null ? {} : { lastProbedAt: iso(row.last_probed_at) }),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async listMcpServers(tenantId: string): Promise<readonly McpServerRecord[]> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; transport: string;
      endpoint_url: string | null; command: string | null; args: unknown;
      headers_template: unknown; env_template: unknown;
      tool_allowlist: string[] | null; tool_denylist: string[] | null;
      timeout_ms: number; enabled: boolean; cached_tools: unknown;
      last_probed_at: Date | string | null; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('listMcpServers', `SELECT tenant_id, id, name, transport, endpoint_url, command, args, headers_template, env_template,
      tool_allowlist, tool_denylist, timeout_ms, enabled, cached_tools, last_probed_at, created_at, updated_at, updated_by
      FROM mcp_servers WHERE tenant_id=$1 ORDER BY updated_at DESC, id ASC`, [tenantId]);
    return result.rows.map((r) => this.#mapMcpServerRow(r));
  }

  async getMcpServer(tenantId: string, id: string): Promise<McpServerRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; transport: string;
      endpoint_url: string | null; command: string | null; args: unknown;
      headers_template: unknown; env_template: unknown;
      tool_allowlist: string[] | null; tool_denylist: string[] | null;
      timeout_ms: number; enabled: boolean; cached_tools: unknown;
      last_probed_at: Date | string | null; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('getMcpServer', `SELECT tenant_id, id, name, transport, endpoint_url, command, args, headers_template, env_template,
      tool_allowlist, tool_denylist, timeout_ms, enabled, cached_tools, last_probed_at, created_at, updated_at, updated_by
      FROM mcp_servers WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
    const row = result.rows[0];
    return row === undefined ? undefined : this.#mapMcpServerRow(row);
  }

  async upsertMcpServer(tenantId: string, id: string, write: McpServerWrite, nowIso: string): Promise<McpServerRecord> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; transport: string;
      endpoint_url: string | null; command: string | null; args: unknown;
      headers_template: unknown; env_template: unknown;
      tool_allowlist: string[] | null; tool_denylist: string[] | null;
      timeout_ms: number; enabled: boolean; cached_tools: unknown;
      last_probed_at: Date | string | null; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('upsertMcpServer', `INSERT INTO mcp_servers
      (tenant_id, id, name, transport, endpoint_url, command, args, headers_template, env_template,
       tool_allowlist, tool_denylist, timeout_ms, enabled, created_at, updated_at, updated_by)
      VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$14,$15)
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        name=EXCLUDED.name, transport=EXCLUDED.transport, endpoint_url=EXCLUDED.endpoint_url,
        command=EXCLUDED.command, args=EXCLUDED.args, headers_template=EXCLUDED.headers_template,
        env_template=EXCLUDED.env_template, tool_allowlist=EXCLUDED.tool_allowlist,
        tool_denylist=EXCLUDED.tool_denylist, timeout_ms=EXCLUDED.timeout_ms, enabled=EXCLUDED.enabled,
        updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by
      RETURNING tenant_id, id, name, transport, endpoint_url, command, args, headers_template, env_template,
        tool_allowlist, tool_denylist, timeout_ms, enabled, cached_tools, last_probed_at, created_at, updated_at, updated_by`,
    [
      tenantId, id, write.name, write.transport, write.endpointUrl ?? null, write.command ?? null,
      json(write.args ?? []), json(write.headersTemplate ?? {}), json(write.envTemplate ?? {}),
      [...(write.toolAllowlist ?? [])], [...(write.toolDenylist ?? [])],
      write.timeoutMs ?? 15_000, write.enabled ?? true, iso(nowIso), write.updatedBy ?? null,
    ]);
    return this.#mapMcpServerRow(result.rows[0]!);
  }

  async updateMcpServerProbe(
    tenantId: string,
    id: string,
    cachedTools: readonly McpServerToolSummary[],
    probedAtIso: string
  ): Promise<McpServerRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; transport: string;
      endpoint_url: string | null; command: string | null; args: unknown;
      headers_template: unknown; env_template: unknown;
      tool_allowlist: string[] | null; tool_denylist: string[] | null;
      timeout_ms: number; enabled: boolean; cached_tools: unknown;
      last_probed_at: Date | string | null; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('updateMcpServerProbe', `UPDATE mcp_servers
      SET cached_tools=$3::jsonb, last_probed_at=$4, updated_at=$4
      WHERE tenant_id=$1 AND id=$2
      RETURNING tenant_id, id, name, transport, endpoint_url, command, args, headers_template, env_template,
        tool_allowlist, tool_denylist, timeout_ms, enabled, cached_tools, last_probed_at, created_at, updated_at, updated_by`,
    [tenantId, id, json(cachedTools), iso(probedAtIso)]);
    const row = result.rows[0];
    return row === undefined ? undefined : this.#mapMcpServerRow(row);
  }

  async deleteMcpServer(tenantId: string, id: string): Promise<boolean> {
    const deleted = await this.#query('deleteMcpServer', `DELETE FROM mcp_servers
      WHERE tenant_id=$1 AND id=$2 RETURNING id`, [tenantId, id]);
    return deleted.rowCount === 1;
  }

  #mapNotificationChannelRow(row: {
    tenant_id: string; id: string; name: string; kind: string; config: unknown;
    enabled: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
  }): NotificationChannelRecord {
    const kind: NotificationChannelKind =
      row.kind === 'hela' || row.kind === 'feishu' || row.kind === 'dingtalk' ? row.kind : 'webhook';
    return {
      tenantId: row.tenant_id,
      id: row.id,
      name: row.name,
      kind,
      config: (typeof row.config === 'object' && row.config !== null && !Array.isArray(row.config)
        ? row.config
        : {}) as Readonly<Record<string, unknown>>,
      enabled: row.enabled,
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      ...(row.updated_by === null ? {} : { updatedBy: row.updated_by }),
    };
  }

  async listNotificationChannels(tenantId: string): Promise<readonly NotificationChannelRecord[]> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; kind: string; config: unknown;
      enabled: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('listNotificationChannels', `SELECT tenant_id, id, name, kind, config, enabled, created_at, updated_at, updated_by
      FROM notification_channels WHERE tenant_id=$1 ORDER BY updated_at DESC, id ASC`, [tenantId]);
    return result.rows.map((r) => this.#mapNotificationChannelRow(r));
  }

  async getNotificationChannel(tenantId: string, id: string): Promise<NotificationChannelRecord | undefined> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; kind: string; config: unknown;
      enabled: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('getNotificationChannel', `SELECT tenant_id, id, name, kind, config, enabled, created_at, updated_at, updated_by
      FROM notification_channels WHERE tenant_id=$1 AND id=$2`, [tenantId, id]);
    const row = result.rows[0];
    return row === undefined ? undefined : this.#mapNotificationChannelRow(row);
  }

  async upsertNotificationChannel(tenantId: string, id: string, write: NotificationChannelWrite, nowIso: string): Promise<NotificationChannelRecord> {
    const result = await this.#query<{
      tenant_id: string; id: string; name: string; kind: string; config: unknown;
      enabled: boolean; created_at: Date | string; updated_at: Date | string; updated_by: string | null;
    }>('upsertNotificationChannel', `INSERT INTO notification_channels
      (tenant_id, id, name, kind, config, enabled, created_at, updated_at, updated_by)
      VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$7,$8)
      ON CONFLICT (tenant_id, id) DO UPDATE SET
        name=EXCLUDED.name, kind=EXCLUDED.kind, config=EXCLUDED.config,
        enabled=EXCLUDED.enabled, updated_at=EXCLUDED.updated_at, updated_by=EXCLUDED.updated_by
      RETURNING tenant_id, id, name, kind, config, enabled, created_at, updated_at, updated_by`,
    [tenantId, id, write.name, write.kind, json(write.config), write.enabled ?? true, iso(nowIso), write.updatedBy ?? null]);
    return this.#mapNotificationChannelRow(result.rows[0]!);
  }

  async deleteNotificationChannel(tenantId: string, id: string): Promise<boolean> {
    const deleted = await this.#query('deleteNotificationChannel', `DELETE FROM notification_channels
      WHERE tenant_id=$1 AND id=$2 RETURNING id`, [tenantId, id]);
    return deleted.rowCount === 1;
  }

  async appendNotificationDelivery(tenantId: string, write: NotificationDeliveryWrite): Promise<NotificationDeliveryRecord> {
    const result = await this.#query<{
      tenant_id: string; id: string; channel_id: string; task_id: string | null;
      trigger_kind: string; severity: string; status: string;
      http_status: number | null; error_message: string | null; payload_preview: string | null; created_at: Date | string;
    }>('appendNotificationDelivery', `INSERT INTO notification_deliveries
      (tenant_id, id, channel_id, task_id, trigger_kind, severity, status, http_status, error_message, payload_preview, created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING tenant_id, id, channel_id, task_id, trigger_kind, severity, status, http_status, error_message, payload_preview, created_at`,
    [
      tenantId, write.id, write.channelId, write.taskId ?? null,
      write.triggerKind, write.severity, write.status,
      write.httpStatus ?? null, write.errorMessage ?? null, write.payloadPreview ?? null, iso(write.createdAt),
    ]);
    const row = result.rows[0]!;
    return {
      tenantId: row.tenant_id,
      id: row.id,
      channelId: row.channel_id,
      ...(row.task_id === null ? {} : { taskId: row.task_id }),
      triggerKind: row.trigger_kind as NotificationTriggerKind,
      severity: row.severity as NotificationSeverity,
      status: row.status as NotificationDeliveryStatus,
      ...(row.http_status === null ? {} : { httpStatus: row.http_status }),
      ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
      ...(row.payload_preview === null ? {} : { payloadPreview: row.payload_preview }),
      createdAt: iso(row.created_at),
    };
  }

  async listNotificationDeliveries(tenantId: string, filter?: NotificationDeliveryFilter): Promise<readonly NotificationDeliveryRecord[]> {
    const conds = ['tenant_id=$1'];
    const params: unknown[] = [tenantId];
    if (filter?.taskId) {
      params.push(filter.taskId);
      conds.push(`task_id=$${params.length}`);
    }
    if (filter?.channelId) {
      params.push(filter.channelId);
      conds.push(`channel_id=$${params.length}`);
    }
    const limit = Math.min(Math.max(filter?.limit ?? 50, 1), 200);
    params.push(limit);
    const result = await this.#query<{
      tenant_id: string; id: string; channel_id: string; task_id: string | null;
      trigger_kind: string; severity: string; status: string;
      http_status: number | null; error_message: string | null; payload_preview: string | null; created_at: Date | string;
    }>('listNotificationDeliveries', `SELECT tenant_id, id, channel_id, task_id, trigger_kind, severity, status, http_status, error_message, payload_preview, created_at
      FROM notification_deliveries WHERE ${conds.join(' AND ')} ORDER BY created_at DESC LIMIT $${params.length}`, params);
    return result.rows.map((row) => ({
      tenantId: row.tenant_id,
      id: row.id,
      channelId: row.channel_id,
      ...(row.task_id === null ? {} : { taskId: row.task_id }),
      triggerKind: row.trigger_kind as NotificationTriggerKind,
      severity: row.severity as NotificationSeverity,
      status: row.status as NotificationDeliveryStatus,
      ...(row.http_status === null ? {} : { httpStatus: row.http_status }),
      ...(row.error_message === null ? {} : { errorMessage: row.error_message }),
      ...(row.payload_preview === null ? {} : { payloadPreview: row.payload_preview }),
      createdAt: iso(row.created_at),
    }));
  }
}

export type {
  SshTargetStore,
  NetProbeRuleStore,
  VaultSecretStore,
  RuntimeProfileStore,
  AppRuntimeBindingStore,
  ScheduleRuntimeBindingStore,
  StandaloneTaskInputStore,
  RuntimeSkillStore,
  McpServerStore,
  NotificationStore,
};
