import { describe, expect, it } from 'vitest';
import type { AgentTaskSpec } from '@sage/agent-contracts';
import type { AgentTaskSpecStorePort, AdapterHealth, ProductionConsumptionLedgerPort, ScheduleControlStore, ScheduleSnapshot } from '@sage/platform-ports';
import { InMemoryScheduleControlStore } from '@sage/local-fakes';
import type { AdmissionAuditOutboxPortV1, AdmissionAuditRecordV1, AdmissionIdempotencyRecordV1, AdmissionIdempotencyStoreV1, PackageRunManifestSummary, ScheduleDispatchReleaseResolution } from '@sage/agent-run-admission';
import { createScheduleDispatcherActivities, type DispatcherReleaseResolver } from './schedule-activities.js';
import { resolveScheduleRuntimeEnvSnapshot } from './schedule-runtime.js';

const definition = (overrides: Partial<ScheduleSnapshot['definition']> = {}): ScheduleSnapshot['definition'] => ({
  schemaVersion: '1', scheduleId: 'daily-brief', tenantId: 'tenant-a',
  trigger: { kind: 'interval', everyMs: 60_000 },
  overlapPolicy: 'SKIP', misfirePolicy: 'SKIP',
  releaseBinding: { strategy: 'FIXED', releaseId: 'release-1', contentDigest: `sha256:${'a'.repeat(64)}` },
  targetConstraints: { allowedEnvironments: ['local'] },
  budget: { limits: [{ dimension: 'runs', limit: 100 }] },
  invocation: { task: 'daily', params: { window: 7 } },
  ...overrides
});

const snapshot = async (store: ScheduleControlStore, snap: Partial<ScheduleSnapshot> = {}): Promise<void> => {
  await store.putRecord({
    snapshot: { schemaVersion: '1', definition: definition(), revision: 1, state: 'ACTIVE', contentDigest: `sha256:${'b'.repeat(64)}`, createdAtMs: 1_000, updatedAtMs: 1_000, ...snap },
    ...(snap.definition?.releaseBinding.strategy === 'FOLLOW' ? { followAnchorReleaseId: 'release-1' } : {})
  });
};

const manifest: PackageRunManifestSummary = {
  id: 'finance-briefing', version: '2.0.0', entry: 'prompts/system.md',
  modelRoute: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  skillRefs: [], capabilityRefs: [],
  budgets: { maxTokens: 6_000, maxToolCalls: 4, maxDurationMs: 10_000 },
  inputs: [{ name: 'window', type: 'number', required: false, default: 7 }],
  tasks: [{ name: 'daily', entry: 'prompts/system.md', params: [{ name: 'window', from: { kind: 'input', input: 'window' } }], output: {} }]
};

const resolution: ScheduleDispatchReleaseResolution = {
  release: { releaseRef: 'release://release-1', releaseId: 'release-1', releaseDigest: `sha256:${'a'.repeat(64)}`, packageId: 'finance-briefing', packageVersion: '2.0.0', ownerRef: 'owner', engineIds: ['engine-local'], kernelContractMajor: 1 },
  manifest, entryPrompt: '系统提示词', references: []
};

const idempotencyStore = (): AdmissionIdempotencyStoreV1 => {
  const records = new Map<string, AdmissionIdempotencyRecordV1>();
  return {
    get: async (input) => records.get(`${input.tenantId}\u0000${input.idempotencyKey}`),
    putIfAbsent: async (input) => {
      const key = `${input.record.tenantId}\u0000${input.record.idempotencyKey}`;
      const existing = records.get(key);
      if (existing !== undefined) return { status: 'existing', record: existing };
      records.set(key, input.record);
      return { status: 'created', record: input.record };
    },
    putTerminal: async (input) => {
      const key = `${input.record.tenantId}\u0000${input.record.idempotencyKey}`;
      records.set(key, input.record);
      return { status: 'stored', record: input.record };
    }
  };
};
const auditOutbox = (): AdmissionAuditOutboxPortV1 => {
  const records: AdmissionAuditRecordV1[] = [];
  return { append: async (input) => { records.push(input.record); return 'stored'; } };
};

const resolver = (overrides: Partial<DispatcherReleaseResolver> = {}): DispatcherReleaseResolver => ({
  resolveRelease: async (): Promise<ScheduleDispatchReleaseResolution> => ({ ...resolution, references: [] }),
  ...overrides
});

