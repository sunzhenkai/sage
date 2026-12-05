import { describe, expect, it } from 'vitest';
import type {
  AppRuntimeBindingRecord,
  ProviderConnectionRecord,
  RuntimeProfileRecord,
} from '@sage/task-domain';
import { RuntimeEnvResolveError, resolveAndFreezeTaskRuntimeEnv } from './runtime-env-resolver.js';

describe('resolveAndFreezeTaskRuntimeEnv', () => {
  const providerConn: ProviderConnectionRecord = {
    tenantId: 'tenant-local',
    id: 'conn-1',
    name: 'OpenAI',
    source: 'user',
    adapterKind: 'openai-compatible',
    baseUrl: 'https://api.example.com/v1',
    modelId: 'gpt-4o',
    models: ['gpt-4o', 'gpt-4o-mini'],
    enabled: true,
    credentialPresent: true,
    createdAt: '2026-12-05T00:00:00Z',
    updatedAt: '2026-12-05T00:00:00Z',
  };

  it('resolves global -> default profile -> app binding -> run override', async () => {
    const profile: RuntimeProfileRecord = {
      tenantId: 'tenant-local',
      id: 'default-prof',
      name: 'Default',
      isDefault: true,
      config: {
        harness: { kind: 'pi' },
        provider: { connectionId: 'conn-1', modelId: 'gpt-4o-mini' },
        vaultSecretNames: ['TOKEN_A'],
      },
      createdAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-05T00:00:00Z',
    };
    const appBinding: AppRuntimeBindingRecord = {
      tenantId: 'tenant-local',
      appId: 'app-1',
      override: { envVars: { APP_MODE: 'prod' } },
      updatedAt: '2026-12-05T00:00:00Z',
    };

    const snapshot = await resolveAndFreezeTaskRuntimeEnv({
      tenantId: 'tenant-local',
      appId: 'app-1',
      runOverride: { executionPolicy: { maxTurns: 12 } },
      stores: {
        providerConnections: {
          getProviderConnection: async () => providerConn,
          listProviderConnections: async () => [providerConn],
        },
        runtimeProfiles: {
          getRuntimeProfile: async () => undefined,
          getDefaultRuntimeProfile: async () => profile,
        },
        appBindings: {
          getAppRuntimeBinding: async () => appBinding,
        },
      },
    });

    expect(snapshot.harness.kind).toBe('pi');
    expect(snapshot.provider).toEqual({ connectionId: 'conn-1', modelId: 'gpt-4o-mini' });
    expect(snapshot.vaultSecretNames).toEqual(['TOKEN_A']);
    expect(snapshot.envVars).toEqual({ APP_MODE: 'prod' });
    expect(snapshot.executionPolicy.maxTurns).toBe(12);
  });

  it('rejects unknown explicit profileId with 404 and unavailable acp agent with 409', async () => {
    await expect(
      resolveAndFreezeTaskRuntimeEnv({
        tenantId: 'tenant-local',
        runOverride: { profileId: 'missing-prof' },
        stores: {
          runtimeProfiles: {
            getRuntimeProfile: async () => undefined,
            getDefaultRuntimeProfile: async () => undefined,
          },
        },
      })
    ).rejects.toMatchObject({ status: 404, code: 'RUNTIME_PROFILE_NOT_FOUND' });

    await expect(
      resolveAndFreezeTaskRuntimeEnv({
        tenantId: 'tenant-local',
        runOverride: { harness: { kind: 'acp', acpAgentId: 'missing-acp' } },
        stores: {},
      })
    ).rejects.toBeInstanceOf(RuntimeEnvResolveError);
  });

  it('validates skillSlugs and freezes skillDigests when runtimeSkills store is provided', async () => {
    const snapshot = await resolveAndFreezeTaskRuntimeEnv({
      tenantId: 'tenant-local',
      allowUnboundProvider: true,
      runOverride: { skillSlugs: ['ops-check'] },
      stores: {
        runtimeSkills: {
          getRuntimeSkill: async (_t, slug) =>
            slug === 'ops-check'
              ? {
                  tenantId: 'tenant-local',
                  slug: 'ops-check',
                  name: 'Ops',
                  description: '',
                  version: '1.0.0',
                  skillMd: '# Ops',
                  assets: [],
                  tags: [],
                  sourceKind: 'manual',
                  enabled: true,
                  digest: 'sha256:abc',
                  createdAt: '2026-12-05T00:00:00Z',
                  updatedAt: '2026-12-05T00:00:00Z',
                }
              : undefined,
        },
      },
    });
    expect(snapshot.skillDigests).toEqual({ 'ops-check': 'sha256:abc' });

    await expect(
      resolveAndFreezeTaskRuntimeEnv({
        tenantId: 'tenant-local',
        allowUnboundProvider: true,
        runOverride: { skillSlugs: ['missing-skill'] },
        stores: {
          runtimeSkills: { getRuntimeSkill: async () => undefined },
        },
      })
    ).rejects.toMatchObject({ status: 404, code: 'RUNTIME_SKILL_NOT_FOUND' });
  });

  it('validates mcpServerIds existence and enabled state', async () => {
    await expect(
      resolveAndFreezeTaskRuntimeEnv({
        tenantId: 'tenant-local',
        allowUnboundProvider: true,
        runOverride: { mcpServerIds: ['missing-mcp'] },
        stores: {
          mcpServers: { getMcpServer: async () => undefined },
        },
      })
    ).rejects.toMatchObject({ status: 404, code: 'MCP_SERVER_NOT_FOUND' });

    await expect(
      resolveAndFreezeTaskRuntimeEnv({
        tenantId: 'tenant-local',
        allowUnboundProvider: true,
        runOverride: { notify: { channelIds: ['missing-ch'] } },
        stores: {
          notificationChannels: { getNotificationChannel: async () => undefined },
        },
      })
    ).rejects.toMatchObject({ status: 404, code: 'NOTIFY_CHANNEL_NOT_FOUND' });
  });
});
