import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TYPE,
  type StandaloneTaskInputRecord,
  type TaskProjectionQueryStore,
  type TaskProjectionView,
  type TaskQueryResult
} from '@sage/task-domain';
import { registerTaskRoutes, type TaskControllerPort } from './task-api.js';

const principal: AuthenticatedPrincipal = {
  authenticationId: 'auth-op',
  principalId: 'operator-1',
  tenantId: 'tenant-local',
  roles: ['task-operator'],
};

const snapshot = {
  schemaVersion: '1' as const,
  snapshotId: 'snapshot-1',
  routeDecisionId: 'route-1',
  targetId: 'target-1',
  targetProfileVersion: 'target-v1',
  clusterId: 'cluster-1',
  isolationKey: 'iso-1',
  endpoint: 'temporal:7233',
  namespace: 'sage-dev',
  taskQueue: 'sage-agent-task-v1',
  credentialRef: 'secret://temporal/1' as const,
  taskType: TASK_TYPE,
  taskTypeVersion: 'task-v1',
  policyVersion: 'policy-v1',
  registryVersion: 'registry-v1',
  environment: 'development' as const,
  region: 'us-east',
  residency: 'us',
  selectedAt: '2026-12-10T00:00:00.000Z',
};

function makeHarness(authorize?: (p: AuthenticatedPrincipal, op: string) => boolean) {
  const descriptions = new Map<string, string | undefined>();
  const existing = new Set<string>(['task-1']);
  const standalone = new Map<string, StandaloneTaskInputRecord>();

  const makeView = (taskId: string): TaskProjectionView => {
    const desc = descriptions.get(taskId);
    return {
      taskId,
      taskType: TASK_TYPE,
      workflowId: `wf-${taskId}`,
      targetId: 'target-1',
      attempt: 1,
      status: 'succeeded',
      revision: 1,
      ...(desc === undefined ? {} : { description: desc }),
      projectionUpdatedAt: '2026-12-10T00:00:00.000Z',
      freshness: 'fresh',
      targetSnapshot: snapshot,
    };
  };

  const makeResult = (taskId: string): TaskQueryResult => ({
    workflow: {
      schemaVersion: '1',
      taskType: TASK_TYPE,
      taskId,
      workflowId: `wf-${taskId}`,
      targetId: 'target-1',
      attempt: 1,
      status: 'running',
      committedSlices: 0,
      manualRetries: 0,
    },
    projectionFreshness: 'fresh',
    targetSnapshot: snapshot,
  });

  const store: TaskProjectionQueryStore = {
    async listTaskViews() {
      return [...existing].map(makeView);
    },
    async getTaskView(_tenant, taskId) {
      return existing.has(taskId) ? makeView(taskId) : undefined;
    },
    async updateTaskDescription(_tenant, taskId, description) {
      if (!existing.has(taskId)) return false;
      const trimmed = description === null ? null : description.trim();
      descriptions.set(taskId, trimmed && trimmed.length > 0 ? trimmed : undefined);
      return true;
    },
    async listTaskEvents() { return []; },
    async listTaskArtifacts() { return []; },
    async getTaskArtifact() { return undefined; },
    async getTaskArtifactBundle() { return undefined; },
  };

  const controller: TaskControllerPort = {
    async create(req) {
      existing.add(req.taskId);
      return makeResult(req.taskId);
    },
    async query(taskId) { return makeResult(taskId); },
    async signal(taskId) { return makeResult(taskId); },
    async cancel(taskId) { return makeResult(taskId); },
    async retry(taskId) { return makeResult(taskId); },
  };

  const app = Fastify({ logger: false });
  registerTaskRoutes(app, controller, {
    tenantId: 'tenant-local',
    queryStore: store,
    standaloneInputs: {
      async writeStandaloneTaskInput(record) {
        standalone.set(record.taskId, record);
        return { status: 'stored' };
      },
      async getStandaloneTaskInput(_tenant, taskId) {
        return standalone.get(taskId);
      },
    },
    authenticator: { authenticate: (id) => (id === principal.authenticationId ? principal : undefined) },
    authorizer: { authorize: authorize ?? (() => true) },
  });

  return { app, descriptions };
}

