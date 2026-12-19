import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { LocalAesGcmSecretBackend } from '@sage/secret-vault';
import type {
  NotificationChannelRecord,
  NotificationChannelWrite,
  NotificationDeliveryFilter,
  NotificationDeliveryRecord,
  NotificationDeliveryWrite,
  NotificationStore,
  VaultSecretRecord,
  VaultSecretSealed,
  VaultSecretStore,
} from '@sage/task-domain';
import { registerNotifyChannelsRoutes } from './notify-channels-api.js';

function makeMemoryNotifyStore(): NotificationStore {
  const channels = new Map<string, NotificationChannelRecord>();
  const deliveries: NotificationDeliveryRecord[] = [];
  return {
    listNotificationChannels: async (tenantId) => [...channels.values()].filter((c) => c.tenantId === tenantId),
    getNotificationChannel: async (tenantId, id) => channels.get(`${tenantId}/${id}`),
    upsertNotificationChannel: async (tenantId, id, write: NotificationChannelWrite, nowIso: string) => {
      const prev = channels.get(`${tenantId}/${id}`);
      const rec: NotificationChannelRecord = {
        tenantId,
        id,
        name: write.name,
        kind: write.kind,
        config: write.config,
        enabled: write.enabled ?? true,
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        ...(write.updatedBy ? { updatedBy: write.updatedBy } : {}),
      };
      channels.set(`${tenantId}/${id}`, rec);
      return rec;
    },
    deleteNotificationChannel: async (tenantId, id) => channels.delete(`${tenantId}/${id}`),
    appendNotificationDelivery: async (tenantId, write: NotificationDeliveryWrite) => {
      const rec: NotificationDeliveryRecord = { tenantId, ...write };
      deliveries.unshift(rec);
      return rec;
    },
    listNotificationDeliveries: async (tenantId, filter?: NotificationDeliveryFilter) =>
      deliveries
        .filter((d) => d.tenantId === tenantId)
        .filter((d) => !filter?.taskId || d.taskId === filter.taskId)
        .filter((d) => !filter?.channelId || d.channelId === filter.channelId)
        .slice(0, filter?.limit ?? 50),
  };
}

describe('notify-channels-api', () => {
  it('rejects plaintext secrets, resolves {{vault:...}} on /test, and records delivery history', async () => {
    const backend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sealed = backend.seal('hela-secret-token-6677');
    const vaultMap = new Map<string, VaultSecretSealed>([
      ['hela_token', { ...sealed, updatedAt: '2026-12-05T00:00:00Z' }],
    ]);
    const vaultStore: VaultSecretStore = {
      listVaultSecrets: async (): Promise<readonly VaultSecretRecord[]> => [],
      getVaultSecret: async () => undefined,
      upsertVaultSecret: async () => { throw new Error('unused'); },
      getVaultSecretValue: async (_t, name) => vaultMap.get(name),
      deleteVaultSecret: async () => false,
    };

    let capturedApiKey: unknown;
    let capturedMsg: { title?: string; message?: string; context?: Record<string, unknown> } | undefined;
    const app = Fastify();
    registerNotifyChannelsRoutes(app, {
      tenantId: 'tenant-local',
      store: makeMemoryNotifyStore(),
      vaultSecrets: vaultStore,
      secretBackend: backend,
      instanceName: 'lnv',
      publicUrl: 'http://sage.lan',
      authenticator: { authenticateRequest: () => ({ principalId: 'u-1', tenantId: 'tenant-local' }) },
      now: () => new Date('2026-12-05T00:00:00Z'),
      sendImpl: async (channel, msg) => {
        capturedApiKey = channel.config['apiKey'];
        capturedMsg = { title: msg.title, message: msg.message, ...(msg.context ? { context: msg.context as Record<string, unknown> } : {}) };
        return { ok: true, status: 'sent', httpStatus: 200, payloadPreview: 'ok' };
      },
    });

    const bad = await app.inject({
      method: 'POST',
      url: '/v1/notify-channels',
      payload: {
        id: 'bad-hela',
        name: 'Bad',
        kind: 'hela',
        config: { baseUrl: 'http://hela.lan', apiKey: 'plaintext-key' },
      },
    });
    expect(bad.statusCode).toBe(400);

    const created = await app.inject({
      method: 'POST',
      url: '/v1/notify-channels',
      payload: {
        id: 'hela-ops',
        name: 'Hela Ops',
        kind: 'hela',
        config: { baseUrl: 'http://hela.lan', apiKey: '{{vault:hela_token}}' },
      },
    });
    expect(created.statusCode).toBe(201);

    const tested = await app.inject({
      method: 'POST',
      url: '/v1/notify-channels/hela-ops/test',
      payload: { title: 'Hello' },
    });
    expect(tested.statusCode).toBe(200);
    expect(capturedApiKey).toBe('hela-secret-token-6677');
    expect(capturedMsg?.title).toBe('Hello');
    expect(capturedMsg?.message).toContain('Sage (lnv)');
    expect(capturedMsg?.message).toContain('http://sage.lan');
    expect(capturedMsg?.context).toMatchObject({ instanceName: 'lnv', channelId: 'hela-ops', triggerKind: 'test' });
    expect(tested.body).not.toContain('hela-secret-token-6677');
    expect(tested.json().delivery.status).toBe('sent');

    const defaultTested = await app.inject({
      method: 'POST',
      url: '/v1/notify-channels/hela-ops/test',
      payload: {},
    });
    expect(defaultTested.statusCode).toBe(200);
    expect(capturedMsg?.title).toBe('[Sage · lnv] 渠道测试：Hela Ops');

    const deliveries = await app.inject({ method: 'GET', url: '/v1/notify-deliveries' });
    expect(deliveries.statusCode).toBe(200);
    expect(deliveries.json().items).toHaveLength(2);
  });
});
