import { describe, expect, it } from 'vitest';
import type {
  AppRuntimeBindingRecord,
  ProviderConnectionRecord,
  RuntimeProfileRecord,
} from '@sage/task-domain';
import {
  RuntimeEnvResolveError,
  previewScheduleRuntimeEnv,
  resolveAndFreezeTaskRuntimeEnv,
} from './runtime-env-resolver.js';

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

  it('preserves appBinding.override fields when scheduleBinding.override is also present (5-layer merge)', async () => {
    const appBinding: AppRuntimeBindingRecord = {
      tenantId: 'tenant-local',
      appId: 'market-app',
      override: {
        provider: { connectionId: 'conn-1', modelId: 'gpt-4o' },
        vaultSecretNames: ['API_SECRET_A', 'API_SECRET_B'],
        skillSlugs: ['market-skill'],
        mcpServerIds: ['mcp-market'],
        capabilities: ['capability://web-tools/v1'],
        notify: { channelIds: ['ch-alerts'], onEvents: ['failed'], enableAgentTool: true, maxAgentAlerts: 3 },
        envVars: { APP_ENDPOINT: 'https://api.example.invalid', SHARED: 'from-app' },
        executionPolicy: { permissionMode: 'allow_all', maxToolCalls: 30, timeoutMs: 180_000 },
      },
      updatedAt: '2026-12-22T00:00:00Z',
    };
    const scheduleBinding = {
      tenantId: 'tenant-local',
      scheduleId: 'sched-premarket',
      override: {
        envVars: { SCHEDULE_SLOT: 'premarket', SHARED: 'from-schedule' },
        executionPolicy: { maxTurns: 8 },
      },
      updatedAt: '2026-12-22T00:00:00Z',
    };

    const stores = {
      providerConnections: {
        getProviderConnection: async () => providerConn,
        listProviderConnections: async () => [providerConn],
      },
      appBindings: { getAppRuntimeBinding: async () => appBinding },
      scheduleBindings: { getScheduleRuntimeBinding: async () => scheduleBinding },
      runtimeSkills: {
        getRuntimeSkill: async () => ({
          tenantId: 'tenant-local',
          slug: 'market-skill',
          name: 'Market',
          description: '',
          version: '1.0.0',
          skillMd: '# Market',
          assets: [],
          tags: [],
          sourceKind: 'manual' as const,
          enabled: true,
          digest: 'sha256:skill1',
          createdAt: '2026-12-22T00:00:00Z',
          updatedAt: '2026-12-22T00:00:00Z',
        }),
      },
      mcpServers: {
        getMcpServer: async () => ({
          tenantId: 'tenant-local',
          id: 'mcp-market',
          name: 'Market MCP',
          transport: 'streamable-http' as const,
          args: [],
          headersTemplate: {},
          envTemplate: {},
          toolAllowlist: [],
          toolDenylist: [],
          timeoutMs: 10_000,
          enabled: true,
          cachedTools: [],
          createdAt: '2026-12-22T00:00:00Z',
          updatedAt: '2026-12-22T00:00:00Z',
        }),
      },
      notificationChannels: {
        getNotificationChannel: async () => ({
          tenantId: 'tenant-local',
          id: 'ch-alerts',
          name: 'Alerts',
          kind: 'webhook' as const,
          config: {},
          enabled: true,
          createdAt: '2026-12-22T00:00:00Z',
          updatedAt: '2026-12-22T00:00:00Z',
        }),
      },
    };

    const snapshot = await resolveAndFreezeTaskRuntimeEnv({
      tenantId: 'tenant-local',
      appId: 'market-app',
      scheduleId: 'sched-premarket',
      runOverride: { envVars: { RUN_FLAG: '1' } },
      stores,
    });

    expect(snapshot.vaultSecretNames).toEqual(['API_SECRET_A', 'API_SECRET_B']);
    expect(snapshot.skillSlugs).toEqual(['market-skill']);
    expect(snapshot.mcpServerIds).toEqual(['mcp-market']);
    expect(snapshot.capabilities).toEqual(['capability://web-tools/v1']);
    expect(snapshot.notify).toEqual({
      channelIds: ['ch-alerts'],
      onEvents: ['failed'],
      enableAgentTool: true,
      maxAgentAlerts: 3,
    });
    expect(snapshot.envVars).toEqual({
      APP_ENDPOINT: 'https://api.example.invalid',
      SHARED: 'from-schedule',
      SCHEDULE_SLOT: 'premarket',
      RUN_FLAG: '1',
    });
    expect(snapshot.executionPolicy).toEqual({
      permissionMode: 'allow_all',
      maxToolCalls: 30,
      timeoutMs: 180_000,
      maxTurns: 8,
    });

    const preview = await previewScheduleRuntimeEnv({
      tenantId: 'tenant-local',
      appId: 'market-app',
      scheduleId: 'sched-premarket',
      stores,
    });
    expect(preview.appId).toBe('market-app');
    expect(preview.inherited.envVars).toEqual({ APP_ENDPOINT: 'https://api.example.invalid', SHARED: 'from-app' });
    expect(preview.inherited.executionPolicy.maxTurns).toBeUndefined();
    expect(preview.effective.envVars).toEqual({
      APP_ENDPOINT: 'https://api.example.invalid',
      SHARED: 'from-schedule',
      SCHEDULE_SLOT: 'premarket',
    });
    expect(preview.effective.executionPolicy.maxTurns).toBe(8);
  });
});
