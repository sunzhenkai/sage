import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { WorkflowClient } from '@temporalio/client';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { InMemoryCredentialProvider } from '@sage/local-fakes';
import {
  TASK_NAMESPACE,
  TASK_QUEUE,
  type AgentTaskWorkflowInput,
  type ResolvedRuntimeEnvSnapshot,
  type TaskPackageInputRecord,
  type TaskRoutingRecord,
  type TaskRoutingStore,
  type TaskWorkflowState
} from '@sage/task-domain';
import { createDevRegistryBundle, publishDevRegistry } from '@sage/temporal-registry';
import {
  TemporalClientFactory,
  TrustedMultiTargetTaskController,
  TrustedTemporalRouter
} from '@sage/temporal-routing';
import { acpTargetIdFor, buildAcpRouteAuthorities, parseAcpTaskQueues } from './acp-routing.js';
import { registerScheduleDispatchRunRoute, SCHEDULE_DISPATCH_RUNS_PATH } from './schedule-dispatch-runs.js';
import { ServiceTokenAuthenticator } from './service-token.js';
import { registerTaskRoutes } from './task-api.js';

const TENANT_ID = 'tenant-local';
const DISPATCH_TOKEN = 'test-acp-routing-token';
const DISPATCH_TOKEN_HASH = createHash('sha256').update(DISPATCH_TOKEN, 'utf8').digest('hex');

const principal: AuthenticatedPrincipal = {
  authenticationId: 'auth-local',
  principalId: 'local-operator',
  tenantId: TENANT_ID,
  roles: ['task-operator']
};

class InMemoryRoutingStore implements TaskRoutingStore {
  readonly routings = new Map<string, TaskRoutingRecord>();

  async reserveTaskStart(record: TaskRoutingRecord) {
    const key = `${record.tenantId}:${record.taskId}`;
    const existing = this.routings.get(key);
    if (existing !== undefined) return { status: 'existing' as const, record: structuredClone(existing) };
    const stored: TaskRoutingRecord = {
      ...structuredClone(record),
      lifecyclePath: record.lifecyclePath ?? 'LEGACY_TEMPORAL_TASK',
      ownerToken: record.ownerToken ?? `owner://legacy-temporal/${record.tenantId}/${record.taskId}`,
      ownerState: record.ownerState ?? 'PREPARED',
      startIdempotencyKey: record.startIdempotencyKey ?? `start://legacy-temporal/${record.tenantId}/${record.taskId}`
    };
    this.routings.set(key, stored);
    return { status: 'created' as const, record: structuredClone(stored) };
  }

  async claimTaskStart(
    tenantId: string,
    taskId: string,
    lifecyclePath: 'LEGACY_TEMPORAL_TASK' | 'DURABLE_COORDINATOR_V2',
    ownerToken: string,
    startIdempotencyKey: string
  ) {
    const key = `${tenantId}:${taskId}`;
    const existing = this.routings.get(key)!;
    const claimed: TaskRoutingRecord = { ...existing, lifecyclePath, ownerToken, startIdempotencyKey, ownerState: 'STARTING' };
    this.routings.set(key, claimed);
    return { status: 'claimed' as const, record: structuredClone(claimed) };
  }

  async getTaskRouting(tenantId: string, taskId: string) {
    const existing = this.routings.get(`${tenantId}:${taskId}`);
    return existing === undefined ? undefined : structuredClone(existing);
  }

  async markWorkflowStarted(tenantId: string, taskId: string, startedAt: string) {
    const key = `${tenantId}:${taskId}`;
    const existing = this.routings.get(key)!;
    this.routings.set(key, { ...existing, status: 'started', ownerState: 'STARTED', workflowStartedAt: startedAt });
  }

  async markTargetUnavailable(tenantId: string, taskId: string, failureCode: string) {
    const key = `${tenantId}:${taskId}`;
    const existing = this.routings.get(key)!;
    this.routings.set(key, { ...existing, status: 'target_unavailable', ownerState: 'TARGET_UNAVAILABLE', startFailureCode: failureCode });
  }

