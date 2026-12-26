import type { ChatRun, TaskStatus, TaskView } from './types';
import { localDayKey } from './utils';

const TERMINAL_TASK_STATUSES = new Set<TaskStatus>(['succeeded', 'failed', 'cancelled']);

export interface DurationSample {
  readonly source: 'task' | 'chat';
  readonly startedAt: string;
  readonly startedMs: number;
  readonly durationSec: number;
}

export const DURATION_BUCKETS: readonly [key: string, lo: number, hi: number][] = [
  ['overview.charts.durations.under10s', 0, 10],
  ['overview.charts.durations.to30s', 10, 30],
  ['overview.charts.durations.to2m', 30, 120],
  ['overview.charts.durations.to5m', 120, 300],
  ['overview.charts.durations.over5m', 300, Infinity]
];

function parseMs(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

export function isTerminalTaskStatus(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.has(status);
}

/** Returns start timestamp ISO string for a task (`startedAt`, falling back to `createdAt`). */
export function taskStartTime(task: Pick<TaskView, 'startedAt' | 'createdAt'>): string | undefined {
  return task.startedAt ?? task.createdAt;
}

/**
 * Computes elapsed milliseconds for a task:
 * - Terminal tasks use server `durationMs`, or fall back to `(completedAt ?? projectionUpdatedAt) - (startedAt ?? createdAt)`.
 * - Active tasks compute `nowMs - (startedAt ?? createdAt)`.
 */
export function taskDurationMs(task: Pick<TaskView, 'status' | 'createdAt' | 'startedAt' | 'completedAt' | 'durationMs' | 'projectionUpdatedAt'>, nowMs: number = Date.now()): number | undefined {
  const terminal = isTerminalTaskStatus(task.status);
  if (terminal && typeof task.durationMs === 'number' && Number.isFinite(task.durationMs) && task.durationMs >= 0) {
    return task.durationMs;
  }
  const startMs = parseMs(taskStartTime(task));
  if (startMs === undefined) return undefined;
  if (terminal) {
    const endMs = parseMs(task.completedAt ?? task.projectionUpdatedAt);
    if (endMs === undefined) return undefined;
    return Math.max(0, endMs - startMs);
  }
  return Math.max(0, nowMs - startMs);
}

/**
 * Collects completed execution duration samples within `[sinceMs, +Infinity)`.
 * Includes completed chat runs and `succeeded`/`failed` tasks (`cancelled` tasks are excluded
 * because long-stalled tasks cancelled hours or days later distort latency percentiles).
 */
export function collectDurationSamples(
  chatRuns: readonly ChatRun[],
  tasks: readonly TaskView[],
  sinceMs: number
): DurationSample[] {
  const samples: DurationSample[] = [];
  for (const run of chatRuns) {
    const startMs = parseMs(run.startedAt);
    const endMs = parseMs(run.completedAt);
    if (startMs === undefined || endMs === undefined || startMs < sinceMs) continue;
    samples.push({
      source: 'chat',
      startedAt: run.startedAt,
      startedMs: startMs,
      durationSec: Math.max(0, endMs - startMs) / 1000
    });
  }
  for (const task of tasks) {
    if (task.status !== 'succeeded' && task.status !== 'failed') continue;
    const startIso = taskStartTime(task);
    const startMs = parseMs(startIso);
    if (startIso === undefined || startMs === undefined || startMs < sinceMs) continue;
    const durMs = taskDurationMs(task);
    if (durMs === undefined) continue;
    samples.push({
      source: 'task',
      startedAt: startIso,
      startedMs: startMs,
      durationSec: durMs / 1000
    });
  }
  return samples;
}

/** Linear-interpolated quantile (`p` in `[0, 1]`). For `p = 0.5` this matches the standard median (averaging middle two values on even counts). */
export function quantile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const clamped = Math.min(1, Math.max(0, p));
  const index = clamped * (sorted.length - 1);
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (index - lo);
}

export function median(values: readonly number[]): number {
  return quantile(values, 0.5);
}

export function buildDurationHistogram(
  samples: readonly DurationSample[],
  labelOf: (key: string) => string
): { label: string; tasks: number; chat: number }[] {
  return DURATION_BUCKETS.map(([key, lo, hi]) => {
    let tasks = 0;
    let chat = 0;
    for (const s of samples) {
      if (s.durationSec >= lo && s.durationSec < hi) {
        if (s.source === 'task') tasks += 1;
        else chat += 1;
      }
    }
    return { label: labelOf(key), tasks, chat };
  });
}

export function buildLatencyByDay(
  samples: readonly DurationSample[],
  axis: readonly { key: string; label: string }[]
): { label: string; p50: number; p95: number }[] {
  const byDay = new Map<string, number[]>();
  for (const s of samples) {
    const key = localDayKey(s.startedMs);
    if (key === null) continue;
    const list = byDay.get(key);
    if (list) list.push(s.durationSec);
    else byDay.set(key, [s.durationSec]);
  }
  const round1 = (value: number) => Math.round(value * 10) / 10;
  return axis.map((day) => {
    const xs = byDay.get(day.key) ?? [];
    return { label: day.label, p50: round1(quantile(xs, 0.5)), p95: round1(quantile(xs, 0.95)) };
  });
}
