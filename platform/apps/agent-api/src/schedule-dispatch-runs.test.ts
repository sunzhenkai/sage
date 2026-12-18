import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { WorkflowClient } from '@temporalio/client';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { InMemoryAgentReleaseStore, toAsyncAgentReleaseStore } from '@sage/agent-release-registry';
import { InMemoryCredentialProvider } from '@sage/local-fakes';
import {
  TASK_TYPE,
  type AgentTaskWorkflowInput,
  type TaskPackageInputRecord,
  type TaskPackageRunIndexEntry,
  type TaskProjection,
  type TaskProjectionQueryStore,
  type TaskProjectionStore,
  type TaskProjectionView,
  type TaskRoutingRecord,
  type TaskRoutingStore,
  type TaskWorkflowState
} from '@sage/task-domain';
import { createDevRegistryBundle, publishDevRegistry } from '@sage/temporal-registry';
import {
  RoutingUnavailableError,
  TargetClusterUnavailableError,
  TemporalClientFactory,
  TrustedMultiTargetTaskController,
  TrustedTemporalRouter
} from '@sage/temporal-routing';
import { registerAppsRoutes } from './apps-api.js';
import { registerAppRunsRoutes } from './app-runs-api.js';
import { registerScheduleDispatchRunRoute, SCHEDULE_DISPATCH_RUNS_PATH, type ScheduleDispatchRunController } from './schedule-dispatch-runs.js';
import { ServiceTokenAuthenticator } from './service-token.js';
import { registerTaskRoutes } from './task-api.js';

const TENANT_ID = 'tenant-local';
const DISPATCH_TOKEN = 'test-schedule-dispatch-token';
const DISPATCH_TOKEN_HASH = createHash('sha256').update(DISPATCH_TOKEN, 'utf8').digest('hex');

const principal: AuthenticatedPrincipal = {
  authenticationId: 'auth-local',
  principalId: 'local-operator',
  tenantId: TENANT_ID,
  roles: ['package-registrar', 'task-operator']
};

/** 模拟 PostgresTaskStore：task_routing LEFT JOIN task_projection。 */
class RoutingBackedTaskStore implements TaskRoutingStore, TaskProjectionStore, TaskProjectionQueryStore {
  readonly routings = new Map<string, TaskRoutingRecord>();
  readonly projections = new Map<string, TaskProjection>();

  async reserveTaskStart(record: TaskRoutingRecord) {
    const key = `${record.tenantId}:${record.taskId}`;
    const existing = this.routings.get(key);
    if (existing !== undefined) {
      if (existing.workflowId !== record.workflowId || existing.taskType !== record.taskType) {
        throw new Error('TASK_CREATE_CONFLICT');
      }
      return { status: 'existing' as const, record: structuredClone(existing) };
    }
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

  async claimTaskStart(tenantId: string, taskId: string, lifecyclePath: 'LEGACY_TEMPORAL_TASK' | 'DURABLE_COORDINATOR_V2', ownerToken: string, startIdempotencyKey: string) {
    const key = `${tenantId}:${taskId}`;
    const existing = this.routings.get(key);
    if (existing === undefined) throw new Error('missing');
    if (existing.ownerState === 'STARTING' || existing.ownerState === 'STARTED') {
      return { status: 'already_claimed' as const, record: structuredClone(existing) };
    }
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
    const existing = this.routings.get(key);
    if (existing === undefined) throw new Error('missing');
    this.routings.set(key, { ...existing, status: 'started', ownerState: 'STARTED', workflowStartedAt: startedAt });
  }

  async markTargetUnavailable(tenantId: string, taskId: string, failureCode: string) {
    const key = `${tenantId}:${taskId}`;
    const existing = this.routings.get(key);
    if (existing === undefined) throw new Error('missing');
    this.routings.set(key, { ...existing, status: 'target_unavailable', ownerState: 'TARGET_UNAVAILABLE', startFailureCode: failureCode });
  }

  async recordRoutingRejection() { /* noop */ }

  async getProjection(tenantId: string, taskId: string) {
    const existing = this.projections.get(`${tenantId}:${taskId}`);
    return existing === undefined ? undefined : structuredClone(existing);
  }

  async writeProjection(projection: TaskProjection) {
    this.projections.set(`${projection.tenantId}:${projection.taskId}`, structuredClone(projection));
  }

  async backfillProjection() { return 0; }

  #viewFromRouting(routing: TaskRoutingRecord): TaskProjectionView {
    const projection = this.projections.get(`${routing.tenantId}:${routing.taskId}`);
    if (projection === undefined) {
      return {
        taskId: routing.taskId, taskType: routing.taskType, workflowId: routing.workflowId,
        targetId: routing.snapshot.targetId, attempt: 1, status: 'running', revision: 0,
        freshness: 'unavailable', staleReason: 'projection_unavailable', targetSnapshot: routing.snapshot
      };
    }
    return {
      taskId: routing.taskId, taskType: routing.taskType, workflowId: routing.workflowId,
      targetId: routing.snapshot.targetId, attempt: projection.attempt, status: projection.status,
      revision: projection.revision, projectionUpdatedAt: projection.projectionUpdatedAt,
      freshness: 'fresh', targetSnapshot: routing.snapshot
    };
  }

