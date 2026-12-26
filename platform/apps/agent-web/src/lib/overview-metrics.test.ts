import { describe, expect, it } from 'vitest';
import {
  buildDurationHistogram,
  buildLatencyByDay,
  collectDurationSamples,
  median,
  quantile,
  taskDurationMs
} from './overview-metrics';
import type { ChatRun, TaskView } from './types';

describe('overview-metrics', () => {
  it('computes standard median for odd and even sample counts', () => {
    expect(median([])).toBe(0);
    expect(median([5, 1, 3])).toBe(3);
    // Regression: 6 runs [1.227, 1.589, 1.896, 2.488, 2.861, 2.895] average middle two = 2.192
    expect(median([2.861, 1.227, 1.896, 2.895, 2.488, 1.589])).toBeCloseTo(2.192, 3);
    expect(quantile([10, 20, 30, 40], 0.95)).toBeCloseTo(38.5, 2);
  });

  it('computes taskDurationMs for terminal and active tasks', () => {
    expect(taskDurationMs({ status: 'succeeded', durationMs: 214_200 })).toBe(214_200);
    expect(taskDurationMs({
      status: 'failed',
      startedAt: '2026-12-26T01:00:00.000Z',
      projectionUpdatedAt: '2026-12-26T01:02:30.000Z'
    })).toBe(150_000);
    expect(taskDurationMs({
      status: 'running',
      startedAt: '2026-12-26T01:00:00.000Z'
    }, Date.parse('2026-12-26T01:00:45.000Z'))).toBe(45_000);
    expect(taskDurationMs({ status: 'running' })).toBeUndefined();
  });

  it('filters samples by sinceMs and merges chat runs with succeeded/failed tasks (excluding cancelled)', () => {
    const sinceMs = Date.parse('2026-12-12T00:00:00.000Z');
    const chatRuns: ChatRun[] = [
      {
        schemaVersion: '1', runId: 'old-chat', sessionId: 's1', userMessageId: 'm1', attempt: 1,
        status: 'succeeded', startedAt: '2026-11-07T02:28:26.000Z', completedAt: '2026-11-07T02:28:29.000Z'
      },
      {
        schemaVersion: '1', runId: 'recent-chat', sessionId: 's1', userMessageId: 'm2', attempt: 1,
        status: 'succeeded', startedAt: '2026-12-25T10:00:00.000Z', completedAt: '2026-12-25T10:00:04.500Z'
      }
    ];
    const tasks: TaskView[] = [
      {
        taskId: 't-ok', status: 'succeeded',
        createdAt: '2026-12-26T01:00:00.000Z', startedAt: '2026-12-26T01:00:00.000Z',
        completedAt: '2026-12-26T01:03:30.000Z', durationMs: 210_000
      },
      {
        taskId: 't-fail', status: 'failed',
        createdAt: '2026-12-26T02:00:00.000Z', startedAt: '2026-12-26T02:00:00.000Z',
        completedAt: '2026-12-26T02:06:00.000Z', durationMs: 360_000
      },
      {
        taskId: 't-cancelled', status: 'cancelled',
        createdAt: '2026-12-26T03:00:00.000Z', startedAt: '2026-12-26T03:00:00.000Z',
        completedAt: '2026-12-28T03:00:00.000Z', durationMs: 172_800_000
      },
      {
        taskId: 't-running', status: 'running',
        createdAt: '2026-12-26T04:00:00.000Z', startedAt: '2026-12-26T04:00:00.000Z'
      }
    ];

    const samples = collectDurationSamples(chatRuns, tasks, sinceMs);
    expect(samples.map((s) => [s.source, s.durationSec])).toEqual([
      ['chat', 4.5],
      ['task', 210],
      ['task', 360]
    ]);

    const hist = buildDurationHistogram(samples, (k) => k.split('.').at(-1)!);
    expect(hist).toEqual([
      { label: 'under10s', tasks: 0, chat: 1 },
      { label: 'to30s', tasks: 0, chat: 0 },
      { label: 'to2m', tasks: 0, chat: 0 },
      { label: 'to5m', tasks: 1, chat: 0 },
      { label: 'over5m', tasks: 1, chat: 0 }
    ]);
  });

  it('aggregates daily p50/p95 across merged samples', () => {
    const samples = [
      { source: 'task' as const, startedAt: '2026-12-25T12:00:00.000Z', startedMs: Date.parse('2026-12-25T12:00:00.000Z'), durationSec: 100 },
      { source: 'task' as const, startedAt: '2026-12-25T12:05:00.000Z', startedMs: Date.parse('2026-12-25T12:05:00.000Z'), durationSec: 200 },
      { source: 'chat' as const, startedAt: '2026-12-25T12:10:00.000Z', startedMs: Date.parse('2026-12-25T12:10:00.000Z'), durationSec: 2 }
    ];
    const axis = [{ key: '2026-12-25', label: 'Dec 25' }, { key: '2026-12-26', label: 'Dec 26' }];
    const rows = buildLatencyByDay(samples, axis);
    expect(rows[0]).toEqual({ label: 'Dec 25', p50: 100, p95: 190 });
    expect(rows[1]).toEqual({ label: 'Dec 26', p50: 0, p95: 0 });
  });
});
