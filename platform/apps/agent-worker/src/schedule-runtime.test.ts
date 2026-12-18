import { describe, expect, it } from 'vitest';
import { httpScheduleRunStarter } from './schedule-runtime.js';

describe('httpScheduleRunStarter', () => {
  it('posts task start request to agent-api internal schedule-dispatch endpoint with bearer token', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), ...(init === undefined ? {} : { init }) });
      return new Response(JSON.stringify({ schemaVersion: 'ScheduleDispatchRunResult.v1', taskId: 'pkg-sched-daily-1' }), {
        status: 202,
        headers: { 'content-type': 'application/json' }
      });
    };

    const startRun = httpScheduleRunStarter({ apiBaseUrl: 'http://agent-api:9610', serviceToken: 'secret-token' }, fakeFetch);
    await startRun({
      taskId: 'pkg-sched-daily-1',
      inputRef: 'task-input://package/tenant-local/pkg-sched-daily-1',
      slice: { maxTurns: 6, maxToolCalls: 12, maxTokens: 32_000, timeoutMs: 120_000 }
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://agent-api:9610/internal/schedule-dispatch/runs');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(calls[0]?.init?.headers).toEqual({
      'content-type': 'application/json',
      authorization: 'Bearer secret-token'
    });
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      taskId: 'pkg-sched-daily-1',
      inputRef: 'task-input://package/tenant-local/pkg-sched-daily-1',
      slice: { maxTurns: 6, maxToolCalls: 12, maxTokens: 32_000, timeoutMs: 120_000 }
    });
  });

  it('omits slice when undefined and throws SCHEDULE_RUN_START_FAILED on non-2xx responses', async () => {
    const bodies: unknown[] = [];
    const okFetch: typeof fetch = async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 202 });
    };
    await httpScheduleRunStarter({ apiBaseUrl: 'http://agent-api:9610' }, okFetch)({
      taskId: 'pkg-sched-daily-2',
      inputRef: 'task-input://package/tenant-local/pkg-sched-daily-2'
    });
    expect(bodies).toEqual([{ taskId: 'pkg-sched-daily-2', inputRef: 'task-input://package/tenant-local/pkg-sched-daily-2' }]);

    const failFetch: typeof fetch = async () => new Response('{"error":{"code":"TARGET_CLUSTER_UNAVAILABLE"}}', { status: 503 });
    await expect(
      httpScheduleRunStarter({ apiBaseUrl: 'http://agent-api:9610', serviceToken: 'tok' }, failFetch)({
        taskId: 'pkg-sched-daily-3',
        inputRef: 'task-input://package/tenant-local/pkg-sched-daily-3'
      })
    ).rejects.toThrow(/SCHEDULE_RUN_START_FAILED: dispatch start HTTP 503/);
  });
});
