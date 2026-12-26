import { describe, expect, it } from 'vitest';
import { Pool } from 'pg';
import { TASK_TYPE } from '@sage/task-domain';
import { PostgresTaskStore } from './index.js';

function createFakePool(rows: Record<string, unknown>[]): Pool {
  return Object.assign(Object.create(Pool.prototype) as Pool, {
    query: async () => ({ rows, rowCount: rows.length }),
    end: async () => undefined
  });
}

function makeTaskViewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    tenant_id: 'tenant-1',
    task_id: 'task-1',
    workflow_id: 'wf-1',
    task_type: TASK_TYPE,
    status: 'started',
    target_snapshot: {
      schemaVersion: '1', snapshotId: 'snap-1', routeDecisionId: 'dec-1',
      targetId: 'target-1', targetProfileVersion: 'v1', clusterId: 'c1', isolationKey: 'iso',
      endpoint: 'http://temporal:7233', namespace: 'sage-dev', taskQueue: 'sage-agent-task-v1',
      credentialRef: 'secret://temporal/dev', taskType: TASK_TYPE, taskTypeVersion: '1',
      policyVersion: '1', registryVersion: '1', environment: 'development', region: 'local', residency: 'local',
      selectedAt: '2026-12-26T01:00:00.000Z'
    },
    route_decision: {
      schemaVersion: '1', decisionId: 'dec-1', taskId: 'task-1', taskType: TASK_TYPE,
      tenantId: 'tenant-1', actorId: 'actor-1', contextId: 'ctx-1', environment: 'development',
      region: 'local', residency: 'local', registryVersion: '1', policyVersion: '1',
      candidates: [], explanation: 'ok', decidedAt: '2026-12-26T01:00:00.000Z'
    },
    start_envelope: {
      schemaVersion: '1', workflowType: 'AgentTaskWorkflow', workflowId: 'wf-1',
      taskQueue: 'sage-agent-task-v1', snapshotId: 'snap-1',
      input: {
        schemaVersion: '1', taskType: TASK_TYPE, taskId: 'task-1', tenantId: 'tenant-1',
        workflowId: 'wf-1', targetId: 'target-1', inputRef: 'task-input://test/1',
        attempt: 1, maxSlices: 1, sliceDelayMs: 100,
        slice: { maxTurns: 1, maxToolCalls: 1, maxTokens: 100, timeoutMs: 1000 }
      }
    },
    created_at: '2026-12-26T01:00:00.000Z',
    workflow_started_at: '2026-12-26T01:00:01.000Z',
    start_failure_code: null,
    lifecycle_path: 'DURABLE_COORDINATOR_V2',
    owner_token: null,
    owner_state: 'STARTED',
    start_idempotency_key: null,
    adapter_ref: null,
    runtime_ref: null,
    logical_cursor: null,
    prepared_at: null,
    starting_at: null,
    owner_acquired_at: null,
    owner_released_at: null,
    last_owner_conflict_at: null,
    last_start_error_code: null,
    description: null,
    projection_task_id: 'task-1',
    attempt: 1,
    projection_status: 'succeeded',
    revision: 1,
    projection_source: 'writer',
    history_event_id: '10',
    checkpoint_ref: null,
    artifact_ref: null,
    last_control_id: null,
    projection_updated_at: '2026-12-26T01:03:21.500Z',
    history_observed_at: '2026-12-26T01:03:21.500Z',
    projection_failure_code: null,
    projection_failure_detail: null,
    ...overrides
  };
}

describe('PostgresTaskStore task view timing fields', () => {
  it('exposes createdAt, startedAt, completedAt, and durationMs for terminal tasks', async () => {
    const store = new PostgresTaskStore(createFakePool([makeTaskViewRow()]));
    const views = await store.listTaskViews('tenant-1', {}, new Date('2026-12-26T02:00:00.000Z'));
    expect(views).toHaveLength(1);
    expect(views[0]).toMatchObject({
      taskId: 'task-1',
      status: 'succeeded',
      createdAt: '2026-12-26T01:00:00.000Z',
      startedAt: '2026-12-26T01:00:01.000Z',
      completedAt: '2026-12-26T01:03:21.500Z',
      durationMs: 200_500
    });
  });

  it('falls back to createdAt when workflow_started_at is null', async () => {
    const store = new PostgresTaskStore(createFakePool([
      makeTaskViewRow({ workflow_started_at: null, projection_status: 'failed', projection_updated_at: '2026-12-26T01:00:12.000Z' })
    ]));
    const view = await store.getTaskView('tenant-1', 'task-1', new Date('2026-12-26T02:00:00.000Z'));
    expect(view?.createdAt).toBe('2026-12-26T01:00:00.000Z');
    expect(view?.startedAt).toBeUndefined();
    expect(view?.completedAt).toBe('2026-12-26T01:00:12.000Z');
    expect(view?.durationMs).toBe(12_000);
  });

  it('omits completedAt and durationMs for running tasks and unavailable projections', async () => {
    const store = new PostgresTaskStore(createFakePool([
      makeTaskViewRow({ task_id: 'task-running', projection_task_id: 'task-running', projection_status: 'running' }),
      makeTaskViewRow({ task_id: 'task-unavail', projection_task_id: null, projection_updated_at: undefined })
    ]));
    const views = await store.listTaskViews('tenant-1', {}, new Date('2026-12-26T01:03:25.000Z'));
    expect(views[0]?.startedAt).toBe('2026-12-26T01:00:01.000Z');
    expect(views[0]?.completedAt).toBeUndefined();
    expect(views[0]?.durationMs).toBeUndefined();
    expect(views[1]?.createdAt).toBe('2026-12-26T01:00:00.000Z');
    expect(views[1]?.startedAt).toBe('2026-12-26T01:00:01.000Z');
    expect(views[1]?.completedAt).toBeUndefined();
    expect(views[1]?.durationMs).toBeUndefined();
  });

  it('clamps negative durations to zero on clock skew', async () => {
    const store = new PostgresTaskStore(createFakePool([
      makeTaskViewRow({
        workflow_started_at: '2026-12-26T01:05:00.000Z',
        projection_updated_at: '2026-12-26T01:04:50.000Z'
      })
    ]));
    const view = await store.getTaskView('tenant-1', 'task-1', new Date('2026-12-26T02:00:00.000Z'));
    expect(view?.durationMs).toBe(0);
  });
});
