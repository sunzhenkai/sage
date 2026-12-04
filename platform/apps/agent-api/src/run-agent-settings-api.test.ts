import { randomBytes } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { ProviderConnectionRecord, ProviderConnectionStore, ProviderCredentialSealed, RunAgentSettingsRecord, RunAgentSettingsStore } from '@sage/task-domain';
import { LocalAesGcmSecretBackend } from '@sage/secret-vault';
import { registerRunAgentSettingsRoutes } from './run-agent-settings-api.js';

class FakeSettingsStore implements RunAgentSettingsStore {
  readonly records = new Map<string, RunAgentSettingsRecord>();
  async getRunAgentSettings(tenantId: string): Promise<RunAgentSettingsRecord | undefined> {
    return this.records.get(tenantId);
  }
  async upsertRunAgentSettings(record: RunAgentSettingsRecord): Promise<{ readonly status: 'stored' | 'existing' }> {
    const status = this.records.has(record.tenantId) ? 'existing' : 'stored';
    this.records.set(record.tenantId, record);
    return { status };
  }
}

class FakeConnectionStore implements ProviderConnectionStore {
  readonly entries = new Map<string, ProviderConnectionRecord>();
  async listProviderConnections(tenantId: string): Promise<readonly ProviderConnectionRecord[]> {
    return [...this.entries.values()].filter((entry) => entry.tenantId === tenantId);
  }
  async getProviderConnection(tenantId: string, id: string): Promise<ProviderConnectionRecord | undefined> {
    return this.entries.get(`${tenantId}/${id}`);
  }
  async createProviderConnection(): Promise<ProviderConnectionRecord> { throw new Error('unused'); }
  async updateProviderConnection(): Promise<ProviderConnectionRecord | undefined> { throw new Error('unused'); }
  readonly credentials = new Map<string, ProviderCredentialSealed>();
  async getProviderCredential(tenantId: string, id: string): Promise<ProviderCredentialSealed | undefined> {
    return this.credentials.get(`${tenantId}/${id}`);
  }
  async deleteProviderConnection(): Promise<boolean> { throw new Error('unused'); }
}

const connectionRecord = (overrides: Partial<ProviderConnectionRecord> = {}): ProviderConnectionRecord => ({
  tenantId: 'tenant-local', id: 'conn-1', name: 'MiniMax 个人', source: 'user', adapterKind: 'anthropic',
  baseUrl: 'https://api.minimaxi.com/anthropic', modelId: 'MiniMax-M3', enabled: true, credentialPresent: true,
  createdAt: '2026-08-25T00:00:00.000Z', updatedAt: '2026-08-25T00:00:00.000Z', ...overrides
});

async function api(options: { readonly authenticated?: boolean; readonly store?: FakeSettingsStore; readonly connections?: FakeConnectionStore } = {}) {
  const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
  const store = options.store ?? new FakeSettingsStore();
  registerRunAgentSettingsRoutes(app, {
    tenantId: 'tenant-local',
    settingsStore: store,
    ...(options.connections === undefined ? {} : { providerConnections: options.connections }),
    authenticator: options.authenticated === false
      ? { authenticateRequest: () => undefined }
      : { authenticateRequest: () => ({ principalId: 'op', tenantId: 'tenant-local' }) },
    now: () => new Date('2026-08-25T00:00:00.000Z')
  });
  return { app, store };
}