describe('Task description API', () => {
  const headers = { 'x-authentication-id': 'auth-op' };

  it('updates, reads, and clears description via PATCH /v1/tasks/:taskId', async () => {
    const { app } = makeHarness();
    const res1 = await app.inject({
      method: 'PATCH',
      url: '/v1/tasks/task-1',
      headers,
      payload: { description: '  每日公网巡检任务  ' },
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.json()).toMatchObject({ taskId: 'task-1', description: '每日公网巡检任务' });

    const list = await app.inject({ method: 'GET', url: '/v1/tasks', headers });
    expect(list.json()).toMatchObject({ tasks: [{ taskId: 'task-1', description: '每日公网巡检任务' }] });

    const resClear = await app.inject({
      method: 'PATCH',
      url: '/v1/tasks/task-1',
      headers,
      payload: { description: null },
    });
    expect(resClear.statusCode).toBe(200);
    expect(resClear.json().description).toBeUndefined();

    await app.close();
  });

  it('rejects invalid PATCH payloads, missing tasks, and unauthorized callers', async () => {
    const { app } = makeHarness((_p, op) => op !== 'update');
    const forbidden = await app.inject({
      method: 'PATCH',
      url: '/v1/tasks/task-1',
      headers,
      payload: { description: 'denied' },
    });
    expect(forbidden.statusCode).toBe(403);
    await app.close();

    const h = makeHarness();
    expect((await h.app.inject({ method: 'PATCH', url: '/v1/tasks/task-1', headers, payload: {} })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'PATCH', url: '/v1/tasks/task-1', headers, payload: { description: 'ok', extra: 1 } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'PATCH', url: '/v1/tasks/task-1', headers, payload: { description: 123 } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'PATCH', url: '/v1/tasks/task-1', headers, payload: { description: 'x'.repeat(TASK_DESCRIPTION_MAX_LENGTH + 1) } })).statusCode).toBe(400);
    expect((await h.app.inject({ method: 'PATCH', url: '/v1/tasks/missing', headers, payload: { description: 'ok' } })).statusCode).toBe(404);
    await h.app.close();
  });

  it('persists description on POST /v1/tasks and POST /v1/tasks/adhoc', async () => {
    const { app } = makeHarness();
    const created = await app.inject({
      method: 'POST',
      url: '/v1/tasks',
      headers,
      payload: {
        taskId: 'task-created-1',
        inputRef: 'task-input://tenant-local/task-created-1',
        description: '从工作流直接创建的任务',
      },
    });
    expect(created.statusCode).toBe(202);
    const fetched = await app.inject({ method: 'GET', url: '/v1/tasks/task-created-1', headers });
    expect(fetched.json()).toMatchObject({ taskId: 'task-created-1', description: '从工作流直接创建的任务' });

    const adhoc = await app.inject({
      method: 'POST',
      url: '/v1/tasks/adhoc',
      headers,
      payload: {
        taskId: 'adhoc-desc-1',
        title: '巡检',
        prompt: '检查服务状态',
        description: '手动触发的一次性巡检描述',
      },
    });
    expect(adhoc.statusCode).toBe(202);
    expect(adhoc.json()).toMatchObject({ taskId: 'adhoc-desc-1', description: '手动触发的一次性巡检描述' });
    const fetchedAdhoc = await app.inject({ method: 'GET', url: '/v1/tasks/adhoc-desc-1', headers });
    expect(fetchedAdhoc.json()).toMatchObject({ taskId: 'adhoc-desc-1', title: '巡检', description: '手动触发的一次性巡检描述' });

    await app.close();
  });
});
