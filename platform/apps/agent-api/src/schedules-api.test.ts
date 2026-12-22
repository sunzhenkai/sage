import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { InMemoryScheduleControlStore } from '@sage/local-fakes';
import { scheduleDefinitionDigest, type SchedulePort, type ScheduleSnapshot } from '@sage/platform-ports';
import type { AppStatusLookup } from './app-status.js';
import { registerSchedulesRoutes, type ScheduleApiAuditPort, type ScheduleApiReleaseResolver } from './schedules-api.js';

const definition = {
  schemaVersion: '1' as const,
  scheduleId: 'daily-brief',
  tenantId: 'tenant-a',
  trigger: { kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Shanghai' },
  overlapPolicy: 'SKIP' as const,
  misfirePolicy: 'SKIP' as const,
  releaseBinding: { strategy: 'FIXED', releaseId: 'release-1', contentDigest: `sha256:${'a'.repeat(64)}` },
  targetConstraints: { allowedEnvironments: ['local'] },
  budget: { limits: [{ dimension: 'runs', limit: 100 }] },
  invocation: { task: 'daily', params: { window: 7 } }
};

class FakeFacility implements SchedulePort {
  readonly #records = new Map<string, ScheduleSnapshot>();
  readonly triggeredIds: string[] = [];
  readonly updateCalls: Array<{ readonly scheduleId: string; readonly expectedRevision: number }> = [];
  async create(snap: ScheduleSnapshot['definition']): Promise<ScheduleSnapshot> {
    const key = `${snap.tenantId}\u0000${snap.scheduleId}`;
    if (this.#records.has(key)) throw new Error('SCHEDULE_ALREADY_EXISTS: dup');
    const snapshot: ScheduleSnapshot = { schemaVersion: '1', definition: snap, revision: 1, state: 'ACTIVE', contentDigest: scheduleDefinitionDigest(snap), createdAtMs: 1, updatedAtMs: 1 };
    this.#records.set(key, snapshot);
    return snapshot;
  }
  async update(def: Parameters<SchedulePort['update']>[0], expectedRevision: number): ReturnType<SchedulePort['update']> {
    const key = `${def.tenantId}\u0000${def.scheduleId}`;
    const existing = this.#records.get(key);
    if (existing === undefined) throw new Error('SCHEDULE_NOT_FOUND: missing');
    this.updateCalls.push({ scheduleId: def.scheduleId, expectedRevision });
    const next: ScheduleSnapshot = {
      ...existing,
      definition: def,
      revision: expectedRevision + 1,
      contentDigest: scheduleDefinitionDigest(def),
      updatedAtMs: 3,
    };
    this.#records.set(key, next);
    return next;
  }
  async trigger(ref: { tenantId: string; scheduleId: string }): Promise<void> {
    const existing = this.#records.get(`${ref.tenantId}\u0000${ref.scheduleId}`);
    if (existing === undefined) throw new Error('SCHEDULE_NOT_FOUND: missing');
    this.triggeredIds.push(ref.scheduleId);
  }
  async pause(ref: { tenantId: string; scheduleId: string }) { return this.#transition(ref, 'PAUSED'); }
  async resume(ref: { tenantId: string; scheduleId: string }) { return this.#transition(ref, 'ACTIVE'); }
  async remove(ref: { tenantId: string; scheduleId: string }) { this.#records.delete(`${ref.tenantId}\u0000${ref.scheduleId}`); }
  async describe(ref: { tenantId: string; scheduleId: string }) { return this.#records.get(`${ref.tenantId}\u0000${ref.scheduleId}`); }
  async nextFireAtMs(ref: { tenantId: string; scheduleId: string }) { const snap = await this.describe(ref); return snap?.state === 'ACTIVE' ? 5_000 : undefined; }
  async health() { return { healthy: true, checkedAt: new Date().toISOString() }; }
  #transition(ref: { tenantId: string; scheduleId: string }, state: ScheduleSnapshot['state']): ScheduleSnapshot {
    const snapshot = this.#records.get(`${ref.tenantId}\u0000${ref.scheduleId}`);
    if (snapshot === undefined) throw new Error('SCHEDULE_NOT_FOUND: missing');
    const next = { ...snapshot, state, updatedAtMs: 2 };
    this.#records.set(`${ref.tenantId}\u0000${ref.scheduleId}`, next);
    return next;
  }
}

interface Harness { app: ReturnType<typeof Fastify>; audit: { records: { decision: string; reasonCode: string }[] }; facility: FakeFacility; store: InMemoryScheduleControlStore }

const build = (options: {
  readonly principal?: AuthenticatedPrincipal | null;
  readonly appStatus?: AppStatusLookup;
  readonly releaseResolver?: ScheduleApiReleaseResolver;
  readonly scheduleAccounts?: {
    upsertScheduleAccount: (input: {
      readonly tenantId: string;
      readonly scheduleId: string;
      readonly limits: Readonly<Record<string, number>>;
      readonly windowMs?: number;
    }) => Promise<'stored' | 'existing'>;
  };
} = {}): Harness => {
  const app = Fastify();
  const store = new InMemoryScheduleControlStore();
  const facility = new FakeFacility();
  const audit: { records: { decision: string; reasonCode: string }[] } = { records: [] };
  const auditPort: ScheduleApiAuditPort = { append: async (input) => { audit.records.push({ decision: input.decision, reasonCode: input.reasonCode }); } };
  const defaultResolver: ScheduleApiReleaseResolver = {
    resolveRelease: async (_tenant, releaseId) => releaseId === 'release-1' ? {
      release: { releaseRef: 'release://release-1', releaseId, contentDigest: `sha256:${'a'.repeat(64)}`, packageId: 'demo-app' },
      manifest: {
        tasks: [
          { name: 'daily', entry: 'prompts/system.md', params: [], output: {} },
          {
            name: 'weekly',
            entry: 'prompts/weekly.md',
            inputs: [{ name: 'depth', type: 'number', required: false, default: 3 }],
            params: [],
            output: {},
            defaultSchedule: {
              scheduleId: 'demo-weekly',
              displayName: 'Weekly Digest',
              enabled: true,
              trigger: { kind: 'cron', expression: '30 9 * * 6', timezone: 'Asia/Shanghai' },
              overlapPolicy: 'SKIP',
              misfirePolicy: 'SKIP',
              budgetRunsPerDay: 4,
              params: { depth: 5 },
              preflight: {
                kind: 'http-json',
                url: '{{env:API_BASE}}/status',
                method: 'GET',
                headers: { Authorization: 'Bearer {{vault:API_TOKEN}}' },
                timeoutMs: 5_000,
                jsonPath: 'market.open',
                equals: true,
                onError: 'run',
              },
            },
          },
          {
            name: 'optional-paused',
            entry: 'prompts/opt.md',
            params: [],
            output: {},
            defaultSchedule: {
              scheduleId: 'demo-optional',
              enabled: false,
              trigger: { kind: 'interval', everyMs: 3_600_000 },
              overlapPolicy: 'SKIP',
              misfirePolicy: 'SKIP',
              budgetRunsPerDay: 2,
            },
          },
        ],
        inputs: [{ name: 'window', type: 'number', required: false, default: 7 }],
      }
    } : undefined,
    resolveLatestAppRelease: async (_tenant, appId) => appId === 'demo-app' ? defaultResolver.resolveRelease('tenant-a', 'release-1') : undefined,
  };
  registerSchedulesRoutes(app, {
    tenantId: 'tenant-a',
    store,
    adapter: facility,
    releaseResolver: options.releaseResolver ?? defaultResolver,
    ...(options.appStatus === undefined ? {} : { appStatus: options.appStatus }),
    ...(options.scheduleAccounts === undefined ? {} : { scheduleAccounts: options.scheduleAccounts }),
    authenticator: {
      authenticateRequest: (): AuthenticatedPrincipal | undefined => options.principal === undefined ? { authenticationId: 'local-dev-auth', principalId: 'local-dev-principal', tenantId: 'tenant-a', roles: ['schedule-operator'] } : options.principal ?? undefined
    },
    audit: auditPort
  });
  return { app, audit, facility, store };
};

describe('/v1/schedules API', () => {
  it('web management requests work without a Bearer token (fixed development principal)', async () => {
    const { app } = build();
    const list = await app.inject({ method: 'GET', url: '/v1/schedules' });
    expect(list.statusCode).toBe(200);
    const created = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(created.statusCode).toBe(201);
    expect(created.json().definition.tenantId).toBe('tenant-a');
  });

  it('still rejects a request the runtime authenticator cannot resolve', async () => {
    const { app } = build({ principal: null });
    const response = await app.inject({ method: 'GET', url: '/v1/schedules' });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe('SCHEDULE_AUTHENTICATION_REQUIRED');
  });

  it('creates a schedule after binding validation and returns next fire time', async () => {
    const { app } = build();
    const created = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ schemaVersion: '1', state: 'ACTIVE', nextFireAtMs: 5_000 });
    const duplicate = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('SCHEDULE_ALREADY_EXISTS');
  });

  it('provisions a schedule budget account from the definition limits on create', async () => {
    const provisioned: Array<{ scheduleId: string; limits: Readonly<Record<string, number>> }> = [];
    const { app } = build({
      scheduleAccounts: {
        async upsertScheduleAccount(input) {
          provisioned.push({ scheduleId: input.scheduleId, limits: input.limits });
          return 'stored';
        }
      }
    });
    const created = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(created.statusCode).toBe(201);
    expect(provisioned).toEqual([{ scheduleId: 'daily-brief', limits: { runs: 100 } }]);
  });

  it('rolls back facility create when budget account provisioning fails', async () => {
    const { app } = build({
      scheduleAccounts: {
        async upsertScheduleAccount() {
          throw new Error('LEDGER_UNAVAILABLE: boom');
        }
      }
    });
    const created = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(created.statusCode).toBe(502);
    expect(created.json().error.code).toBe('SCHEDULE_BUDGET_ACCOUNT_UNAVAILABLE');
    const list = await app.inject({ method: 'GET', url: '/v1/schedules' });
    expect(list.json().schedules).toEqual([]);
  });

  it('rejects creation when the bound task or params are not declared by the anchor release', async () => {
    const { app } = build();
    const badTask = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition: { ...definition, invocation: { task: 'unknown-task' } }, releaseId: 'release-1' } });
    expect(badTask.statusCode).toBe(400);
    expect(badTask.json().error.code).toBe('SCHEDULE_VALIDATION_FAILED');
    expect(badTask.json().error.message).toContain("task 'unknown-task' not declared");
    const badParams = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition: { ...definition, invocation: { task: 'daily', params: { mystery: 1 } } }, releaseId: 'release-1' } });
    expect(badParams.statusCode).toBe(400);
    expect(badParams.json().error.message).toContain("param 'mystery' not declared");
    const badDigest = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition: { ...definition, releaseBinding: { strategy: 'FIXED', releaseId: 'release-1', contentDigest: `sha256:${'d'.repeat(64)}` } }, releaseId: 'release-1' } });
    expect(badDigest.statusCode).toBe(400);
    expect(badDigest.json().error.message).toContain('FIXED binding digest');
    const unknownRelease = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-404' } });
    expect(unknownRelease.statusCode).toBe(404);
  });

  it('rejects creation when the anchor release app is soft-deleted', async () => {
    const { app } = build({ appStatus: { getApp: () => undefined } });
    const response = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('SCHEDULE_VALIDATION_FAILED');
    expect(response.json().error.message).toContain('deleted app');
  });

  it('pauses, resumes and deletes with immutable audit records', async () => {
    const { app, audit } = build();
    await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    const paused = await app.inject({ method: 'POST', url: '/v1/schedules/daily-brief/pause' });
    expect(paused.json().state).toBe('PAUSED');
    const resumed = await app.inject({ method: 'POST', url: '/v1/schedules/daily-brief/resume' });
    expect(resumed.json().state).toBe('ACTIVE');
    const deleted = await app.inject({ method: 'DELETE', url: '/v1/schedules/daily-brief' });
    expect(deleted.json().state).toBe('DELETED');
    const gone = await app.inject({ method: 'GET', url: '/v1/schedules/daily-brief' });
    expect(gone.statusCode).toBe(404);
    expect(audit.records.map(record => record.decision)).toEqual(['CREATED', 'PAUSED', 'RESUMED', 'DELETED']);
  });

  it('serves trigger history', async () => {
    const { app } = build();
    await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    // 直接触发历史端点（空历史）——事件由 dispatcher 管道写入。
    const history = await app.inject({ method: 'GET', url: '/v1/schedules/daily-brief/triggers' });
    expect(history.statusCode).toBe(200);
    expect(history.json()).toMatchObject({ schemaVersion: 'ScheduleTriggerHistory.v1', scheduleId: 'daily-brief', events: [] });
  });

  it('filters schedules by appId/task/state and exposes GET /v1/apps/:appId/schedules with latestTrigger', async () => {
    const { app, store } = build();
    const created = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ appId: 'demo-app', managedByApp: false });

    await store.appendTriggerEvent({
      schemaVersion: '1',
      tenantId: 'tenant-a',
      scheduleId: 'daily-brief',
      occurrenceId: 'occ-1',
      kind: 'SUCCEEDED',
      occurredAtMs: 1_000,
      taskId: 'pkg-1',
    });

    const filtered = await app.inject({ method: 'GET', url: '/v1/schedules?appId=demo-app&task=daily&state=ACTIVE' });
    expect(filtered.statusCode).toBe(200);
    expect(filtered.json().schedules).toHaveLength(1);

    const otherApp = await app.inject({ method: 'GET', url: '/v1/schedules?appId=other-app' });
    expect(otherApp.json().schedules).toEqual([]);

    const appScheds = await app.inject({ method: 'GET', url: '/v1/apps/demo-app/schedules' });
    expect(appScheds.statusCode).toBe(200);
    expect(appScheds.json().schedules[0]).toMatchObject({
      appId: 'demo-app',
      latestTrigger: { kind: 'SUCCEEDED', taskId: 'pkg-1' },
    });
  });

  it('updates full schedule fields atomically, syncs facility/budget, preserves paused state, and rejects bad params/secrets', async () => {
    const provisioned: Array<{ scheduleId: string; limits: Readonly<Record<string, number>> }> = [];
    const { app, facility, audit } = build({
      scheduleAccounts: {
        async upsertScheduleAccount(input) {
          provisioned.push({ scheduleId: input.scheduleId, limits: input.limits });
          return 'stored';
        },
      },
    });
    const created = await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    const initialDigest = created.json().contentDigest as string;
    await app.inject({ method: 'POST', url: '/v1/schedules/daily-brief/pause' });

    const updated = await app.inject({
      method: 'PUT',
      url: '/v1/schedules/daily-brief',
      payload: {
        displayName: 'Updated Brief',
        trigger: { kind: 'cron', expression: '30 8 * * 1-5', timezone: 'Asia/Shanghai' },
        invocation: { task: 'weekly', params: { depth: 9 } },
        overlapPolicy: 'BUFFER_ONE',
        budget: { limits: [{ dimension: 'runs', limit: 20 }], windowMs: 86_400_000 },
        preflight: {
          kind: 'http-json',
          url: '{{env:MARKET_API_URL}}/api/market/global',
          headers: { Authorization: 'Bearer {{vault:MARKET_API_KEY}}' },
          jsonPath: 'markets.CN.day_type',
          equals: 'trading',
          onError: 'run',
        },
      },
    });
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json().state).toBe('PAUSED');
    expect(updated.json().revision).toBe(3);
    expect(updated.json().contentDigest).not.toBe(initialDigest);
    expect(updated.json().definition.invocation).toEqual({ task: 'weekly', params: { depth: 9 } });
    expect(updated.json().definition.preflight.jsonPath).toBe('markets.CN.day_type');
    expect(facility.updateCalls).toEqual([{ scheduleId: 'daily-brief', expectedRevision: 2 }]);
    expect(provisioned).toHaveLength(2);
    expect(provisioned[1]).toEqual({ scheduleId: 'daily-brief', limits: { runs: 20 } });
    expect(audit.records.some((r) => r.reasonCode === 'SCHEDULE_UPDATED')).toBe(true);

    // Rejects invalid task param on update
    const badParam = await app.inject({
      method: 'PUT',
      url: '/v1/schedules/daily-brief',
      payload: { invocation: { task: 'weekly', params: { depth: 'not-a-number' } } },
    });
    expect(badParam.statusCode).toBe(400);
    expect(badParam.json().error.code).toBe('SCHEDULE_VALIDATION_FAILED');

    // Rejects raw secret in preflight header
    const rawSecret = await app.inject({
      method: 'PUT',
      url: '/v1/schedules/daily-brief',
      payload: {
        preflight: {
          kind: 'http-json',
          url: 'https://api.example.invalid/check',
          headers: { Authorization: 'Bearer raw-plaintext-token-123456' },
          jsonPath: 'ok',
          equals: true,
        },
      },
    });
    expect(rawSecret.statusCode).toBe(400);
    expect(rawSecret.json().error.code).toBe('SCHEDULE_RULE_INVALID');
  });

  it('triggers ACTIVE schedules immediately and rejects PAUSED schedules with 409 SCHEDULE_PAUSED', async () => {
    const { app, facility, audit } = build();
    await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });
    const triggered = await app.inject({ method: 'POST', url: '/v1/schedules/daily-brief/trigger' });
    expect(triggered.statusCode).toBe(202);
    expect(triggered.json()).toMatchObject({ scheduleId: 'daily-brief', status: 'triggered' });
    expect(facility.triggeredIds).toEqual(['daily-brief']);
    expect(audit.records.some((r) => r.reasonCode === 'SCHEDULE_MANUAL_TRIGGERED')).toBe(true);

    await app.inject({ method: 'POST', url: '/v1/schedules/daily-brief/pause' });
    const blocked = await app.inject({ method: 'POST', url: '/v1/schedules/daily-brief/trigger' });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe('SCHEDULE_PAUSED');
  });

  it('syncs declarative defaultSchedules with dryRun preview, apply create/update, and never touches unmanaged schedules', async () => {
    let budgetLimit = 4;
    const dynamicResolver: ScheduleApiReleaseResolver = {
      resolveRelease: async (_t, id) => id === 'release-1' ? {
        release: { releaseRef: 'release://release-1', releaseId: 'release-1', contentDigest: `sha256:${'a'.repeat(64)}`, packageId: 'demo-app' },
        manifest: {
          tasks: [
            {
              name: 'daily',
              entry: 'prompts/daily.md',
              params: [],
              output: {},
              defaultSchedule: {
                scheduleId: 'daily-brief',
                enabled: true,
                trigger: { kind: 'cron', expression: '0 8 * * 1-5', timezone: 'Asia/Shanghai' },
                overlapPolicy: 'SKIP',
                misfirePolicy: 'SKIP',
                budgetRunsPerDay: 5,
              },
            },
            {
              name: 'weekly',
              entry: 'prompts/weekly.md',
              params: [],
              output: {},
              defaultSchedule: {
                scheduleId: 'demo-weekly',
                displayName: 'Weekly Digest',
                enabled: true,
                trigger: { kind: 'cron', expression: '30 9 * * 6', timezone: 'Asia/Shanghai' },
                overlapPolicy: 'SKIP',
                misfirePolicy: 'SKIP',
                budgetRunsPerDay: budgetLimit,
              },
            },
            {
              name: 'optional-paused',
              entry: 'prompts/opt.md',
              params: [],
              output: {},
              defaultSchedule: {
                scheduleId: 'demo-optional',
                enabled: false,
                trigger: { kind: 'interval', everyMs: 3_600_000 },
                overlapPolicy: 'SKIP',
                misfirePolicy: 'SKIP',
                budgetRunsPerDay: 2,
              },
            },
          ],
          inputs: [{ name: 'window', type: 'number', required: false, default: 7 }],
        },
      } : undefined,
      resolveLatestAppRelease: async (_t, appId) => appId === 'demo-app' ? dynamicResolver.resolveRelease('tenant-a', 'release-1') : undefined,
    };

    const { app } = build({ releaseResolver: dynamicResolver });
    // Create a manual (unmanaged) schedule with scheduleId 'daily-brief'
    await app.inject({ method: 'POST', url: '/v1/schedules', payload: { definition, releaseId: 'release-1' } });

    // Default dryRun: true preview
    const preview = await app.inject({ method: 'POST', url: '/v1/apps/demo-app/schedules/sync', payload: {} });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().dryRun).toBe(true);
    expect(preview.json().create.map((c: { scheduleId: string }) => c.scheduleId)).toEqual(['demo-weekly', 'demo-optional']);
    expect(preview.json().unmanaged.map((u: { scheduleId: string }) => u.scheduleId)).toEqual(['daily-brief']);

    // Apply creates missing managed schedules (optional-paused starts PAUSED), leaves unmanaged daily-brief untouched
    const applied = await app.inject({ method: 'POST', url: '/v1/apps/demo-app/schedules/sync', payload: { dryRun: false } });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json().applied).toEqual({ created: ['demo-weekly', 'demo-optional'], updated: [] });

    const optionalSnap = await app.inject({ method: 'GET', url: '/v1/schedules/demo-optional' });
    expect(optionalSnap.json()).toMatchObject({ state: 'PAUSED', managedByApp: true, appId: 'demo-app' });

    // Idempotent second dry-run reports unchanged
    const secondPreview = await app.inject({ method: 'POST', url: '/v1/apps/demo-app/schedules/sync', payload: { dryRun: true } });
    expect(secondPreview.json().create).toEqual([]);
    expect(secondPreview.json().update).toEqual([]);
    expect(secondPreview.json().unchanged.map((u: { scheduleId: string }) => u.scheduleId)).toEqual(['demo-weekly', 'demo-optional']);

    // Blueprint drift triggers update on managed schedule only
    budgetLimit = 8;
    const driftApplied = await app.inject({ method: 'POST', url: '/v1/apps/demo-app/schedules/sync', payload: { dryRun: false } });
    expect(driftApplied.json().applied).toEqual({ created: [], updated: ['demo-weekly'] });
    expect(driftApplied.json().update[0].changedFields).toEqual(['budget']);
    expect(driftApplied.json().unmanaged.map((u: { scheduleId: string }) => u.scheduleId)).toEqual(['daily-brief']);
  });
});
