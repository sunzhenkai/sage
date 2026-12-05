import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type {
  AppRuntimeBindingRecord,
  AppRuntimeBindingStore,
  AppRuntimeBindingWrite,
  ScheduleRuntimeBindingRecord,
  ScheduleRuntimeBindingStore,
  ScheduleRuntimeBindingWrite,
} from '@sage/task-domain';
import { registerRuntimeBindingsRoutes } from './runtime-bindings-api.js';

class InMemoryBindingsStore implements AppRuntimeBindingStore, ScheduleRuntimeBindingStore {
  readonly #apps = new Map<string, AppRuntimeBindingRecord>();
  readonly #schedules = new Map<string, ScheduleRuntimeBindingRecord>();

  async getAppRuntimeBinding(tenantId: string, appId: string): Promise<AppRuntimeBindingRecord | undefined> {
    return this.#apps.get(`${tenantId}:${appId}`);
  }
  async upsertAppRuntimeBinding(tenantId: string, appId: string, write: AppRuntimeBindingWrite, nowIso: string): Promise<AppRuntimeBindingRecord> {
    const rec: AppRuntimeBindingRecord = {
      tenantId,
      appId,
      ...(write.profileId === undefined ? {} : { profileId: write.profileId }),
      override: write.override,
      updatedAt: nowIso,
      ...(write.updatedBy === undefined ? {} : { updatedBy: write.updatedBy }),
    };
    this.#apps.set(`${tenantId}:${appId}`, rec);
    return rec;
  }
  async deleteAppRuntimeBinding(tenantId: string, appId: string): Promise<boolean> {
    return this.#apps.delete(`${tenantId}:${appId}`);
  }
  async getScheduleRuntimeBinding(tenantId: string, scheduleId: string): Promise<ScheduleRuntimeBindingRecord | undefined> {
    return this.#schedules.get(`${tenantId}:${scheduleId}`);
  }
  async upsertScheduleRuntimeBinding(tenantId: string, scheduleId: string, write: ScheduleRuntimeBindingWrite, nowIso: string): Promise<ScheduleRuntimeBindingRecord> {
    const rec: ScheduleRuntimeBindingRecord = {
      tenantId,
      scheduleId,
      ...(write.profileId === undefined ? {} : { profileId: write.profileId }),
      override: write.override,
      updatedAt: nowIso,
      ...(write.updatedBy === undefined ? {} : { updatedBy: write.updatedBy }),
    };
    this.#schedules.set(`${tenantId}:${scheduleId}`, rec);
    return rec;
  }
  async deleteScheduleRuntimeBinding(tenantId: string, scheduleId: string): Promise<boolean> {
    return this.#schedules.delete(`${tenantId}:${scheduleId}`);
  }
}

describe('runtime-bindings-api', () => {
  const auth = { authenticateRequest: () => ({ principalId: 'tester', tenantId: 'tenant-local' }) };

  it('gets, upserts, and deletes app and schedule runtime bindings', async () => {
    const store = new InMemoryBindingsStore();
    const app = Fastify();
    registerRuntimeBindingsRoutes(app, {
      tenantId: 'tenant-local',
      appBindings: store,
      scheduleBindings: store,
      authenticator: auth,
    });

    const putApp = await app.inject({
      method: 'PUT',
      url: '/v1/apps/demo-app/runtime-env',
      payload: { override: { harness: { kind: 'native' }, envVars: { MODE: 'fast' } } },
    });
    expect(putApp.statusCode).toBe(200);
    expect(putApp.json().override.envVars).toEqual({ MODE: 'fast' });

    const getApp = await app.inject({ method: 'GET', url: '/v1/apps/demo-app/runtime-env' });
    expect(getApp.statusCode).toBe(200);
    expect(getApp.json().appId).toBe('demo-app');

    const putSched = await app.inject({
      method: 'PUT',
      url: '/v1/schedules/sched-1/runtime-env',
      payload: { override: { executionPolicy: { maxTurns: 6 } } },
    });
    expect(putSched.statusCode).toBe(200);
    expect(putSched.json().override.executionPolicy.maxTurns).toBe(6);

    const delSched = await app.inject({ method: 'DELETE', url: '/v1/schedules/sched-1/runtime-env' });
    expect(delSched.statusCode).toBe(200);
    expect(delSched.json().deleted).toBe(true);
  });
});
