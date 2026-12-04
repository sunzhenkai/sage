import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { LocalAesGcmSecretBackend } from '@sage/secret-vault';
import type { VaultSecretRecord, VaultSecretSealed, VaultSecretStore, VaultSecretWrite } from '@sage/task-domain';
import { registerVaultSecretsRoutes } from './vault-secrets-api.js';

class InMemoryVaultSecretStore implements VaultSecretStore {
  readonly #records = new Map<string, VaultSecretRecord>();
  readonly #values = new Map<string, VaultSecretSealed>();

  async listVaultSecrets(tenantId: string): Promise<readonly VaultSecretRecord[]> {
    return [...this.#records.values()].filter((r) => r.tenantId === tenantId).sort((a, b) => a.name.localeCompare(b.name));
  }

  async getVaultSecret(tenantId: string, name: string): Promise<VaultSecretRecord | undefined> {
    return this.#records.get(`${tenantId}:${name}`);
  }

  async upsertVaultSecret(tenantId: string, name: string, write: VaultSecretWrite, nowIso: string): Promise<VaultSecretRecord> {
    const key = `${tenantId}:${name}`;
    const prev = this.#records.get(key);
    if (write.secret !== undefined) {
      this.#values.set(key, write.secret);
    }
    const val = this.#values.get(key);
    const next: VaultSecretRecord = {
      tenantId,
      name,
      ...(write.description === undefined ? {} : { description: write.description }),
      tags: write.tags ?? [],
      secretPresent: val !== undefined,
      ...(val === undefined ? {} : { keyVersion: val.keyVersion }),
      createdAt: prev?.createdAt ?? nowIso,
      updatedAt: nowIso,
      ...(write.updatedBy === undefined ? {} : { updatedBy: write.updatedBy }),
    };
    this.#records.set(key, next);
    return next;
  }

  async getVaultSecretValue(tenantId: string, name: string): Promise<VaultSecretSealed | undefined> {
    return this.#values.get(`${tenantId}:${name}`);
  }

  async deleteVaultSecret(tenantId: string, name: string): Promise<boolean> {
    this.#values.delete(`${tenantId}:${name}`);
    return this.#records.delete(`${tenantId}:${name}`);
  }
}

describe('vault-secrets-api', () => {
  const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
  const auth = { authenticateRequest: () => ({ principalId: 'tester', tenantId: 'tenant-local' }) };

  it('creates, lists without exposing plaintext, rotates, and deletes secrets', async () => {
    const store = new InMemoryVaultSecretStore();
    const app = Fastify();
    registerVaultSecretsRoutes(app, { tenantId: 'tenant-local', store, secretBackend, authenticator: auth });

    const createRes = await app.inject({
      method: 'PUT',
      url: '/v1/vault/secrets/demo_api_key',
      payload: { value: 'demo-vault-secret-value-123', description: 'Demo key', tags: ['mcp'] },
    });
    expect(createRes.statusCode).toBe(201);
    expect(createRes.json()).toMatchObject({
      name: 'demo_api_key',
      description: 'Demo key',
      tags: ['mcp'],
      secretPresent: true,
      keyVersion: 0,
    });
    expect(createRes.body).not.toContain('demo-vault-secret-value-123');

    const listRes = await app.inject({ method: 'GET', url: '/v1/vault/secrets' });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().items).toHaveLength(1);
    expect(listRes.body).not.toContain('demo-vault-secret-value-123');

    // 更新元数据但不传 value，保留原密文
    const metaRes = await app.inject({
      method: 'PUT',
      url: '/v1/vault/secrets/demo_api_key',
      payload: { description: 'Updated desc', tags: ['mcp', 'prod'] },
    });
    expect(metaRes.statusCode).toBe(200);
    expect(metaRes.json().secretPresent).toBe(true);
    const sealed = await store.getVaultSecretValue('tenant-local', 'demo_api_key');
    expect(secretBackend.open(sealed!)).toBe('demo-vault-secret-value-123');

    const delRes = await app.inject({ method: 'DELETE', url: '/v1/vault/secrets/demo_api_key' });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json()).toEqual({ deleted: true, name: 'demo_api_key' });
  });

  it('fails closed with 503 when secretBackend is unavailable and 400 on untrusted fields', async () => {
    const store = new InMemoryVaultSecretStore();
    const app = Fastify();
    registerVaultSecretsRoutes(app, { tenantId: 'tenant-local', store, authenticator: auth });

    const noBackendRes = await app.inject({
      method: 'PUT',
      url: '/v1/vault/secrets/demo_key',
      payload: { value: 'demo-value-12345' },
    });
    expect(noBackendRes.statusCode).toBe(503);

    const untrustedRes = await app.inject({
      method: 'PUT',
      url: '/v1/vault/secrets/demo_key',
      payload: { value: 'demo-value-12345', extraField: true },
    });
    expect(untrustedRes.statusCode).toBe(400);
  });
});
