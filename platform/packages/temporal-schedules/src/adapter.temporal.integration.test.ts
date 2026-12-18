import { describe, expect, it } from 'vitest';
import type { ScheduleDefinition } from '@sage/platform-ports';
import { runScheduleLifecycleConformance, TemporalScheduleAdapter } from './index.js';

// 真实 Temporal 垂直链路可选 gate（对齐 durability 集成惯例）：默认跳过；本地 compose 栈可用时以
// SAGE_TEMPORAL_ADDRESS=127.0.0.1:17233 运行（pnpm test:schedules:integration）。
const address = process.env.SAGE_TEMPORAL_ADDRESS;
const namespace = process.env.SAGE_TEMPORAL_NAMESPACE ?? 'sage-dev';

describe.skipIf(!address)('TemporalScheduleAdapter vertical integration', () => {
  const unique = `conf${Date.now().toString(36)}`;
  const baseDefinition: ScheduleDefinition = {
    schemaVersion: '1' as const,
    scheduleId: `${unique}-daily`,
    tenantId: `tenant-${unique}`,
    trigger: { kind: 'interval', everyMs: 60_000 },
    overlapPolicy: 'SKIP',
    misfirePolicy: 'SKIP',
    releaseBinding: { strategy: 'FIXED', releaseId: 'release-1', contentDigest: `sha256:${'a'.repeat(64)}` },
    targetConstraints: { allowedEnvironments: ['local'] },
    budget: { limits: [{ dimension: 'runs', limit: 100 }] },
    invocation: { task: 'daily', params: { window: 7 } }
  };

  it('passes the lifecycle conformance battery against the real facility', async () => {
    const adapter = await TemporalScheduleAdapter.connect({ address: address!, namespace });
    try {
      const report = await runScheduleLifecycleConformance(
        { port: adapter, fireOccurrence: async () => undefined, settleRunning: async () => undefined, events: async () => [] },
        { tenantId: baseDefinition.tenantId, definition: baseDefinition }
      );
      expect(report.passed, JSON.stringify(report.cases)).toBe(true);
    } finally {
      await adapter.remove({ tenantId: baseDefinition.tenantId, scheduleId: `${unique}-daily-pause` }).catch(() => undefined);
      await adapter.remove({ tenantId: baseDefinition.tenantId, scheduleId: `${unique}-daily-remove` }).catch(() => undefined);
    }
  });

  it('reports a facility next fire time and mirrors pause state', async () => {
    const adapter = await TemporalScheduleAdapter.connect({ address: address!, namespace });
    const definition = { ...baseDefinition, scheduleId: `${unique}-nextfire` };
    try {
      const snapshot = await adapter.create(definition);
      expect(snapshot.state).toBe('ACTIVE');
      const ref = { tenantId: definition.tenantId, scheduleId: definition.scheduleId };
      const next = await adapter.nextFireAtMs!(ref);
      expect(next).toBeDefined();
      expect(next! - Date.now()).toBeLessThanOrEqual(61_000);
      const paused = await adapter.pause(ref);
      expect(paused.state).toBe('PAUSED');
      expect(await adapter.nextFireAtMs!(ref)).toBeUndefined();
      const resumed = await adapter.resume(ref);
      expect(resumed.state).toBe('ACTIVE');
      expect(await adapter.nextFireAtMs!(ref)).toBeDefined();
    } finally {
      await adapter.remove({ tenantId: definition.tenantId, scheduleId: definition.scheduleId }).catch(() => undefined);
    }
  });

  it('schedules canonical 5-field cron expressions at the exact wall-clock time in timezone', async () => {
    const adapter = await TemporalScheduleAdapter.connect({ address: address!, namespace });
    const hourlyDef: ScheduleDefinition = {
      ...baseDefinition,
      scheduleId: `${unique}-cron-hourly20`,
      trigger: { kind: 'cron', expression: '20 * * * *', timezone: 'Asia/Shanghai' }
    };
    const dailyDef: ScheduleDefinition = {
      ...baseDefinition,
      scheduleId: `${unique}-cron-daily09`,
      trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' }
    };
    try {
      await adapter.create(hourlyDef);
      await adapter.create(dailyDef);
      const hourlyNext = await adapter.nextFireAtMs!({ tenantId: hourlyDef.tenantId, scheduleId: hourlyDef.scheduleId });
      const dailyNext = await adapter.nextFireAtMs!({ tenantId: dailyDef.tenantId, scheduleId: dailyDef.scheduleId });
      expect(hourlyNext).toBeDefined();
      expect(dailyNext).toBeDefined();

      const partsInShanghai = (ms: number) => {
        const fmt = new Intl.DateTimeFormat('en-US', {
          timeZone: 'Asia/Shanghai',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false
        });
        const map = Object.fromEntries(fmt.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
        return { hour: Number(map.hour), minute: Number(map.minute), second: Number(map.second) };
      };

      const hourlyParts = partsInShanghai(hourlyNext!);
      expect(hourlyParts.minute).toBe(20);
      expect(hourlyParts.second).toBe(0);
      expect(hourlyNext! - Date.now()).toBeLessThanOrEqual(61 * 60 * 1000);

      const dailyParts = partsInShanghai(dailyNext!);
      expect(dailyParts.hour).toBe(9);
      expect(dailyParts.minute).toBe(0);
      expect(dailyParts.second).toBe(0);
      expect(dailyNext! - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000 + 60_000);
    } finally {
      await adapter.remove({ tenantId: hourlyDef.tenantId, scheduleId: hourlyDef.scheduleId }).catch(() => undefined);
      await adapter.remove({ tenantId: dailyDef.tenantId, scheduleId: dailyDef.scheduleId }).catch(() => undefined);
    }
  });
});
