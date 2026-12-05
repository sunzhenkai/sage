import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { LocalAesGcmSecretBackend } from '@sage/secret-vault';
import type {
  McpServerRecord,
  McpServerStore,
  McpServerToolSummary,
  McpServerWrite,
  VaultSecretRecord,
  VaultSecretSealed,
  VaultSecretStore,
} from '@sage/task-domain';
import { registerMcpServersRoutes } from './mcp-servers-api.js';

function makeMemoryMcpStore(): McpServerStore {
  const map = new Map<string, McpServerRecord>();
  return {
    listMcpServers: async (tenantId) => [...map.values()].filter((s) => s.tenantId === tenantId),
    getMcpServer: async (tenantId, id) => map.get(`${tenantId}/${id}`),
    upsertMcpServer: async (tenantId, id, write: McpServerWrite, nowIso: string) => {
      const prev = map.get(`${tenantId}/${id}`);
      const rec: McpServerRecord = {
        tenantId,
        id,
        name: write.name,
        transport: write.transport,
        ...(write.endpointUrl ? { endpointUrl: write.endpointUrl } : {}),
        ...(write.command ? { command: write.command } : {}),
        args: write.args ?? [],
        headersTemplate: write.headersTemplate ?? {},
        envTemplate: write.envTemplate ?? {},
        toolAllowlist: write.toolAllowlist ?? [],
        toolDenylist: write.toolDenylist ?? [],
        timeoutMs: write.timeoutMs ?? 15_000,
        enabled: write.enabled ?? true,
        cachedTools: prev?.cachedTools ?? [],
        ...(prev?.lastProbedAt ? { lastProbedAt: prev.lastProbedAt } : {}),
        createdAt: prev?.createdAt ?? nowIso,
        updatedAt: nowIso,
        ...(write.updatedBy ? { updatedBy: write.updatedBy } : {}),
      };
      map.set(`${tenantId}/${id}`, rec);
      return rec;
    },
    updateMcpServerProbe: async (tenantId, id, cachedTools: readonly McpServerToolSummary[], probedAtIso: string) => {
      const prev = map.get(`${tenantId}/${id}`);
      if (!prev) return undefined;
      const next: McpServerRecord = { ...prev, cachedTools, lastProbedAt: probedAtIso, updatedAt: probedAtIso };
      map.set(`${tenantId}/${id}`, next);
      return next;
    },
    deleteMcpServer: async (tenantId, id) => map.delete(`${tenantId}/${id}`),
  };
}

describe('mcp-servers-api', () => {
  it('supports CRUD, resolves {{vault:...}} templates on probe, and caches discovered tools without leaking plaintext', async () => {
    const backend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sealed = backend.seal('mcp-secret-token-7788');
    const vaultMap = new Map<string, VaultSecretSealed>([
      ['mcp_auth', { ...sealed, updatedAt: '2026-12-05T00:00:00Z' }],
    ]);
    const vaultStore: VaultSecretStore = {
      listVaultSecrets: async (): Promise<readonly VaultSecretRecord[]> => [],
      getVaultSecret: async () => undefined,
      upsertVaultSecret: async () => { throw new Error('unused'); },
      getVaultSecretValue: async (_t, name) => vaultMap.get(name),
      deleteVaultSecret: async () => false,
    };

    let capturedAuthHeader: string | undefined;
    const app = Fastify();
    registerMcpServersRoutes(app, {
      tenantId: 'tenant-local',
      store: makeMemoryMcpStore(),
      vaultSecrets: vaultStore,
      secretBackend: backend,
      authenticator: { authenticateRequest: () => ({ principalId: 'u-1', tenantId: 'tenant-local' }) },
      now: () => new Date('2026-12-05T00:00:00Z'),
      probeServer: async (config) => {
        capturedAuthHeader = config.headers?.['Authorization'];
        return {
          ok: true,
          latencyMs: 12,
          tools: [{ name: 'search_docs', description: 'Search docs' }],
        };
      },
    });

    const created = await app.inject({
      method: 'POST',
      url: '/v1/mcp-servers',
      payload: {
        id: 'docs-mcp',
        name: 'Docs MCP',
        transport: 'streamable-http',
        endpointUrl: 'https://mcp.example.invalid/mcp',
        headersTemplate: { Authorization: 'Bearer {{vault:mcp_auth}}' },
      },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().server.headersTemplate.Authorization).toBe('Bearer {{vault:mcp_auth}}');

    const probed = await app.inject({
      method: 'POST',
      url: '/v1/mcp-servers/docs-mcp/probe',
    });
    expect(probed.statusCode).toBe(200);
    expect(capturedAuthHeader).toBe('Bearer mcp-secret-token-7788');
    expect(probed.body).not.toContain('mcp-secret-token-7788');
    expect(probed.json().tools).toEqual([{ name: 'search_docs', description: 'Search docs' }]);
    expect(probed.json().server.cachedTools).toHaveLength(1);
    expect(probed.json().server.lastProbedAt).toBe('2026-12-05T00:00:00.000Z');

    const updated = await app.inject({
      method: 'PUT',
      url: '/v1/mcp-servers/docs-mcp',
      payload: { enabled: false },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().server.enabled).toBe(false);

    const del = await app.inject({ method: 'DELETE', url: '/v1/mcp-servers/docs-mcp' });
    expect(del.statusCode).toBe(200);
  });
});
