import { bundleWorkflowCode, Worker, type NativeConnection, type WorkerStatus } from '@temporalio/worker';
import { PostgresAgentAuthorityStore, PostgresConsumptionLedger, PostgresScheduleStore } from '@sage/agent-state-postgres';
import type { AgentTaskSpecStorePort } from '@sage/platform-ports';
import {
  resolveRuntimeEnv,
  TASK_NAMESPACE,
  type AppRuntimeBindingRecord,
  type ResolvedRuntimeEnvSnapshot,
  type RunAgentSettingsRecord,
  type RuntimeProfileRecord,
  type ScheduleRuntimeBindingRecord,
} from '@sage/task-domain';
import { normalizeHarnixSettings } from '@sage/local-runtime';
import { buildSnapshotEgressConnector, LOCAL_EGRESS_ALLOWLIST_ENV } from '@sage/tool-runtime';
import type { SecretBackend } from '@sage/secret-vault';
import { SCHEDULE_DISPATCHER_TASK_QUEUE } from '@sage/temporal-schedules';
import { createScheduleDispatcherActivities, type DispatcherReleaseResolution, type DispatcherReleaseResolver } from './schedule-activities.js';
import type { PostgresTaskStore } from '@sage/task-store-postgres';

/**
 * Dispatcher worker：轮询 `sage-schedule-dispatcher-v1` 队列执行 ScheduleTriggerDispatcher.v1。
 * 控制面数据（schedule 记录/触发事件/账本/spec）与 API 共享 Postgres 权威；
 * Release 解析经 API 内部端点（service token），保持 registry 单一写入方。
 */

export interface ScheduleDispatcherConfig {
  readonly enabled: boolean;
  readonly tenantId: string;
  readonly postgresUrl: string;
  readonly temporalAddress: string;
  readonly apiBaseUrl: string;
  readonly serviceToken?: string;
  readonly egressAllowlist?: string;
  readonly buildId: string;
}

export const readScheduleDispatcherConfig = (environment: Readonly<Record<string, string | undefined>>, fallback: { readonly tenantId: string; readonly postgresUrl: string; readonly temporalAddress: string }): ScheduleDispatcherConfig => ({
  enabled: environment.SAGE_SCHEDULE_DISPATCH_ENABLED === '1',
  tenantId: environment.SAGE_TENANT_ID ?? fallback.tenantId,
  postgresUrl: environment.SAGE_POSTGRES_URL ?? fallback.postgresUrl,
  temporalAddress: environment.SAGE_TEMPORAL_ADDRESS ?? fallback.temporalAddress,
  apiBaseUrl: environment.SAGE_API_BASE_URL ?? 'http://127.0.0.1:9610',
  ...(environment.SAGE_SERVICE_TOKEN === undefined || environment.SAGE_SERVICE_TOKEN === '' ? {} : { serviceToken: environment.SAGE_SERVICE_TOKEN }),
  ...(environment.SAGE_PACKAGE_SNAPSHOT_EGRESS_ALLOWLIST === undefined ? {} : { egressAllowlist: environment.SAGE_PACKAGE_SNAPSHOT_EGRESS_ALLOWLIST }),
  buildId: environment.SAGE_SCHEDULE_DISPATCHER_BUILD_ID ?? 'sage-schedule-dispatcher-v1'
});

const httpReleaseResolver = (config: ScheduleDispatcherConfig): DispatcherReleaseResolver => {
  const resolve = async (tenantId: string, releaseId: string, follow: boolean): Promise<DispatcherReleaseResolution | undefined> => {
    const response = await fetch(`${config.apiBaseUrl}/internal/schedule-dispatch/releases/${encodeURIComponent(releaseId)}${follow ? '?follow=1' : ''}`, {
      headers: { ...(config.serviceToken === undefined ? {} : { authorization: `Bearer ${config.serviceToken}` }) },
      signal: AbortSignal.timeout(10_000)
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`SCHEDULE_RELEASE_UNRESOLVABLE: dispatch resolver HTTP ${response.status}`);
    return await response.json() as DispatcherReleaseResolution;
  };
  return {
    resolveRelease: (tenantId, releaseId) => resolve(tenantId, releaseId, false),
    resolveFollowRelease: (tenantId, anchorReleaseId) => resolve(tenantId, anchorReleaseId, true)
  };
};

export interface ScheduleRunStartInput {
  readonly taskId: string;
  readonly inputRef: string;
  readonly slice?: { readonly maxTurns: number; readonly maxToolCalls: number; readonly maxTokens: number; readonly timeoutMs: number };
}

/** 经 agent-api 内部控制面启动定时任务，确保落盘 task_routing 并使用统一的 workflowId 规则。 */
export const httpScheduleRunStarter = (
  config: Pick<ScheduleDispatcherConfig, 'apiBaseUrl' | 'serviceToken'>,
  fetchImpl: typeof fetch = fetch
) => async (input: ScheduleRunStartInput): Promise<void> => {
  const response = await fetchImpl(`${config.apiBaseUrl}/internal/schedule-dispatch/runs`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(config.serviceToken === undefined ? {} : { authorization: `Bearer ${config.serviceToken}` })
    },
    body: JSON.stringify({
      taskId: input.taskId,
      inputRef: input.inputRef,
      ...(input.slice === undefined ? {} : { slice: input.slice })
    }),
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`SCHEDULE_RUN_START_FAILED: dispatch start HTTP ${response.status}${detail ? `: ${detail.slice(0, 256)}` : ''}`);
  }
};

export interface ScheduleDispatcherRuntime {
  readonly worker: Worker;
  readonly ready: (status: WorkerStatus) => boolean;
  readonly shutdown: () => void;
}