const ledgerOk = (): ProductionConsumptionLedgerPort => ({
  reserve: undefined as never, commit: undefined as never, release: undefined as never,
  getAuthoritativeBalance: async () => ({ available: {}, reserved: {}, revision: 1 }),
  reconcile: async () => [],
  health: async (): Promise<AdapterHealth> => ({ healthy: true, checkedAt: new Date().toISOString() }),
  checkScheduleBudget: async () => ({ ok: true, available: { runs: 10 }, windowStartMs: 0, usedInWindow: {} }),
  upsertScheduleAccount: async () => 'stored'
});

const specStore = (): AgentTaskSpecStorePort => {
  const specs = new Map<string, AgentTaskSpec>();
  const putSpec = async (input: Parameters<AgentTaskSpecStorePort['putSpec']>[0]): Promise<Awaited<ReturnType<AgentTaskSpecStorePort['putSpec']>>> => {
    const key = `${input.tenantId}\u0000${input.spec.specRef}`;
    const existing = specs.get(key);
    if (existing !== undefined) return { status: 'stored', value: existing } as Awaited<ReturnType<AgentTaskSpecStorePort['putSpec']>>;
    specs.set(key, input.spec);
    return { status: 'stored', value: input.spec } as Awaited<ReturnType<AgentTaskSpecStorePort['putSpec']>>;
  };
  const getSpec = async (input: Parameters<AgentTaskSpecStorePort['getSpec']>[0]): Promise<Awaited<ReturnType<AgentTaskSpecStorePort['getSpec']>>> => specs.get(`${input.tenantId}\u0000${input.specRef}`);
  const health = async (): Promise<AdapterHealth> => ({ healthy: true, checkedAt: new Date().toISOString() });
  return { putSpec, getSpec, health };
};

const harness = (store: ScheduleControlStore, resolverOverride: DispatcherReleaseResolver = resolver(), ledger: ProductionConsumptionLedgerPort | undefined = ledgerOk()) => {
  const startedRuns: string[] = [];
  const writtenInputs: string[] = [];
  const activities = createScheduleDispatcherActivities({
    scheduleStore: store,
    ...(ledger === undefined ? {} : { ledger }),
    releaseResolver: resolverOverride,
    specStore: specStore(),
    idempotencyStore: idempotencyStore(),
    auditOutbox: auditOutbox(),
    writePackageInput: async (record) => { writtenInputs.push(record.taskId); },
    startRun: async (input) => { startedRuns.push(input.taskId); },
    now: () => new Date(10_000)
  });
  return { activities, startedRuns, writtenInputs };
};

const dispatchInput = (occurrenceId = '2026-08-29T09:00:00Z') => ({
  schemaVersion: '1' as const, tenantId: 'tenant-a', scheduleId: 'daily-brief', occurrenceId,
  occurrenceKey: `schedule:daily-brief:occ:${occurrenceId}`, dueAtMs: 9_000, definitionDigest: `sha256:${'c'.repeat(64)}`
});