  async recordRoutingRejection() { /* noop */ }
  async writeProjection() { /* noop */ }
}

describe('ACP dedicated task queue routing', () => {
  it('parses SAGE_ACP_TASK_QUEUES and rejects malformed entries', () => {
    expect(parseAcpTaskQueues(undefined)).toEqual({});
    expect(parseAcpTaskQueues('  ')).toEqual({});
    expect(parseAcpTaskQueues('kimi=sage-agent-task-kimi-v1, codex=sage-agent-task-codex-v1')).toEqual({
      kimi: 'sage-agent-task-kimi-v1',
      codex: 'sage-agent-task-codex-v1'
    });
    expect(() => parseAcpTaskQueues('bad-entry')).toThrow('INVALID_SAGE_ACP_TASK_QUEUES');
    expect(() => parseAcpTaskQueues('KIMI_BAD=queue')).toThrow('INVALID_SAGE_ACP_TASK_QUEUES');
    expect(() => parseAcpTaskQueues('kimi=bad queue!')).toThrow('INVALID_SAGE_ACP_TASK_QUEUES');
  });

  it('builds trusted route authorities only for mapped ACP agents', () => {
    const map = { kimi: 'sage-agent-task-kimi-v1' };
    const kimiSnap: ResolvedRuntimeEnvSnapshot = {
      schemaVersion: 'RuntimeEnvSnapshot.v1',
      harness: { kind: 'acp', acpAgentId: 'kimi' },
      provider: {},
      skillSlugs: [],
      mcpServerIds: [],
      vaultSecretNames: [],
      notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
      capabilities: [],
      envVars: {},
      executionPolicy: {}
    };
    const nativeSnap: ResolvedRuntimeEnvSnapshot = { ...kimiSnap, harness: { kind: 'native' } };
    const unmappedAcpSnap: ResolvedRuntimeEnvSnapshot = { ...kimiSnap, harness: { kind: 'acp', acpAgentId: 'other' } };

    const auth = buildAcpRouteAuthorities(kimiSnap, map);
    expect(auth?.releaseRuntimeRequirements?.allowedTargetIds).toEqual([acpTargetIdFor('kimi')]);
    expect(auth?.releaseRuntimeRequirements?.requirementsDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(buildAcpRouteAuthorities(nativeSnap, map)).toBeUndefined();
    expect(buildAcpRouteAuthorities(unmappedAcpSnap, map)).toBeUndefined();
  });

  it('routes kimi ACP schedule and adhoc tasks to sage-agent-task-kimi-v1 while keeping default tasks on sage-agent-task-v1', async () => {
    const acpTaskQueues = { kimi: 'sage-agent-task-kimi-v1' };
    const source = createDevRegistryBundle('registry-acp-test-v1');
    const baseTarget = source.targets.find((t) => t.targetId === 'sage-dev-us')!;
    const defaultTarget = {
      ...baseTarget,
      endpoint: 'temporal:7233',
      namespace: TASK_NAMESPACE,
      taskQueue: TASK_QUEUE,
      allowedTenantIds: [TENANT_ID],
      isolationKey: 'sage-dev-local-namespace-queue',
      priority: 100,
      fallbackRank: 0
    };
    const kimiTarget = {
      ...defaultTarget,
      targetId: acpTargetIdFor('kimi'),
      version: 'sage-local-acp-kimi-v1',
      taskQueue: 'sage-agent-task-kimi-v1',
      isolationKey: 'sage-dev-local-acp-kimi',
      priority: 10,
      fallbackRank: 1
    };
    const registry = publishDevRegistry({
      ...source,
      targets: [defaultTarget, kimiTarget],
      taskTypes: source.taskTypes.map((tt) => ({ ...tt, targetIds: [defaultTarget.targetId, kimiTarget.targetId] }))
    });

    const started: Array<{ readonly workflowId: string; readonly taskQueue: string; readonly targetId: string }> = [];
    const states = new Map<string, TaskWorkflowState>();
    const fakeWorkflowClient = {
      options: { namespace: TASK_NAMESPACE },
      start: async (_workflow: string, options: { workflowId: string; taskQueue: string; args: [AgentTaskWorkflowInput] }) => {
        const input = structuredClone(options.args[0]);
        started.push({ workflowId: options.workflowId, taskQueue: options.taskQueue, targetId: input.targetId });
        states.set(options.workflowId, {
          schemaVersion: '1', taskType: input.taskType, taskId: input.taskId, workflowId: options.workflowId,
          targetId: input.targetId, attempt: input.attempt, status: 'running', committedSlices: 0, manualRetries: 0
        });
        return {} as never;
      },
      getHandle: (workflowId: string) => ({
        describe: async () => ({ status: { name: 'RUNNING' } }),
        query: async () => {
          const state = states.get(workflowId);
          if (state === undefined) throw new Error('workflow not found');
          return structuredClone(state);
        }
      })
    } as unknown as WorkflowClient;

    const credentials = new InMemoryCredentialProvider();
    credentials.set('secret://temporal/sage-dev-us', new Uint8Array(), {
      scope: 'sage-dev-cluster/sage-dev', tenantId: TENANT_ID, environment: 'development', purpose: 'temporal-workflow-client'
    });
    const clientFactory = new TemporalClientFactory({
      tenantId: TENANT_ID,
      credentials,
      connector: { connect: async () => fakeWorkflowClient }
    });
    const routingStore = new InMemoryRoutingStore();
    const controller = new TrustedMultiTargetTaskController({
      router: new TrustedTemporalRouter({ registry }),
      clientFactory,
      routingStore,
      tenantId: TENANT_ID,
      actorId: principal.principalId,
      contextId: 'test-acp-routing',
      environment: 'development',
      region: 'us-east',
      residency: 'us'
    });

    const packageInputs = new Map<string, TaskPackageInputRecord>();
    const kimiRuntimeEnv: ResolvedRuntimeEnvSnapshot = {
      schemaVersion: 'RuntimeEnvSnapshot.v1',
      harness: { kind: 'acp', acpAgentId: 'kimi' },
      provider: {},
      skillSlugs: [],
      mcpServerIds: [],
      vaultSecretNames: [],
      notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
      capabilities: [],
      envVars: {},
      executionPolicy: { permissionMode: 'allow_all', timeoutMs: 600_000 }
    };
    const nativeRuntimeEnv: ResolvedRuntimeEnvSnapshot = {
      ...kimiRuntimeEnv,
      harness: { kind: 'native' }
    };

    packageInputs.set('pkg-kimi-1', {
      tenantId: TENANT_ID,
      taskId: 'pkg-kimi-1',
      releaseId: 'rel-1',
      releaseDigest: `sha256:${'a'.repeat(64)}`,
      assembledInput: 'run kimi',
      assetDigests: {},
      resolvedRuntimeEnv: kimiRuntimeEnv,
      createdAt: '2026-12-22T00:00:00.000Z'
    });
    packageInputs.set('pkg-native-1', {
      tenantId: TENANT_ID,
      taskId: 'pkg-native-1',
      releaseId: 'rel-1',
      releaseDigest: `sha256:${'b'.repeat(64)}`,
      assembledInput: 'run native',
      assetDigests: {},
      resolvedRuntimeEnv: nativeRuntimeEnv,
      createdAt: '2026-12-22T00:00:00.000Z'
    });

    const app = Fastify();
    const standaloneStore = new Map<string, unknown>();
    registerScheduleDispatchRunRoute(app, {
      controller,
      principal,
      tenantId: TENANT_ID,
      serviceToken: new ServiceTokenAuthenticator({ hashes: [DISPATCH_TOKEN_HASH], tenantId: TENANT_ID }),
      packageInputs: { getPackageInput: async (_t, taskId) => packageInputs.get(taskId) },
      acpTaskQueues
    });
    registerTaskRoutes(app, controller, {
      tenantId: TENANT_ID,
      authenticator: { authenticateRequest: () => principal },
      authorizer: { authorize: () => true },
      standaloneInputs: {
        writeStandaloneTaskInput: async (rec) => { standaloneStore.set(rec.taskId, rec); return { status: 'stored' }; },
        getStandaloneTaskInput: async (_t, id) => standaloneStore.get(id) as never
      },
      runtimeEnvStores: {
        settingsStore: {
          getRunAgentSettings: async () => ({
            tenantId: TENANT_ID,
            harnixSettings: {
              version: 1,
              defaultKind: 'native',
              acp: {
                defaultAgentId: 'kimi',
                maxConcurrentSessions: 1,
                defaults: { readonlyOnly: false, onUnavailable: 'error' },
                agents: {
                  kimi: {
                    id: 'kimi',
                    name: 'Kimi Code CLI',
                    enabled: true,
                    command: 'kimi',
                    args: ['acp'],
                    envPassthrough: ['PATH', 'HOME', 'LANG', 'KIMI_CODE_HOME'],
                    cwdPolicy: 'session',
                    initTimeoutMs: 30_000,
                    promptTimeoutMs: 600_000,
                    idleTimeoutMs: 180_000,
                    permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: true, allowWrite: true, allowExecute: true }
                  }
                }
              }
            },
            updatedAt: '2026-12-22T00:00:00.000Z',
            updatedBy: 'test'
          })
        }
      },
      acpTaskQueues
    });

    // 1. Schedule dispatch for kimi ACP task -> sage-agent-task-kimi-v1
    const r1 = await app.inject({
      method: 'POST',
      url: SCHEDULE_DISPATCH_RUNS_PATH,
      headers: { authorization: `Bearer ${DISPATCH_TOKEN}` },
      payload: {
        taskId: 'pkg-kimi-1',
        inputRef: `task-input://package/${TENANT_ID}/pkg-kimi-1`,
        slice: { maxTurns: 40, maxToolCalls: 64, maxTokens: 1_000_000, timeoutMs: 600_000 }
      }
    });
    expect(r1.statusCode).toBe(202);
    expect(r1.json().targetId).toBe('sage-local-acp-kimi');

    // 2. Schedule dispatch for native task -> default sage-agent-task-v1
    const r2 = await app.inject({
      method: 'POST',
      url: SCHEDULE_DISPATCH_RUNS_PATH,
      headers: { authorization: `Bearer ${DISPATCH_TOKEN}` },
      payload: {
        taskId: 'pkg-native-1',
        inputRef: `task-input://package/${TENANT_ID}/pkg-native-1`
      }
    });
    expect(r2.statusCode).toBe(202);
    expect(r2.json().targetId).toBe('sage-dev-us');

    // 3. Adhoc kimi ACP task -> sage-agent-task-kimi-v1
    const r3 = await app.inject({
      method: 'POST',
      url: '/v1/tasks/adhoc',
      payload: {
        taskId: 'adhoc-kimi-1',
        title: 'Kimi adhoc',
        prompt: 'query datasource',
        runtimeEnv: { harness: { kind: 'acp', acpAgentId: 'kimi' }, executionPolicy: { permissionMode: 'allow_all', maxTurns: 32, timeoutMs: 600_000 } }
      }
    });
    expect(r3.statusCode).toBe(202);

    expect(started.map((s) => ({ taskQueue: s.taskQueue, targetId: s.targetId }))).toEqual([
      { taskQueue: 'sage-agent-task-kimi-v1', targetId: 'sage-local-acp-kimi' },
      { taskQueue: 'sage-agent-task-v1', targetId: 'sage-dev-us' },
      { taskQueue: 'sage-agent-task-kimi-v1', targetId: 'sage-local-acp-kimi' }
    ]);

    // 4. External client still cannot forge taskQueue on /v1/tasks
    const forged = await app.inject({
      method: 'POST',
      url: '/v1/tasks',
      payload: {
        taskId: 'forged-1',
        inputRef: `task-input://package/${TENANT_ID}/pkg-native-1`,
        taskQueue: 'sage-agent-task-kimi-v1'
      }
    });
    expect(forged.statusCode).toBe(400);
    await app.close();
  });
});