/** 5 层无损合并：全局默认 → Profile → App 绑定 → Schedule 绑定（与 agent-api 共享同一合并规则）。 */
export function resolveScheduleRuntimeEnvSnapshot(input: {
  readonly settings?: RunAgentSettingsRecord;
  readonly profile?: RuntimeProfileRecord;
  readonly appBinding?: AppRuntimeBindingRecord;
  readonly scheduleBinding?: ScheduleRuntimeBindingRecord;
}): ResolvedRuntimeEnvSnapshot | undefined {
  const { settings, profile, appBinding, scheduleBinding } = input;
  if (!profile && !appBinding && !scheduleBinding) return undefined;
  let defaultKind: 'native' | 'pi' | 'acp' = 'native';
  let acpAgentId: string | undefined;
  let modelId: string | undefined;
  if (settings?.harnixSettings) {
    try {
      const h = normalizeHarnixSettings(settings.harnixSettings);
      defaultKind = h.defaultKind;
      if (h.defaultKind === 'acp') acpAgentId = h.acp.defaultAgentId;
      else modelId = h[h.defaultKind].model;
    } catch { /* ignore */ }
  }
  return resolveRuntimeEnv({
    globalDefaults: {
      harnessKind: defaultKind,
      ...(acpAgentId ? { acpAgentId } : {}),
      ...(settings?.providerConnectionId ? { providerConnectionId: settings.providerConnectionId } : {}),
      ...(modelId ? { modelId } : {}),
    },
    ...(profile ? { profile } : {}),
    overrideLayers: [appBinding?.override, scheduleBinding?.override],
  });
}

export async function createScheduleDispatcher(
  config: ScheduleDispatcherConfig,
  tasks: PostgresTaskStore,
  native: NativeConnection,
  secretBackend?: Pick<SecretBackend, 'open'>
): Promise<ScheduleDispatcherRuntime> {
  const scheduleStore = new PostgresScheduleStore({ connectionString: config.postgresUrl });
  const ledger = new PostgresConsumptionLedger({ connectionString: config.postgresUrl });
  const specStore: AgentTaskSpecStorePort = new PostgresAgentAuthorityStore({ connectionString: config.postgresUrl });
  const workflowBundle = await bundleWorkflowCode({
    workflowsPath: new URL('../../../packages/temporal-schedules/src/workflows.ts', import.meta.url).pathname
  });
  const activities = createScheduleDispatcherActivities({
    scheduleStore,
    ledger,
    releaseResolver: httpReleaseResolver(config),
    ...(config.egressAllowlist === undefined ? {} : { snapshotConnector: buildSnapshotEgressConnector(config.egressAllowlist) }),
    specStore,
    idempotencyStore: {
      // 进程内 admission 幂等：durable 层由确定性 taskId（occurrence 键 + 固化输入哈希）与
      // spec store create-only / task store 唯一约束承载（D3 三层幂等的第二、三层）。
      async get() { return undefined; },
      async putIfAbsent(input) { return { status: 'created' as const, record: input.record }; },
      async putTerminal(input) { return { status: 'stored' as const, record: input.record }; }
    },
    auditOutbox: { async append(input) { process.stdout.write(`[schedule-admission-audit] ${JSON.stringify(input.record)}\n`); return 'stored' as const; } },
    writePackageInput: async (record) => { await tasks.writePackageInput(record as never); },
    resolveRuntimeEnv: async ({ tenantId, scheduleId, appId }) => {
      const [settings, appBinding, scheduleBinding, defaultProfile] = await Promise.all([
        tasks.getRunAgentSettings(tenantId),
        tasks.getAppRuntimeBinding(tenantId, appId),
        tasks.getScheduleRuntimeBinding(tenantId, scheduleId),
        tasks.getDefaultRuntimeProfile(tenantId),
      ]);
      const profileId = scheduleBinding?.profileId ?? appBinding?.profileId;
      const profile = profileId ? await tasks.getRuntimeProfile(tenantId, profileId) : defaultProfile;
      return resolveScheduleRuntimeEnvSnapshot({
        ...(settings ? { settings } : {}),
        ...(profile ? { profile } : {}),
        ...(appBinding ? { appBinding } : {}),
        ...(scheduleBinding ? { scheduleBinding } : {}),
      });
    },
    preflightOutboundPolicy: {
      deploymentMode: 'local',
      ...(process.env[LOCAL_EGRESS_ALLOWLIST_ENV] === undefined ? {} : { localAllowlist: process.env[LOCAL_EGRESS_ALLOWLIST_ENV] }),
      allowHttpInLocal: true,
    },
    ...(secretBackend === undefined
      ? {}
      : {
          resolveVaultSecret: async (tenantId, name) => {
            const sealed = await tasks.getVaultSecretValue(tenantId, name);
            if (sealed === undefined) return undefined;
            try {
              return secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
            } catch {
              return undefined;
            }
          },
        }),
    startRun: httpScheduleRunStarter(config),
    now: () => new Date()
  });
  const worker = await Worker.create({
    connection: native,
    namespace: TASK_NAMESPACE,
    taskQueue: SCHEDULE_DISPATCHER_TASK_QUEUE,
    workflowBundle,
    activities,
    buildId: config.buildId
  });
  void worker.run().catch((cause: unknown) => {
    process.stdout.write(`[schedule-dispatcher] run failed ${cause instanceof Error ? cause.message : String(cause)}\n`);
  });
  return {
    worker,
    ready: (status) => status.runState === 'RUNNING' && status.workflowPollerState === 'POLLING' && status.activityPollerState === 'POLLING',
    shutdown: () => worker.shutdown()
  };
}