describe('Run agent settings API', () => {
  it('GET returns unset defaults with registry-only provider availability', async () => {
    const { app } = await api();
    const response = await app.inject({ method: 'GET', url: '/v1/run-agent/settings' });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ schemaVersion: 'RunAgentSettings.v2', unset: true });
    expect(body.providerConnectionId).toBeUndefined();
    expect(body.providers).toEqual([]);
    expect(JSON.stringify(body)).not.toContain('sk-');
    await app.close();
  });

  it('GET availability never derives from process env (vendor keys produce no entry)', async () => {
    const original = process.env.MINIMAX_API_KEY;
    process.env.MINIMAX_API_KEY = 'secret-value-not-echoed';
    try {
      const { app } = await api();
      const response = await app.inject({ method: 'GET', url: '/v1/run-agent/settings' });
      expect(response.json().providers).toEqual([]);
      expect(JSON.stringify(response.json())).not.toContain('secret-value-not-echoed');
      await app.close();
    } finally {
      if (original === undefined) delete process.env.MINIMAX_API_KEY; else process.env.MINIMAX_API_KEY = original;
    }
  });

  it('PUT persists the provider connection and reflects it on GET', async () => {
    const connections = new FakeConnectionStore();
    connections.entries.set('tenant-local/conn-1', connectionRecord());
    const { app, store } = await api({ connections });
    const put = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: { providerConnectionId: 'conn-1' } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ unset: false, providerConnectionId: 'conn-1' });
    expect(put.json().updatedAt).toBe('2026-08-25T00:00:00.000Z');
    const stored = await store.getRunAgentSettings('tenant-local');
    expect(stored).toMatchObject({ providerConnectionId: 'conn-1', updatedBy: 'principal://op' });
    const get = await app.inject({ method: 'GET', url: '/v1/run-agent/settings' });
    expect(get.json()).toMatchObject({ unset: false, providerConnectionId: 'conn-1' });
    await app.close();
  });

  it('rejects unauthenticated requests, unknown fields and invalid values', async () => {
    const unauth = await api({ authenticated: false });
    expect((await unauth.app.inject({ method: 'GET', url: '/v1/run-agent/settings' })).statusCode).toBe(401);
    expect((await unauth.app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: { providerConnectionId: 'conn-1' } })).statusCode).toBe(401);
    await unauth.app.close();
    const connections = new FakeConnectionStore();
    connections.entries.set('tenant-local/conn-1', connectionRecord());
    const { app, store } = await api({ connections });
    const untrusted = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: { providerConnectionId: 'conn-1', defaultProvider: 'echo' } });
    expect(untrusted.statusCode).toBe(400);
    expect(untrusted.json().error.code).toBe('RUN_AGENT_SETTINGS_UNTRUSTED_FIELD');
    const missingId = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: {} });
    expect(missingId.statusCode).toBe(400);
    expect(missingId.json().error.code).toBe('RUN_AGENT_SETTINGS_INVALID_PROVIDER');
    for (const legacy of [{ defaultProvider: 'echo' }, { defaultProvider: 'minimax' }]) {
      const rejected = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: legacy });
      expect(rejected.statusCode).toBe(400);
    }
    expect(await store.getRunAgentSettings('tenant-local')).toBeUndefined();
    await app.close();
  });

  it('GET derives availability from the registry only', async () => {
    const connections = new FakeConnectionStore();
    connections.entries.set('tenant-local/conn-1', connectionRecord({ models: ['MiniMax-M3', 'MiniMax-M2.1'] }));
    connections.entries.set('tenant-local/conn-2', connectionRecord({ id: 'conn-2', name: '停用条目', enabled: false }));
    connections.entries.set('tenant-local/conn-3', connectionRecord({ id: 'conn-3', name: '缺凭据条目', credentialPresent: false }));
    const { app } = await api({ connections });
    const response = await app.inject({ method: 'GET', url: '/v1/run-agent/settings' });
    const providers = response.json().providers;
    expect(providers).toEqual([
      { id: 'conn-1', name: 'MiniMax 个人', modelId: 'MiniMax-M3', models: ['MiniMax-M3', 'MiniMax-M2.1'], available: true },
      { id: 'conn-2', name: '停用条目', modelId: 'MiniMax-M3', models: ['MiniMax-M3'], available: false, reason: 'Connection is disabled' },
      { id: 'conn-3', name: '缺凭据条目', modelId: 'MiniMax-M3', models: ['MiniMax-M3'], available: false, reason: 'Connection has no stored credential' }
    ]);
    await app.close();
  });

  it('PUT accepts only a usable (enabled, credentialed) connection id', async () => {
    const connections = new FakeConnectionStore();
    connections.entries.set('tenant-local/conn-1', connectionRecord());
    connections.entries.set('tenant-local/conn-disabled', connectionRecord({ id: 'conn-disabled', enabled: false }));
    connections.entries.set('tenant-local/conn-nokey', connectionRecord({ id: 'conn-nokey', credentialPresent: false }));
    const { app, store } = await api({ connections });
    const ok = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: { providerConnectionId: 'conn-1' } });
    expect(ok.statusCode).toBe(200);
    expect(await store.getRunAgentSettings('tenant-local')).toMatchObject({ providerConnectionId: 'conn-1' });

    for (const id of ['nope', 'conn-disabled', 'conn-nokey']) {
      const rejected = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: { providerConnectionId: id } });
      expect(rejected.statusCode).toBe(400);
      expect(rejected.json().error.code).toBe('RUN_AGENT_SETTINGS_INVALID_PROVIDER');
    }
    expect(await store.getRunAgentSettings('tenant-local')).toMatchObject({ providerConnectionId: 'conn-1' });
    await app.close();
  });

  it('persists harnixSettings, keeps providerConnectionId on acp switch, and rejects security redlines with 400', async () => {
    const connections = new FakeConnectionStore();
    connections.entries.set('tenant-local/conn-1', connectionRecord());
    const { app } = await api({ connections });

    const setNative = await app.inject({
      method: 'PUT',
      url: '/v1/run-agent/settings',
      payload: {
        harnixSettings: {
          version: 1,
          defaultKind: 'native',
          native: { providerInstanceId: 'conn-1', model: 'MiniMax-M3', maxTurns: 10 },
          pi: { providerInstanceId: 'conn-1', model: 'MiniMax-M2.1', reasoning: true },
        },
      },
    });
    expect(setNative.statusCode).toBe(200);
    expect(setNative.json().providerConnectionId).toBe('conn-1');
    expect(setNative.json().harnixSettings.defaultKind).toBe('native');
    expect(setNative.json().harnixSettings.native.maxTurns).toBe(10);

    // 切到 acp 时保留既有 providerConnectionId，不清空后台 Package Run 默认连接。
    const setAcp = await app.inject({
      method: 'PUT',
      url: '/v1/run-agent/settings',
      payload: {
        harnixSettings: {
          version: 1,
          defaultKind: 'acp',
          native: { providerInstanceId: 'conn-1', model: 'MiniMax-M3', maxTurns: 10 },
          pi: { providerInstanceId: 'conn-1', model: 'MiniMax-M2.1', reasoning: true },
          acp: {
            defaultAgentId: 'claude',
            maxConcurrentSessions: 2,
            defaults: { readonlyOnly: true, onUnavailable: 'error' },
            agents: {
              claude: {
                id: 'claude',
                name: 'Claude',
                enabled: true,
                command: 'claude',
                args: ['--acp'],
                envPassthrough: ['ANTHROPIC_API_KEY'],
                cwdPolicy: 'workspace',
                initTimeoutMs: 5000,
                promptTimeoutMs: 30000,
                idleTimeoutMs: 60000,
                permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: false, allowExecute: false },
              },
            },
          },
        },
      },
    });
    expect(setAcp.statusCode).toBe(200);
    expect(setAcp.json().providerConnectionId).toBe('conn-1');
    expect(setAcp.json().harnixSettings.defaultKind).toBe('acp');
    expect(setAcp.json().acpAgentsStatus[0].envPassthrough[0].name).toBe('ANTHROPIC_API_KEY');

    // 安全红线：明文 env / shell 元字符 / args 凭据 / readonlyOnly=true 开写权限均返回 400。
    const badPayloads = [
      { defaultKind: 'acp', acp: { agents: { x: { id: 'x', name: 'x', enabled: true, command: 'npx', args: [], env: { API_KEY: 'sk-123' } } } } },
      { defaultKind: 'acp', acp: { agents: { x: { id: 'x', name: 'x', enabled: true, command: 'npx; rm -rf /', args: [] } } } },
      { defaultKind: 'acp', acp: { agents: { x: { id: 'x', name: 'x', enabled: true, command: 'npx', args: ['--token', 'abc'] } } } },
      { defaultKind: 'acp', acp: { defaults: { readonlyOnly: true, onUnavailable: 'error' }, agents: { x: { id: 'x', name: 'x', enabled: true, command: 'npx', args: [], permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: true, allowExecute: false } } } } },
    ];
    for (const harnixSettings of badPayloads) {
      const bad = await app.inject({ method: 'PUT', url: '/v1/run-agent/settings', payload: { harnixSettings } });
      expect(bad.statusCode).toBe(400);
      expect(bad.json().error.code).toBe('RUN_AGENT_SETTINGS_INVALID_HARNIX');
    }
    await app.close();
  });

  it('exposes GET /v1/harness/descriptors and POST /v1/harness/check for native/pi/acp', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const connections = new FakeConnectionStore();
    connections.entries.set('tenant-local/conn-1', connectionRecord());
    connections.credentials.set('tenant-local/conn-1', { ...secretBackend.seal('sk-test-123'), updatedAt: '2026-08-25T00:00:00.000Z' });
    const store = new FakeSettingsStore();
    const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
    registerRunAgentSettingsRoutes(app, {
      tenantId: 'tenant-local',
      settingsStore: store,
      providerConnections: connections,
      secretBackend,
      probeProvider: async () => ({ status: 'connected', checkedAt: '2026-08-25T00:00:00.000Z', message: 'Connected' }),
      authenticator: { authenticateRequest: () => ({ principalId: 'op', tenantId: 'tenant-local' }) },
    });

    const descriptorsRes = await app.inject({ method: 'GET', url: '/v1/harness/descriptors' });
    expect(descriptorsRes.statusCode).toBe(200);
    expect(descriptorsRes.json().descriptors.map((d: { id: string }) => d.id)).toEqual(['native', 'pi', 'acp']);

    for (const kind of ['native', 'pi'] as const) {
      const checkRes = await app.inject({
        method: 'POST',
        url: '/v1/harness/check',
        payload: { kind, providerConnectionId: 'conn-1' },
      });
      expect(checkRes.statusCode).toBe(200);
      expect(checkRes.json()).toMatchObject({ kind, ok: true, status: 'ok' });
    }

    const acpEmpty = await app.inject({ method: 'POST', url: '/v1/harness/check', payload: { kind: 'acp' } });
    expect(acpEmpty.statusCode).toBe(200);
    expect(acpEmpty.json()).toMatchObject({ kind: 'acp', ok: false, status: 'disabled' });
    await app.close();
  });
});