describe('schedule dispatcher activities', () => {
  it('admits a FIXED trigger through package-run admission and records one SUCCEEDED event', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store);
    const { activities, startedRuns, writtenInputs } = harness(store);
    const result = await activities.dispatchScheduleOccurrence(dispatchInput());
    expect(result.outcome).toBe('SUCCEEDED');
    expect(result.taskId).toMatch(/^pkg-sched-daily-brief-/);
    expect(startedRuns).toEqual([result.taskId]);
    expect(writtenInputs).toEqual([result.taskId]);
    const events = await store.listTriggerEvents({ tenantId: 'tenant-a', scheduleId: 'daily-brief' }, { limit: 10 });
    if (events[0]?.kind !== 'SUCCEEDED') throw new Error(`debug: ${JSON.stringify(events)}`);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'SUCCEEDED', occurrenceId: '2026-08-29T09:00:00Z', taskId: result.taskId });
    // 同一 occurrence 重复投递：确定性 taskId + 幂等键 → 同一 task/spec，不重复启动 run。
    const replay = await activities.dispatchScheduleOccurrence(dispatchInput());
    expect(replay.taskId).toBe(result.taskId);
    expect(startedRuns).toHaveLength(1);
  });

  it('fails stable on FIXED digest drift, missing FOLLOW anchor, and unsupported ledger', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store);
    const drifted = harness(store, resolver({ resolveRelease: async () => ({ ...resolution, release: { ...resolution.release, releaseDigest: `sha256:${'d'.repeat(64)}` } }) }));
    const driftResult = await drifted.activities.dispatchScheduleOccurrence(dispatchInput('drift-1'));
    expect(driftResult.outcome).toBe('FAILED');
    expect(driftResult.errorCode).toBe('SCHEDULE_BINDING_DRIFTED');

    const followStore = new InMemoryScheduleControlStore();
    // 控制面未记录锚点 → FOLLOW 触发稳定失败（不静默跳过、不降级）。
    await followStore.putRecord({ snapshot: { schemaVersion: '1', definition: definition({ releaseBinding: { strategy: 'FOLLOW' } }), revision: 1, state: 'ACTIVE', contentDigest: `sha256:${'b'.repeat(64)}`, createdAtMs: 1, updatedAtMs: 1 } });
    const followHarness = harness(followStore, resolver({ resolveFollowRelease: async () => resolution }));
    const noAnchor = await followHarness.activities.dispatchScheduleOccurrence(dispatchInput('follow-0'));
    expect(noAnchor.errorCode).toBe('SCHEDULE_BINDING_ANCHOR_MISSING');

    const bareStore = new InMemoryScheduleControlStore();
    await bareStore.putRecord({ snapshot: { schemaVersion: '1', definition: definition(), revision: 1, state: 'ACTIVE', contentDigest: `sha256:${'b'.repeat(64)}`, createdAtMs: 1, updatedAtMs: 1 } });
    const noLedger = createLedgerlessHarness(bareStore);
    const result = await noLedger.activities.dispatchScheduleOccurrence(dispatchInput('ledger-1'));
    console.error('LEDGER-RESULT', JSON.stringify(result));
    expect(result.outcome).toBe('FAILED');
    expect(result.errorCode).toBe('LEDGER_SCHEDULE_ACCOUNTS_UNSUPPORTED');
  });

  it('fails closed when the schedule budget is exhausted', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store);
    const exhausted = ledgerOk();
    exhausted.checkScheduleBudget = async () => ({ ok: false, available: { runs: 0 }, windowStartMs: 0, usedInWindow: { runs: 100 } });
    const { activities } = harness(store, resolver(), exhausted);
    const result = await activities.dispatchScheduleOccurrence(dispatchInput('budget-1'));
    expect(result.outcome).toBe('FAILED');
    expect(result.errorCode).toBe('SCHEDULE_BUDGET_EXHAUSTED');
    const events = await store.listTriggerEvents({ tenantId: 'tenant-a', scheduleId: 'daily-brief' }, { limit: 10 });
    expect(events[0]).toMatchObject({ kind: 'FAILED', errorCode: 'SCHEDULE_BUDGET_EXHAUSTED' });
  });

  it('reconciles interval schedules: missed fires recorded once, recorded fires untouched', async () => {
    const clock = { nowMs: 200_000 };
    const store = new InMemoryScheduleControlStore();
    await store.putRecord({ snapshot: { schemaVersion: '1', definition: definition({ trigger: { kind: 'interval', everyMs: 60_000 } }), revision: 1, state: 'ACTIVE', contentDigest: `sha256:${'b'.repeat(64)}`, createdAtMs: 0, updatedAtMs: 0 } });
    const activities = createScheduleDispatcherActivities({
      scheduleStore: store, releaseResolver: resolver(), specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      writePackageInput: async () => undefined, startRun: async () => undefined,
      now: () => new Date(clock.nowMs)
    });
    const report = await activities.reconcileScheduleOccurrences({ schemaVersion: '1', tenantId: 'tenant-a', scheduleId: 'daily-brief', windowStartMs: 0, windowEndMs: 180_000 });
    // 期望触发 60k/120k/180k（锚定 createdAt=0 的 interval 网格），均未执行 → 全部 MISSED。
    expect(report.expected).toBe(4);
    expect(report.missedRecorded).toBe(4);
    const second = await activities.reconcileScheduleOccurrences({ schemaVersion: '1', tenantId: 'tenant-a', scheduleId: 'daily-brief', windowStartMs: 0, windowEndMs: 180_000 });
    expect(second.missedRecorded).toBe(0);
    const events = await store.listTriggerEvents({ tenantId: 'tenant-a', scheduleId: 'daily-brief' }, { limit: 50 });
    expect(events.every(event => event.kind === 'MISSED' && event.occurrenceId.startsWith('recon-'))).toBe(true);
  });

  it('forwards capabilityRefs and multi-turn slice limits when triggering capability-enabled releases', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store);
    const recordedContracts: unknown[] = [];
    const recordedSlices: unknown[] = [];
    const probeManifest: PackageRunManifestSummary = {
      ...manifest,
      capabilityRefs: ['capability://net-probe-readonly/v1'],
      budgets: { maxTurns: 12, maxToolCalls: 40, maxTokens: 60_000, maxDurationMs: 240_000 }
    };
    const activities = createScheduleDispatcherActivities({
      scheduleStore: store,
      ledger: ledgerOk(),
      releaseResolver: resolver({
        resolveRelease: async () => ({ ...resolution, manifest: probeManifest, references: [] })
      }),
      specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      writePackageInput: async (record) => { recordedContracts.push(record.runContract); },
      startRun: async (input) => { recordedSlices.push(input.slice); },
      now: () => new Date(10_000)
    });
    const result = await activities.dispatchScheduleOccurrence(dispatchInput('cap-1'));
    expect(result.outcome).toBe('SUCCEEDED');
    expect(recordedContracts[0]).toMatchObject({
      capabilityRefs: ['capability://net-probe-readonly/v1'],
      appId: 'finance-briefing',
      releaseVersion: '2.0.0',
      triggerSource: 'schedule',
      scheduleId: 'daily-brief',
    });
    expect(recordedSlices[0]).toEqual({ maxTurns: 12, maxToolCalls: 40, maxTokens: 60_000, timeoutMs: 240_000 });
  });

  it('applies resolvedRuntimeEnv executionPolicy.maxTokens override and 1M default on schedule dispatch', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store);
    const recordedSlices: unknown[] = [];
    const activities = createScheduleDispatcherActivities({
      scheduleStore: store,
      ledger: ledgerOk(),
      releaseResolver: resolver({
        resolveRelease: async () => ({
          ...resolution,
          manifest: { ...manifest, capabilityRefs: ['capability://net-probe-readonly/v1'] },
          references: []
        })
      }),
      specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      resolveRuntimeEnv: async () => ({
        executionPolicy: { maxTokens: 2_500_000, maxTurns: 18 }
      }),
      writePackageInput: async () => undefined,
      startRun: async (input) => { recordedSlices.push(input.slice); },
      now: () => new Date(10_000)
    });
    const res = await activities.dispatchScheduleOccurrence(dispatchInput('policy-1'));
    expect(res.outcome).toBe('SUCCEEDED');
    expect(recordedSlices[0]).toMatchObject({ maxTurns: 18, maxTokens: 2_500_000 });
  });

  it('uses per-task prompt, scoped references, merged inputs, and task budgets on schedule dispatch (v2.1)', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store, {
      definition: definition({
        invocation: { task: 'premarket', params: { window: 7, depth: 3 } },
      }),
    });
    const written: Array<{ readonly assembledInput: string; readonly runContract?: unknown }> = [];
    const slices: unknown[] = [];
    const richManifest: PackageRunManifestSummary = {
      ...manifest,
      budgets: { maxTokens: 40_000, maxToolCalls: 8, maxTurns: 6, maxDurationMs: 30_000 },
      tasks: [
        {
          name: 'premarket',
          entry: 'prompts/premarket.md',
          references: ['references/common.md', 'references/premarket.md'],
          inputs: [{ name: 'depth', type: 'number', required: true }],
          params: [
            { name: 'window', from: { kind: 'input', input: 'window' } },
            { name: 'depth', from: { kind: 'input', input: 'depth' } },
          ],
          budgets: { maxTurns: 16, maxDurationMs: 180_000 },
          modelRoute: { provider: 'openai', model: 'gpt-4o-mini' },
          capabilityRefs: ['capability://net-probe-readonly/v1'],
          output: {},
        },
      ],
    };
    const activities = createScheduleDispatcherActivities({
      scheduleStore: store,
      ledger: ledgerOk(),
      releaseResolver: resolver({
        resolveRelease: async () => ({
          ...resolution,
          manifest: richManifest,
          entryPrompt: 'TOP_PROMPT',
          prompts: [
            { relativePath: 'prompts/system.md', content: 'TOP_PROMPT' },
            { relativePath: 'prompts/premarket.md', content: 'SUBTASK_PREMARKET_PROMPT' },
          ],
          references: [
            { relativePath: 'references/common.md', content: 'REF_COMMON' },
            { relativePath: 'references/premarket.md', content: 'REF_PREMARKET' },
            { relativePath: 'references/eod.md', content: 'REF_EOD_EXCLUDED' },
          ],
        }),
      }),
      specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      writePackageInput: async (record) => {
        written.push({ assembledInput: record.assembledInput, runContract: record.runContract });
      },
      startRun: async (input) => {
        slices.push(input.slice);
      },
      now: () => new Date(10_000),
    });

    const result = await activities.dispatchScheduleOccurrence(dispatchInput('v21-task-1'));
    expect(result.outcome).toBe('SUCCEEDED');
    expect(written[0]?.assembledInput).toContain('SUBTASK_PREMARKET_PROMPT');
    expect(written[0]?.assembledInput).not.toContain('TOP_PROMPT');
    expect(written[0]?.assembledInput).toContain('REF_COMMON');
    expect(written[0]?.assembledInput).toContain('REF_PREMARKET');
    expect(written[0]?.assembledInput).not.toContain('REF_EOD_EXCLUDED');
    expect(written[0]?.assembledInput).toContain('depth: 3');
    expect(written[0]?.runContract).toMatchObject({
      task: 'premarket',
      modelRoute: { provider: 'openai', model: 'gpt-4o-mini' },
      capabilityRefs: ['capability://net-probe-readonly/v1'],
    });
    expect(slices[0]).toEqual({ maxTurns: 16, maxToolCalls: 8, maxTokens: 40_000, timeoutMs: 180_000 });
  });

  it('resolveScheduleRuntimeEnvSnapshot merges 5 layers losslessly in worker dispatcher', () => {
    const merged = resolveScheduleRuntimeEnvSnapshot({
      appBinding: {
        tenantId: 'tenant-a',
        appId: 'app-1',
        override: {
          harness: { kind: 'acp', acpAgentId: 'kimi' },
          vaultSecretNames: ['AGENT_API_KEY', 'MARKET_API_KEY'],
          envVars: { MARKET_API_URL: 'https://market.example.invalid' },
          notify: { channelIds: ['ch-1'], onEvents: ['failed'], enableAgentTool: true, maxAgentAlerts: 3 },
          executionPolicy: { permissionMode: 'allow_all', timeoutMs: 600_000 },
        },
        updatedAt: '2026-12-22T00:00:00Z',
      },
      scheduleBinding: {
        tenantId: 'tenant-a',
        scheduleId: 'sched-1',
        override: {
          envVars: { WINDOW: 'morning' },
          executionPolicy: { maxTurns: 12 },
        },
        updatedAt: '2026-12-22T00:00:00Z',
      },
    });
    expect(merged?.vaultSecretNames).toEqual(['AGENT_API_KEY', 'MARKET_API_KEY']);
    expect(merged?.envVars).toEqual({ MARKET_API_URL: 'https://market.example.invalid', WINDOW: 'morning' });
    expect(merged?.notify).toEqual({ channelIds: ['ch-1'], onEvents: ['failed'], enableAgentTool: true, maxAgentAlerts: 3 });
    expect(merged?.executionPolicy).toEqual({ permissionMode: 'allow_all', timeoutMs: 600_000, maxTurns: 12 });
  });

  it('skips with PREFLIGHT_CONDITION_UNMET before budget check or LLM run when preflight does not match', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store, {
      definition: definition({
        preflight: {
          kind: 'http-json',
          url: '{{env:MARKET_URL}}/api/market/global',
          jsonPath: 'markets.CN.day_type',
          equals: 'trading',
        },
      }),
    });
    let budgetChecked = false;
    const ledger = ledgerOk();
    ledger.checkScheduleBudget = async () => {
      budgetChecked = true;
      return { ok: true, available: { runs: 10 }, windowStartMs: 0, usedInWindow: {} };
    };
    const startedRuns: string[] = [];
    const activities = createScheduleDispatcherActivities({
      scheduleStore: store,
      ledger,
      releaseResolver: resolver(),
      specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      resolveRuntimeEnv: async () => ({ envVars: { MARKET_URL: 'http://market.example.internal:8045' } }),
      evaluatePreflight: async ({ envVars }) => {
        expect(envVars?.MARKET_URL).toBe('http://market.example.internal:8045');
        return {
          decision: 'skip',
          errorCode: 'PREFLIGHT_CONDITION_UNMET',
          detail: 'preflight markets.CN.day_type="holiday" did not match',
        };
      },
      writePackageInput: async () => undefined,
      startRun: async (input) => { startedRuns.push(input.taskId); },
      now: () => new Date(10_000),
    });

    const res = await activities.dispatchScheduleOccurrence(dispatchInput('preflight-skip-1'));
    expect(res).toMatchObject({ outcome: 'SKIPPED', errorCode: 'PREFLIGHT_CONDITION_UNMET' });
    expect(budgetChecked).toBe(false);
    expect(startedRuns).toEqual([]);
    const events = await store.listTriggerEvents({ tenantId: 'tenant-a', scheduleId: 'daily-brief' }, { limit: 10 });
    expect(events[0]).toMatchObject({
      kind: 'SKIPPED',
      errorCode: 'PREFLIGHT_CONDITION_UNMET',
      detail: 'preflight markets.CN.day_type="holiday" did not match',
    });
  });

  it('fails stably on preflight SSRF denial or onError=fail and proceeds when preflight returns run', async () => {
    const store = new InMemoryScheduleControlStore();
    await snapshot(store, {
      definition: definition({
        preflight: {
          kind: 'http-json',
          url: 'https://api.example.com/status',
          jsonPath: 'ok',
          equals: true,
          onError: 'fail',
        },
      }),
    });
    const startedRuns: string[] = [];
    const failingActivities = createScheduleDispatcherActivities({
      scheduleStore: store,
      ledger: ledgerOk(),
      releaseResolver: resolver(),
      specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      evaluatePreflight: async () => ({
        decision: 'fail',
        errorCode: 'PREFLIGHT_SSRF_DENIED',
        detail: 'OUTBOUND_METADATA_HOST_DENIED',
      }),
      writePackageInput: async () => undefined,
      startRun: async (input) => { startedRuns.push(input.taskId); },
      now: () => new Date(10_000),
    });
    const denied = await failingActivities.dispatchScheduleOccurrence(dispatchInput('preflight-ssrf-1'));
    expect(denied).toMatchObject({ outcome: 'FAILED', errorCode: 'PREFLIGHT_SSRF_DENIED' });
    expect(startedRuns).toEqual([]);

    const passingActivities = createScheduleDispatcherActivities({
      scheduleStore: store,
      ledger: ledgerOk(),
      releaseResolver: resolver(),
      specStore: specStore(),
      idempotencyStore: idempotencyStore(),
      auditOutbox: auditOutbox(),
      evaluatePreflight: async () => ({ decision: 'run', matched: true, reason: 'ok' }),
      writePackageInput: async () => undefined,
      startRun: async (input) => { startedRuns.push(input.taskId); },
      now: () => new Date(10_000),
    });
    const passed = await passingActivities.dispatchScheduleOccurrence(dispatchInput('preflight-pass-1'));
    expect(passed.outcome).toBe('SUCCEEDED');
    expect(startedRuns).toHaveLength(1);
  });
});

function createLedgerlessHarness(store: ScheduleControlStore) {
  // 注意不能走 harness 默认参数（显式 undefined 会触发 ledgerOk() 默认值）。
  const activities = createScheduleDispatcherActivities({
    scheduleStore: store,
    releaseResolver: resolver(),
    specStore: specStore(),
    idempotencyStore: idempotencyStore(),
    auditOutbox: auditOutbox(),
    writePackageInput: async () => undefined, startRun: async () => undefined,
    now: () => new Date(10_000)
  });
  return { activities, startedRuns: [] as string[], writtenInputs: [] as string[] };
}
