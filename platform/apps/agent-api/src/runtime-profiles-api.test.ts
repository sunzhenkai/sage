import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type {
  RuntimeProfileRecord,
  RuntimeProfileStore,
  RuntimeProfileWrite,
  VaultSecretRecord,
  VaultSecretSealed,
  VaultSecretStore,
} from '@sage/task-domain';
import { registerRuntimeProfilesRoutes } from './runtime-profiles-api.js';

class InMemoryRuntimeProfileStore implements RuntimeProfileStore {
  readonly #records = new Map<string, RuntimeProfileRecord>();

  async listRuntimeProfiles(tenantId: string): Promise<readonly RuntimeProfileRecord[]> {
    return [...this.#records.values()].filter((r) => r.tenantId === tenantId);
  }
  async getRuntimeProfile(tenantId: string, id: string): Promise<RuntimeProfileRecord | undefined> {
    return this.#records.get(`${tenantId}:${id}`);
  }
  async getDefaultRuntimeProfile(tenantId: string): Promise<RuntimeProfileRecord | undefined> {
    return [...this.#records.values()].find((r) => r.tenantId === tenantId && r.isDefault);
  }
  async createRuntimeProfile(tenantId: string, id: string, write: RuntimeProfileWrite, nowIso: string): Promise<RuntimeProfileRecord> {
    if (write.isDefault) {
      for (const [k, v] of this.#records.entries()) {
        if (v.tenantId === tenantId && v.isDefault) this.#records.set(k, { ...v, isDefault: false });
      }
    }
    const rec: RuntimeProfileRecord = {
      tenantId,
      id,
      name: write.name,
      ...(write.description === undefined ? {} : { description: write.description }),
      config: write.config,
      isDefault: write.isDefault ?? false,
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(write.updatedBy === undefined ? {} : { updatedBy: write.updatedBy }),
    };
    this.#records.set(`${tenantId}:${id}`, rec);
    return rec;
  }
  async updateRuntimeProfile(tenantId: string, id: string, write: RuntimeProfileWrite, nowIso: string): Promise<RuntimeProfileRecord | undefined> {
    const prev = this.#records.get(`${tenantId}:${id}`);
    if (!prev) return undefined;
    const rec: RuntimeProfileRecord = {
      ...prev,
      name: write.name,
      ...(write.description === undefined ? {} : { description: write.description }),
      config: write.config,
      isDefault: write.isDefault ?? prev.isDefault,
      updatedAt: nowIso,
    };
    this.#records.set(`${tenantId}:${id}`, rec);
    return rec;
  }
  async deleteRuntimeProfile(tenantId: string, id: string): Promise<boolean> {
    return this.#records.delete(`${tenantId}:${id}`);
  }
}

class StubVaultStore implements VaultSecretStore {
  constructor(private readonly present: readonly string[]) {}
  async listVaultSecrets(tenantId: string): Promise<readonly VaultSecretRecord[]> {
    return this.present.map((name) => ({
      tenantId, name, tags: [], secretPresent: true, createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z',
    }));
  }
  async getVaultSecret(): Promise<VaultSecretRecord | undefined> { return undefined; }
  async upsertVaultSecret(): Promise<VaultSecretRecord> { throw new Error('unused'); }
  async getVaultSecretValue(): Promise<VaultSecretSealed | undefined> { return undefined; }
  async deleteVaultSecret(): Promise<boolean> { return false; }
}

describe('runtime-profiles-api', () => {
  const auth = { authenticateRequest: () => ({ principalId: 'tester', tenantId: 'tenant-local' }) };

  it('creates, updates, previews resolved snapshot with missing vault check, and deletes profiles', async () => {
    const store = new InMemoryRuntimeProfileStore();
    const vaultSecrets = new StubVaultStore(['existing_secret']);
    const app = Fastify();
    registerRuntimeProfilesRoutes(app, { tenantId: 'tenant-local', store, vaultSecrets, authenticator: auth });

    const createRes = await app.inject({
      method: 'POST',
      url: '/v1/runtime-profiles',
      payload: {
        id: 'ops-default',
        name: 'Ops Default',
        isDefault: true,
        config: {
          harness: { kind: 'acp', acpAgentId: 'codex' },
          vaultSecretNames: ['existing_secret', 'missing_secret'],
          envVars: { LOG_LEVEL: 'info' },
        },
      },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json().isDefault).toBe(true);

    const previewRes = await app.inject({
      method: 'POST',
      url: '/v1/runtime-profiles/ops-default/resolve-preview',
      payload: { override: { envVars: { TRACE: '1' } } },
    });
    expect(previewRes.statusCode).toBe(200);
    expect(previewRes.json()).toMatchObject({
      snapshot: {
        profileId: 'ops-default',
        harness: { kind: 'acp', acpAgentId: 'codex' },
        envVars: { LOG_LEVEL: 'info', TRACE: '1' },
      },
      availability: {
        providerAvailable: true,
        missingVaultSecrets: ['missing_secret'],
      },
    });

    const delRes = await app.inject({ method: 'DELETE', url: '/v1/runtime-profiles/ops-default' });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ deleted: true, id: 'ops-default' });
  });

  it('rejects sensitive envVars in profile config', async () => {
    const store = new InMemoryRuntimeProfileStore();
    const app = Fastify();
    registerRuntimeProfilesRoutes(app, { tenantId: 'tenant-local', store, authenticator: auth });

    const res = await app.inject({
      method: 'POST',
      url: '/v1/runtime-profiles',
      payload: {
        id: 'bad-prof',
        name: 'Bad',
        config: { envVars: { MY_API_KEY: 'placeholder' } },
      },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts executionPolicy.maxTokens up to 10M and rejects values above the cap', async () => {
    const store = new InMemoryRuntimeProfileStore();
    const app = Fastify();
    registerRuntimeProfilesRoutes(app, { tenantId: 'tenant-local', store, authenticator: auth });

    const okRes = await app.inject({
      method: 'POST',
      url: '/v1/runtime-profiles',
      payload: {
        id: 'high-budget',
        name: 'High Budget',
        config: { executionPolicy: { maxTokens: 10_000_000, timeoutMs: 300_000 } },
      },
    });
    expect(okRes.statusCode).toBe(201);
    expect(okRes.json().config.executionPolicy).toEqual({ maxTokens: 10_000_000, timeoutMs: 300_000 });

    const tooHighRes = await app.inject({
      method: 'POST',
      url: '/v1/runtime-profiles',
      payload: {
        id: 'over-budget',
        name: 'Over Budget',
        config: { executionPolicy: { maxTokens: 10_000_001 } },
      },
    });
    expect(tooHighRes.statusCode).toBe(400);
  });
});