  async listTaskViews(tenantId: string) {
    return [...this.routings.values()]
      .filter((record) => record.tenantId === tenantId)
      .map((record) => this.#viewFromRouting(record));
  }

  async getTaskView(tenantId: string, taskId: string) {
    const routing = this.routings.get(`${tenantId}:${taskId}`);
    return routing === undefined ? undefined : this.#viewFromRouting(routing);
  }

  async listTaskEvents() { return []; }
  async listTaskArtifacts() { return []; }
  async getTaskArtifact() { return undefined; }
  async getTaskArtifactBundle() { return undefined; }
}

function fakeWorkflowClient() {
  const started: { workflowId: string; taskQueue: string; input: AgentTaskWorkflowInput }[] = [];
  const states = new Map<string, TaskWorkflowState>();
  const client: WorkflowClient = {
    options: { namespace: 'sage-dev' },
    start: async (_workflow: string, options: { workflowId: string; taskQueue: string; args: [AgentTaskWorkflowInput] }) => {
      const input = structuredClone(options.args[0]);
      started.push({ workflowId: options.workflowId, taskQueue: options.taskQueue, input });
      states.set(options.workflowId, {
        schemaVersion: '1', taskType: input.taskType, taskId: input.taskId, workflowId: options.workflowId,
        targetId: input.targetId, attempt: 1, status: 'running', committedSlices: 0, manualRetries: 0
      });
      return {} as never;
    },
    getHandle: (workflowId: string) => ({
      describe: async () => ({ status: { name: 'RUNNING' } }),
      query: async () => {
        const state = states.get(workflowId);
        if (state === undefined) throw new Error('not found');
        return structuredClone(state);
      }
    })
  } as unknown as WorkflowClient;
  return { client, started, states };
}

describe('POST /internal/schedule-dispatch/runs', () => {
  it('enforces fail-closed service token auth and strict body validation', async () => {
    const calls: unknown[] = [];
    const stubController: ScheduleDispatchRunController = {
      async create(request) {
        calls.push(request);
        throw new Error('should not be called');
      }
    };

    const unconfigured = Fastify({ logger: false });
    registerScheduleDispatchRunRoute(unconfigured, { controller: stubController, principal });
    await unconfigured.ready();
    expect((await unconfigured.inject({ method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH, payload: {} })).statusCode).toBe(503);
    await unconfigured.close();

    const app = Fastify({ logger: false });
    const serviceToken = new ServiceTokenAuthenticator({ hashes: [DISPATCH_TOKEN_HASH], tenantId: TENANT_ID });
    registerScheduleDispatchRunRoute(app, { controller: stubController, principal, serviceToken });
    await app.ready();

    expect((await app.inject({ method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH, payload: { taskId: 'pkg-sched-1', inputRef: 'task-input://package/t/1' } })).statusCode).toBe(401);
    expect((await app.inject({
      method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH,
      headers: { authorization: 'Bearer wrong-token' },
      payload: { taskId: 'pkg-sched-1', inputRef: 'task-input://package/t/1' }
    })).statusCode).toBe(401);

    const authHeaders = { authorization: `Bearer ${DISPATCH_TOKEN}` };
    expect((await app.inject({
      method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH, headers: authHeaders,
      payload: { taskId: 'pkg-sched-1', inputRef: 'https://invalid/ref' }
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH, headers: authHeaders,
      payload: { taskId: 'pkg-sched-1', inputRef: 'task-input://package/t/1', targetId: 'untrusted' }
    })).statusCode).toBe(400);
    expect((await app.inject({
      method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH, headers: authHeaders,
      payload: { taskId: 'pkg-sched-1', inputRef: 'task-input://package/t/1', slice: { maxTurns: 0, maxToolCalls: 4, maxTokens: 1000, timeoutMs: 1000 } }
    })).statusCode).toBe(400);
    expect(calls).toHaveLength(0);
    await app.close();
  });

  it('persists task_routing so completed scheduled runs show succeeded instead of pending and are visible in /v1/tasks', async () => {
    const taskStore = new RoutingBackedTaskStore();
    const fakeWorkflow = fakeWorkflowClient();
    const sourceBundle = createDevRegistryBundle('registry-test-schedule-dispatch');
    const sourceTarget = sourceBundle.targets.find((target) => target.targetId === 'sage-dev-us');
    if (sourceTarget === undefined) throw new Error('missing sage-dev-us target');
    const target = {
      ...sourceTarget,
      endpoint: '127.0.0.1:17233',
      namespace: 'sage-dev',
      taskQueue: 'sage-agent-task-v1',
      allowedTenantIds: [TENANT_ID],
      isolationKey: 'sage-dev-local-namespace-queue'
    };
    const registry = publishDevRegistry({
      ...sourceBundle,
      targets: [target],
      taskTypes: sourceBundle.taskTypes.map((taskType) => ({ ...taskType, targetIds: [target.targetId] }))
    });
    const credentials = new InMemoryCredentialProvider();
    credentials.set('secret://temporal/sage-dev-us', new Uint8Array(), {
      scope: 'sage-dev-cluster/sage-dev', tenantId: TENANT_ID, environment: 'development', purpose: 'temporal-workflow-client'
    });
    const clientFactory = new TemporalClientFactory({
      tenantId: TENANT_ID,
      credentials,
      connector: { connect: async () => fakeWorkflow.client }
    });
    const controller = new TrustedMultiTargetTaskController({
      router: new TrustedTemporalRouter({ registry }),
      clientFactory,
      routingStore: taskStore,
      projectionStore: taskStore,
      tenantId: TENANT_ID,
      actorId: principal.principalId,
      contextId: 'test-api',
      environment: 'development',
      region: 'us-east',
      residency: 'us'
    });

    const releaseStore = new InMemoryAgentReleaseStore({ now: () => new Date('2026-12-18T00:00:00.000Z') });
    const packageInputs = new Map<string, TaskPackageInputRecord>();
    const packageEntries: TaskPackageRunIndexEntry[] = [];
    const authenticator = { authenticateRequest: () => principal };
    const app = Fastify({ logger: false });
    registerAppsRoutes(app, { tenantId: TENANT_ID, store: toAsyncAgentReleaseStore(releaseStore), ownerNamespace: 'package-platform', authenticator, engineIds: ['engine-local'] });
    registerAppRunsRoutes(app, {
      tenantId: TENANT_ID,
      store: releaseStore,
      packageRuns: { async listPackageRuns(_tenantId, filter) { return packageEntries.filter((entry) => filter.releaseIds.includes(entry.releaseId)).slice(0, filter.limit); } },
      packageInputs: { async getPackageInput(tenantId, taskId) { return packageInputs.get(`${tenantId}:${taskId}`); } },
      taskViews: taskStore,
      authenticator
    });
    registerTaskRoutes(app, controller, {
      tenantId: TENANT_ID,
      authenticator,
      authorizer: { authorize: () => true },
      queryStore: taskStore
    });
    registerScheduleDispatchRunRoute(app, {
      controller,
      principal,
      serviceToken: new ServiceTokenAuthenticator({ hashes: [DISPATCH_TOKEN_HASH], tenantId: TENANT_ID })
    });
    await app.ready();

    await app.inject({ method: 'POST', url: '/v1/apps', payload: { appId: 'hourly-check', name: 'Hourly Check' } });
    const draft = await app.inject({
      method: 'PUT', url: '/v1/apps/hourly-check/draft',
      payload: {
        files: {
          'app.yaml': [
            "schemaVersion: '1'",
            'id: hourly-check',
            'version: 1.0.0',
            'description: scheduled check',
            'entry: prompts/system.md',
            'modelRoute:',
            '  provider: anthropic',
            '  model: claude-sonnet-4-5',
            ''
          ].join('\n'),
          'prompts/system.md': 'Check status.'
        }
      }
    });
    const release = await app.inject({ method: 'POST', url: '/v1/apps/hourly-check/releases', payload: { baseRevision: (draft.json() as { revision: number }).revision } });
    const { releaseId } = release.json() as { releaseId: string };

    const taskId = 'pkg-sched-hourly-check-0123456789ab';
    const inputRef = `task-input://package/${TENANT_ID}/${taskId}`;
    const slice = { maxTurns: 4, maxToolCalls: 8, maxTokens: 16_000, timeoutMs: 60_000 };
    packageEntries.push({ taskId, releaseId, releaseDigest: `sha256:${'a'.repeat(64)}`, createdAt: '2026-12-18T10:00:00.000Z' });
    packageInputs.set(`${TENANT_ID}:${taskId}`, {
      tenantId: TENANT_ID, taskId, releaseId, releaseDigest: `sha256:${'a'.repeat(64)}`,
      assembledInput: 'Check status.', assetDigests: {}, createdAt: '2026-12-18T10:00:00.000Z'
    });

    const dispatched = await app.inject({
      method: 'POST',
      url: SCHEDULE_DISPATCH_RUNS_PATH,
      headers: { authorization: `Bearer ${DISPATCH_TOKEN}` },
      payload: { taskId, inputRef, slice }
    });
    expect(dispatched.statusCode).toBe(202);
    const dispatchedBody = dispatched.json() as { taskId: string; workflowId: string; targetId: string; status: string };
    expect(dispatchedBody).toMatchObject({ taskId, status: 'running' });
    expect(dispatchedBody.workflowId).toMatch(/^sage-task-pkg-sched-hourly-check-0123456789ab-[a-f0-9]{20}$/);
    expect(fakeWorkflow.started).toHaveLength(1);
    expect(fakeWorkflow.started[0]?.input.slice).toEqual(slice);

    const routing = await taskStore.getTaskRouting(TENANT_ID, taskId);
    expect(routing?.status).toBe('started');
    expect(routing?.workflowId).toBe(dispatchedBody.workflowId);

    // 模拟 worker 完成工作流并落盘终态投影。
    await taskStore.writeProjection({
      schemaVersion: '1', taskType: TASK_TYPE, tenantId: TENANT_ID, taskId,
      workflowId: dispatchedBody.workflowId, targetId: dispatchedBody.targetId,
      attempt: 1, status: 'succeeded', revision: 1, projectionSource: 'writer', historyEventId: '0',
      projectionUpdatedAt: '2026-12-18T10:00:25.000Z', historyObservedAt: '2026-12-18T10:00:25.000Z'
    });

    const appRuns = await app.inject({ method: 'GET', url: '/v1/apps/hourly-check/runs' });
    expect(appRuns.statusCode).toBe(200);
    expect(appRuns.json().runs).toMatchObject([{ taskId, source: 'schedule', status: 'succeeded', freshness: 'fresh' }]);

    const appRunDetail = await app.inject({ method: 'GET', url: `/v1/apps/hourly-check/runs/${taskId}` });
    expect(appRunDetail.statusCode).toBe(200);
    expect(appRunDetail.json().run).toMatchObject({ taskId, source: 'schedule', status: 'succeeded', freshness: 'fresh' });

    const taskDetail = await app.inject({ method: 'GET', url: `/v1/tasks/${taskId}` });
    expect(taskDetail.statusCode).toBe(200);
    expect(taskDetail.json()).toMatchObject({ taskId, status: 'succeeded', freshness: 'fresh' });

    const taskList = await app.inject({ method: 'GET', url: '/v1/tasks' });
    expect(taskList.statusCode).toBe(200);
    expect(taskList.json().tasks).toMatchObject([{ taskId, status: 'succeeded' }]);

    // 重放幂等：重复 POST 同一 occurrence 不重复启动工作流。
    const replayed = await app.inject({
      method: 'POST',
      url: SCHEDULE_DISPATCH_RUNS_PATH,
      headers: { authorization: `Bearer ${DISPATCH_TOKEN}` },
      payload: { taskId, inputRef, slice }
    });
    expect(replayed.statusCode).toBe(202);
    expect(fakeWorkflow.started).toHaveLength(1);

    await app.close();
  });

  it('maps controller routing/cluster/conflict errors to expected HTTP status codes', async () => {
    const errors = [
      {
        cause: new RoutingUnavailableError({
          schemaVersion: '1', decisionId: 'dec-1', taskId: 'pkg-sched-1', taskType: TASK_TYPE,
          tenantId: TENANT_ID, actorId: 'a', contextId: 'c', environment: 'development',
          region: 'us-east', residency: 'us', registryVersion: 'v1', policyVersion: 'p1',
          candidates: [], rejectionCode: 'ROUTING_UNAVAILABLE', explanation: 'none', decidedAt: '2026-12-18T10:00:00.000Z'
        }),
        expectedStatus: 503, expectedCode: 'ROUTING_UNAVAILABLE'
      },
      { cause: new TargetClusterUnavailableError('sage-dev-us'), expectedStatus: 503, expectedCode: 'TARGET_CLUSTER_UNAVAILABLE' },
      { cause: new Error('TASK_CREATE_CONFLICT'), expectedStatus: 409, expectedCode: 'TASK_CREATE_CONFLICT' }
    ];

    for (const item of errors) {
      const app = Fastify({ logger: false });
      registerScheduleDispatchRunRoute(app, {
        controller: { async create() { throw item.cause; } },
        principal,
        serviceToken: new ServiceTokenAuthenticator({ hashes: [DISPATCH_TOKEN_HASH], tenantId: TENANT_ID })
      });
      await app.ready();
      const response = await app.inject({
        method: 'POST', url: SCHEDULE_DISPATCH_RUNS_PATH,
        headers: { authorization: `Bearer ${DISPATCH_TOKEN}` },
        payload: { taskId: 'pkg-sched-1', inputRef: 'task-input://package/tenant-local/pkg-sched-1' }
      });
      expect(response.statusCode).toBe(item.expectedStatus);
      expect(response.json().error.code).toBe(item.expectedCode);
      await app.close();
    }
  });
});
