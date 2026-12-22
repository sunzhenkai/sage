import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { MockActivityEnvironment } from '@temporalio/testing';
import { describe, expect, it } from 'vitest';
import { createLivePackageAgentClient } from '@sage/local-runtime';
import { LocalAesGcmSecretBackend } from '@sage/secret-vault';
import type {
  AgentSliceResult,
  ExecuteAgentSliceInput,
  SliceClaim,
  StandaloneTaskInputRecord,
  TaskCommitStore,
  TaskRunOutputRecord,
  TaskRunOutputStore,
  VaultSecretSealed,
} from '@sage/task-domain';
import { createAgentTaskActivities, resolveConnectionLiveClient } from './activities.js';
import { StandaloneTaskInputResolver } from './runtime.js';

describe('S2 worker runtime-env execution', () => {
  it('StandaloneTaskInputResolver resolves prompt and rejects tenant mismatch', async () => {
    const resolver = new StandaloneTaskInputResolver({
      getStandaloneTaskInput: async (tenantId, taskId) =>
        tenantId === 'tenant-local' && taskId === 't-1'
          ? ({
              tenantId,
              taskId,
              title: 'Demo',
              prompt: 'Check health',
              resolvedSnapshot: {
                schemaVersion: 'RuntimeEnvSnapshot.v1',
                harness: { kind: 'acp', acpAgentId: 'codex' },
                provider: {},
                skillSlugs: [],
                mcpServerIds: [],
                vaultSecretNames: [],
                notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
                capabilities: [],
                envVars: {},
                executionPolicy: {},
              },
              createdAt: '2026-12-05T00:00:00Z',
            } satisfies StandaloneTaskInputRecord)
          : undefined,
    });

    await expect(resolver.resolve('task-input://standalone/tenant-local/t-1', 'tenant-local')).resolves.toBe('Check health');
    await expect(resolver.resolve('task-input://standalone/other/t-1', 'tenant-local')).rejects.toThrow('TASK_INPUT_REF_TENANT_MISMATCH');
    await expect(resolver.resolve('task-input://standalone/tenant-local/missing', 'tenant-local')).rejects.toThrow('TASK_STANDALONE_INPUT_NOT_FOUND');
  });

  it('resolveConnectionLiveClient allows acp without provider connectionId', async () => {
    let capturedKind: string | undefined;
    const client = await resolveConnectionLiveClient(
      undefined,
      undefined,
      (route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedKind = harnixOptions?.kind;
        expect(route).toBeUndefined();
        return createLivePackageAgentClient({
          ...(harnixOptions?.kind ? { kind: harnixOptions.kind } : {}),
          invoker: async () => ({ text: 'ok', tokens: 1, done: true }),
        });
      },
      'tenant-local',
      undefined,
      'package',
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { kind: 'acp', acpAgentId: 'codex' }
    );
    expect(client).toBeDefined();
    expect(capturedKind).toBe('acp');
  });

  it('executes standalone ACP slice, decrypts vault secrets into acpEnv, and scrubs leaked secret from output', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sealed = secretBackend.seal('demo-vault-secret-998877');
    const vaultMap = new Map<string, VaultSecretSealed>([['demo_token', { ...sealed, updatedAt: '2026-12-05T00:00:00Z' }]]);
    const writtenOutputs: TaskRunOutputRecord[] = [];
    let capturedEnv: Readonly<Record<string, string>> | undefined;
    let capturedCwd: string | undefined;

    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };
    const outputStore: TaskRunOutputStore = {
      writeRunOutput: async (record) => {
        writtenOutputs.push(record);
        return { status: 'stored' };
      },
      getRunOutput: async () => undefined,
    };

    const activities = createAgentTaskActivities({
      secretBackend,
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Run check' },
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'Standalone check',
          prompt: 'Run check',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'acp', acpAgentId: 'codex' },
            provider: {},
            skillSlugs: [],
            mcpServerIds: [],
            vaultSecretNames: ['demo_token'],
            notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: [],
            envVars: { APP_STAGE: 'local' },
            executionPolicy: { permissionMode: 'readonly' },
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      vaultSecrets: {
        getVaultSecretValue: async (_tenantId, name) => vaultMap.get(name),
      },
      liveClientFactory: (_route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedEnv = harnixOptions?.acpEnv;
        capturedCwd = harnixOptions?.cwd;
        return createLivePackageAgentClient({
          route: { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'test-key' },
          kind: 'native',
          invoker: async () => ({ text: 'leaked=demo-vault-secret-998877', tokens: 5, done: true }),
        });
      },
    });

    const input: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-1',
      tenantId: 'tenant-local',
      workflowId: 'wf-1',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-1',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };

    const env = new MockActivityEnvironment();
    const result: AgentSliceResult = await env.run(activities.executeAgentSlice, input);
    expect(result.outcome).toBe('committed');
    expect(capturedCwd).toBeDefined();
    expect(capturedEnv).toEqual({
      APP_STAGE: 'local',
      demo_token: 'demo-vault-secret-998877',
      TMPDIR: join(capturedCwd!, '.tmp'),
    });
    expect(writtenOutputs).toHaveLength(1);
    const archivedText = Buffer.from(writtenOutputs[0]!.packageBytes!).toString('latin1');
    expect(archivedText).not.toContain('demo-vault-secret-998877');
  });

  it('injects skill_read + catalog in native mode and materializes/cleans .agents/skills in acp mode', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const skillRecord = {
      tenantId: 'tenant-local',
      slug: 'ops-check',
      name: 'Ops Check',
      description: 'Inspect cluster',
      version: '1.0.0',
      skillMd: '# Ops Check\nCheck nodes.',
      assets: [{ path: 'references/checklist.md', content: 'Node check' }],
      tags: ['ops'],
      sourceKind: 'manual' as const,
      enabled: true,
      digest: 'sha256:123',
      createdAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-05T00:00:00Z',
    };
    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };
    const outputStore: TaskRunOutputStore = {
      writeRunOutput: async () => ({ status: 'stored' }),
      getRunOutput: async () => undefined,
    };

    // 1. native mode -> skill_read tool + catalog prompt
    let capturedToolNames: string[] = [];
    let capturedSuffix: string | undefined;
    const nativeActivities = createAgentTaskActivities({
      secretBackend,
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Run check' },
      providerConnections: {
        listProviderConnections: async () => [
          {
            tenantId: 'tenant-local',
            id: 'conn-1',
            name: 'OpenAI',
            source: 'user',
            adapterKind: 'openai-compatible',
            baseUrl: 'https://api.example.invalid/v1',
            modelId: 'gpt-4o',
            enabled: true,
            credentialPresent: true,
            createdAt: '2026-12-05T00:00:00Z',
            updatedAt: '2026-12-05T00:00:00Z',
          },
        ],
        getProviderConnection: async () => ({
          tenantId: 'tenant-local',
          id: 'conn-1',
          name: 'OpenAI',
          source: 'user',
          adapterKind: 'openai-compatible',
          baseUrl: 'https://api.example.invalid/v1',
          modelId: 'gpt-4o',
          enabled: true,
          credentialPresent: true,
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-05T00:00:00Z',
        }),
        getProviderCredential: async () => ({ ...secretBackend.seal('test-key'), updatedAt: '2026-12-05T00:00:00Z' }),
      } as unknown as NonNullable<Parameters<typeof createAgentTaskActivities>[0]['providerConnections']>,
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'Native skill check',
          prompt: 'Run check',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'native' },
            provider: { connectionId: 'conn-1', modelId: 'gpt-4o' },
            skillSlugs: ['ops-check'],
            mcpServerIds: [],
            vaultSecretNames: [],
            notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: [],
            envVars: {},
            executionPolicy: {},
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      runtimeSkills: { getRuntimeSkill: async () => skillRecord },
      liveClientFactory: (route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedToolNames = (harnixOptions?.extraTools ?? []).map((t) => t.name);
        capturedSuffix = harnixOptions?.systemPromptSuffix;
        return createLivePackageAgentClient({
          route: route ?? { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'k' },
          kind: 'native',
          ...(harnixOptions?.extraTools
            ? {
                tools: harnixOptions.extraTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
                executeTool: async () => ({ content: '{}', isError: false }),
              }
            : {}),
          invoker: async () => ({ text: 'ok', tokens: 3, done: true }),
        });
      },
    });
    const env = new MockActivityEnvironment();
    const nativeInput: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-native-skill',
      tenantId: 'tenant-local',
      workflowId: 'wf-ns',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-native-skill',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };
    const nativeRes: AgentSliceResult = await env.run(nativeActivities.executeAgentSlice, nativeInput);
    expect(nativeRes.outcome).toBe('committed');
    expect(capturedToolNames).toEqual(['skill_read']);
    expect(capturedSuffix).toContain('ops-check');

    // 2. acp mode -> .agents/skills/ops-check materialized during run and cleaned up after
    let acpDirDuringRun: string | undefined;
    let skillMdDuringRun: string | undefined;
    let assetDuringRun: string | undefined;
    const acpActivities = createAgentTaskActivities({
      secretBackend,
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Run check' },
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'ACP skill check',
          prompt: 'Run check',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'acp', acpAgentId: 'codex' },
            provider: {},
            skillSlugs: ['ops-check'],
            mcpServerIds: [],
            vaultSecretNames: [],
            notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: [],
            envVars: {},
            executionPolicy: {},
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      runtimeSkills: { getRuntimeSkill: async () => skillRecord },
      liveClientFactory: (_route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        acpDirDuringRun = harnixOptions?.cwd;
        if (acpDirDuringRun) {
          skillMdDuringRun = readFileSync(join(acpDirDuringRun, '.agents', 'skills', 'ops-check', 'SKILL.md'), 'utf8');
          assetDuringRun = readFileSync(join(acpDirDuringRun, '.agents', 'skills', 'ops-check', 'references', 'checklist.md'), 'utf8');
        }
        return createLivePackageAgentClient({
          route: { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'k' },
          kind: 'native',
          invoker: async () => ({ text: 'ok', tokens: 3, done: true }),
        });
      },
    });
    const acpInput: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-acp-skill',
      tenantId: 'tenant-local',
      workflowId: 'wf-as',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-acp-skill',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };
    const acpRes: AgentSliceResult = await env.run(acpActivities.executeAgentSlice, acpInput);
    expect(acpRes.outcome).toBe('committed');
    expect(skillMdDuringRun).toBe('# Ops Check\nCheck nodes.');
    expect(assetDuringRun).toBe('Node check');
    expect(acpDirDuringRun).toBeDefined();
    expect(existsSync(acpDirDuringRun!)).toBe(false);
  });

  it('bridges external MCP servers in native mode (with cleanup) and passes mcpServers in acp mode', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sealed = secretBackend.seal('mcp-bearer-secret-42');
    const mcpRecord = {
      tenantId: 'tenant-local',
      id: 'docs',
      name: 'Docs MCP',
      transport: 'streamable-http' as const,
      endpointUrl: 'https://mcp.example.invalid/mcp',
      args: [],
      headersTemplate: { Authorization: 'Bearer {{vault:mcp_tok}}' },
      envTemplate: {},
      toolAllowlist: [],
      toolDenylist: [],
      timeoutMs: 15_000,
      enabled: true,
      cachedTools: [],
      createdAt: '2026-12-05T00:00:00Z',
      updatedAt: '2026-12-05T00:00:00Z',
    };
    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };
    const outputStore: TaskRunOutputStore = {
      writeRunOutput: async () => ({ status: 'stored' }),
      getRunOutput: async () => undefined,
    };

    let closedCalled = false;
    let resolvedHeaderOnConnect: string | undefined;
    let capturedToolNames: string[] = [];

    const nativeActivities = createAgentTaskActivities({
      secretBackend,
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Search docs' },
      vaultSecrets: {
        getVaultSecretValue: async (_t, name) =>
          name === 'mcp_tok' ? { ...sealed, updatedAt: '2026-12-05T00:00:00Z' } : undefined,
      },
      mcpServers: { getMcpServer: async () => mcpRecord },
      connectMcpServer: async (config) => {
        resolvedHeaderOnConnect = config.headers?.['Authorization'];
        return {
          tools: [{ name: 'search' }],
          bindings: [
            {
              name: 'mcp__docs__search',
              capabilityRef: 'capability://runtime-mcp/v1',
              description: 'Search',
              parameters: { type: 'object', properties: {} },
              execute: async () => ({ content: 'ok', isError: false }),
            },
          ],
          close: async () => {
            closedCalled = true;
          },
        };
      },
      providerConnections: {
        listProviderConnections: async () => [
          {
            tenantId: 'tenant-local',
            id: 'conn-1',
            name: 'OpenAI',
            source: 'user',
            adapterKind: 'openai-compatible',
            baseUrl: 'https://api.example.invalid/v1',
            modelId: 'gpt-4o',
            enabled: true,
            credentialPresent: true,
            createdAt: '2026-12-05T00:00:00Z',
            updatedAt: '2026-12-05T00:00:00Z',
          },
        ],
        getProviderConnection: async () => ({
          tenantId: 'tenant-local',
          id: 'conn-1',
          name: 'OpenAI',
          source: 'user',
          adapterKind: 'openai-compatible',
          baseUrl: 'https://api.example.invalid/v1',
          modelId: 'gpt-4o',
          enabled: true,
          credentialPresent: true,
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-05T00:00:00Z',
        }),
        getProviderCredential: async () => ({ ...secretBackend.seal('test-key'), updatedAt: '2026-12-05T00:00:00Z' }),
      } as unknown as NonNullable<Parameters<typeof createAgentTaskActivities>[0]['providerConnections']>,
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'Native MCP',
          prompt: 'Search docs',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'native' },
            provider: { connectionId: 'conn-1', modelId: 'gpt-4o' },
            skillSlugs: [],
            mcpServerIds: ['docs'],
            vaultSecretNames: [],
            notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: [],
            envVars: {},
            executionPolicy: {},
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      liveClientFactory: (route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedToolNames = (harnixOptions?.extraTools ?? []).map((t) => t.name);
        return createLivePackageAgentClient({
          route: route ?? { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'k' },
          kind: 'native',
          ...(harnixOptions?.extraTools
            ? {
                tools: harnixOptions.extraTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
                executeTool: async () => ({ content: '{}', isError: false }),
              }
            : {}),
          invoker: async () => ({ text: 'done', tokens: 2, done: true }),
        });
      },
    });

    const env = new MockActivityEnvironment();
    const nativeInput: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-native-mcp',
      tenantId: 'tenant-local',
      workflowId: 'wf-nm',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-native-mcp',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };
    const nativeRes: AgentSliceResult = await env.run(nativeActivities.executeAgentSlice, nativeInput);
    expect(nativeRes.outcome).toBe('committed');
    expect(resolvedHeaderOnConnect).toBe('Bearer mcp-bearer-secret-42');
    expect(capturedToolNames).toEqual(['mcp__docs__search']);
    expect(closedCalled).toBe(true);

    // ACP passthrough + scrubber check
    let capturedAcpMcpServers: readonly unknown[] | undefined;
    const acpActivities = createAgentTaskActivities({
      secretBackend,
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Search docs' },
      vaultSecrets: {
        getVaultSecretValue: async (_t, name) =>
          name === 'mcp_tok' ? { ...sealed, updatedAt: '2026-12-05T00:00:00Z' } : undefined,
      },
      mcpServers: { getMcpServer: async () => mcpRecord },
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'ACP MCP',
          prompt: 'Search docs',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'acp', acpAgentId: 'codex' },
            provider: {},
            skillSlugs: [],
            mcpServerIds: ['docs'],
            vaultSecretNames: [],
            notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: [],
            envVars: {},
            executionPolicy: {},
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      liveClientFactory: (_route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedAcpMcpServers = harnixOptions?.mcpServers;
        return createLivePackageAgentClient({
          route: { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'k' },
          kind: 'native',
          invoker: async () => ({ text: 'ok', tokens: 2, done: true }),
        });
      },
    });
    const acpInput: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-acp-mcp',
      tenantId: 'tenant-local',
      workflowId: 'wf-am',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-acp-mcp',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };
    const acpRes: AgentSliceResult = await env.run(acpActivities.executeAgentSlice, acpInput);
    expect(acpRes.outcome).toBe('committed');
    expect(capturedAcpMcpServers).toEqual([
      {
        type: 'http',
        name: 'docs',
        url: 'https://mcp.example.invalid/mcp',
        headers: [{ name: 'Authorization', value: 'Bearer mcp-bearer-secret-42' }],
      },
    ]);
  });

  it('injects notify_send and fires best-effort terminal lifecycle notification without flipping task state on delivery error', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const deliveries: Array<{ triggerKind: string; status: string; channelId: string }> = [];
    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };
    const outputStore: TaskRunOutputStore = {
      writeRunOutput: async () => ({ status: 'stored' }),
      getRunOutput: async () => undefined,
    };

    let capturedToolNames: string[] = [];
    const sentLifecycleMessages: Array<{ title: string; message: string; context?: Record<string, unknown> }> = [];
    const activities = createAgentTaskActivities({
      secretBackend,
      instanceName: 'lnv',
      publicUrl: 'http://sage.lan',
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Notify test' },
      notifications: {
        getNotificationChannel: async () => ({
          tenantId: 'tenant-local',
          id: 'hela-ops',
          name: 'Hela Ops',
          kind: 'hela',
          config: { baseUrl: 'http://hela.lan' },
          enabled: true,
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-05T00:00:00Z',
        }),
        appendNotificationDelivery: async (tenantId, write) => {
          deliveries.push({ triggerKind: write.triggerKind, status: write.status, channelId: write.channelId });
          return { tenantId, ...write };
        },
      },
      sendNotificationImpl: async (_channel, msg) => {
        sentLifecycleMessages.push({
          title: msg.title,
          message: msg.message,
          ...(msg.context ? { context: msg.context as Record<string, unknown> } : {}),
        });
        throw new Error('upstream webhook down');
      },
      providerConnections: {
        listProviderConnections: async () => [
          {
            tenantId: 'tenant-local',
            id: 'conn-1',
            name: 'OpenAI',
            source: 'user',
            adapterKind: 'openai-compatible',
            baseUrl: 'https://api.example.invalid/v1',
            modelId: 'gpt-4o',
            enabled: true,
            credentialPresent: true,
            createdAt: '2026-12-05T00:00:00Z',
            updatedAt: '2026-12-05T00:00:00Z',
          },
        ],
        getProviderConnection: async () => ({
          tenantId: 'tenant-local',
          id: 'conn-1',
          name: 'OpenAI',
          source: 'user',
          adapterKind: 'openai-compatible',
          baseUrl: 'https://api.example.invalid/v1',
          modelId: 'gpt-4o',
          enabled: true,
          credentialPresent: true,
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-05T00:00:00Z',
        }),
        getProviderCredential: async () => ({ ...secretBackend.seal('test-key'), updatedAt: '2026-12-05T00:00:00Z' }),
      } as unknown as NonNullable<Parameters<typeof createAgentTaskActivities>[0]['providerConnections']>,
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'Notify check',
          prompt: 'Notify test',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'native' },
            provider: { connectionId: 'conn-1', modelId: 'gpt-4o' },
            skillSlugs: [],
            mcpServerIds: [],
            vaultSecretNames: [],
            notify: { channelIds: ['hela-ops'], onEvents: ['succeeded'], enableAgentTool: true, maxAgentAlerts: 2 },
            capabilities: [],
            envVars: {},
            executionPolicy: {},
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      liveClientFactory: (route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedToolNames = (harnixOptions?.extraTools ?? []).map((t) => t.name);
        return createLivePackageAgentClient({
          route: route ?? { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'k' },
          kind: 'native',
          ...(harnixOptions?.extraTools
            ? {
                tools: harnixOptions.extraTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
                executeTool: async () => ({ content: '{}', isError: false }),
              }
            : {}),
          invoker: async () => ({ text: 'ok', tokens: 2, done: true }),
        });
      },
    });

    const env = new MockActivityEnvironment();
    const input: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-notify-1',
      tenantId: 'tenant-local',
      workflowId: 'wf-n1',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-notify-1',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };
    const res: AgentSliceResult = await env.run(activities.executeAgentSlice, input);
    expect(res.outcome).toBe('committed');
    expect(res.done).toBe(true);
    expect(capturedToolNames).toEqual(['notify_send']);
    expect(deliveries).toEqual([{ triggerKind: 'lifecycle', status: 'failed', channelId: 'hela-ops' }]);
    expect(sentLifecycleMessages).toHaveLength(1);
    expect(sentLifecycleMessages[0]?.title).toBe('[Sage · lnv] 任务完成：Notify check');
    expect(sentLifecycleMessages[0]?.message).toContain('http://sage.lan/tasks/adhoc-notify-1');
    expect(sentLifecycleMessages[0]?.context).toMatchObject({
      instanceName: 'lnv',
      publicUrl: 'http://sage.lan',
      taskTitle: 'Notify check',
      triggerSource: 'standalone',
      triggerKind: 'lifecycle',
      event: 'succeeded',
      channelId: 'hela-ops',
    });
  });

  it('wires Vault-backed web_search/web_fetch when capability://web-tools/v1 is bound', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sealed = secretBackend.seal('ds-vault-key');
    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };
    const outputStore: TaskRunOutputStore = {
      writeRunOutput: async () => ({ status: 'stored' }),
      getRunOutput: async () => undefined,
    };

    let capturedToolNames: string[] = [];
    const activities = createAgentTaskActivities({
      secretBackend,
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Web search' },
      vaultSecrets: {
        getVaultSecretValue: async (_t, name) =>
          name === 'DEEPSEEK_API_KEY' ? { ...sealed, updatedAt: '2026-12-05T00:00:00Z' } : undefined,
      },
      providerConnections: {
        listProviderConnections: async () => [
          {
            tenantId: 'tenant-local',
            id: 'conn-1',
            name: 'OpenAI',
            source: 'user',
            adapterKind: 'openai-compatible',
            baseUrl: 'https://api.example.invalid/v1',
            modelId: 'gpt-4o',
            enabled: true,
            credentialPresent: true,
            createdAt: '2026-12-05T00:00:00Z',
            updatedAt: '2026-12-05T00:00:00Z',
          },
        ],
        getProviderConnection: async () => ({
          tenantId: 'tenant-local',
          id: 'conn-1',
          name: 'OpenAI',
          source: 'user',
          adapterKind: 'openai-compatible',
          baseUrl: 'https://api.example.invalid/v1',
          modelId: 'gpt-4o',
          enabled: true,
          credentialPresent: true,
          createdAt: '2026-12-05T00:00:00Z',
          updatedAt: '2026-12-05T00:00:00Z',
        }),
        getProviderCredential: async () => ({ ...secretBackend.seal('test-key'), updatedAt: '2026-12-05T00:00:00Z' }),
      } as unknown as NonNullable<Parameters<typeof createAgentTaskActivities>[0]['providerConnections']>,
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'Web tools check',
          prompt: 'Web search',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'native' },
            provider: { connectionId: 'conn-1', modelId: 'gpt-4o' },
            skillSlugs: [],
            mcpServerIds: [],
            vaultSecretNames: ['DEEPSEEK_API_KEY'],
            notify: { channelIds: [], onEvents: [], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: ['capability://web-tools/v1'],
            envVars: {},
            executionPolicy: {},
          },
          createdAt: '2026-12-05T00:00:00Z',
        }),
      },
      liveClientFactory: (route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        capturedToolNames = (harnixOptions?.extraTools ?? []).map((t) => t.name);
        return createLivePackageAgentClient({
          route: route ?? { adapterKind: 'anthropic', baseUrl: 'https://example.invalid', modelId: 'test', apiKey: 'k' },
          kind: 'native',
          ...(harnixOptions?.extraTools
            ? {
                tools: harnixOptions.extraTools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
                executeTool: async () => ({ content: '{}', isError: false }),
              }
            : {}),
          invoker: async () => ({ text: 'ok', tokens: 2, done: true }),
        });
      },
    });

    const env = new MockActivityEnvironment();
    const input: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-web-1',
      tenantId: 'tenant-local',
      workflowId: 'wf-w1',
      targetId: 'sage-dev-single',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-web-1',
      limits: { maxTurns: 4, maxToolCalls: 8, maxTokens: 4000, timeoutMs: 30_000 },
    };
    const res: AgentSliceResult = await env.run(activities.executeAgentSlice, input);
    expect(res.outcome).toBe('committed');
    expect(capturedToolNames).toEqual(['web_search', 'web_fetch']);
  });

  it('includes app, model, progress, notify_send count, and link in package timeout lifecycle notification', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sentMessages: Array<{ title: string; message: string; context?: Record<string, unknown> }> = [];
    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };
    const outputStore: TaskRunOutputStore = {
      writeRunOutput: async () => ({ status: 'stored' }),
      getRunOutput: async () => undefined,
    };

    const activities = createAgentTaskActivities({
      secretBackend,
      instanceName: 'lnv',
      publicUrl: 'http://sage.lan',
      store: commitStore,
      projectionStore: { writeProjection: async () => undefined },
      outputStore,
      inputResolver: { resolve: async () => 'Run public host guard' },
      notifications: {
        getNotificationChannel: async () => ({
          tenantId: 'tenant-local',
          id: 'hela-ops',
          name: 'Hela Ops',
          kind: 'hela',
          config: { baseUrl: 'http://hela.lan' },
          enabled: true,
          createdAt: '2026-12-18T00:00:00Z',
          updatedAt: '2026-12-18T00:00:00Z',
        }),
        appendNotificationDelivery: async (tenantId, write) => ({ tenantId, ...write }),
      },
      sendNotificationImpl: async (_channel, msg) => {
        sentMessages.push({
          title: msg.title,
          message: msg.message,
          ...(msg.context ? { context: msg.context as Record<string, unknown> } : {}),
        });
        return { ok: true, status: 'sent', httpStatus: 201, payloadPreview: msg.title };
      },
      providerConnections: {
        listProviderConnections: async () => [
          {
            tenantId: 'tenant-local',
            id: 'conn-1',
            name: 'Zhipu',
            source: 'user',
            adapterKind: 'openai-compatible',
            baseUrl: 'https://api.example.invalid/v1',
            modelId: 'glm-5.3-flash',
            enabled: true,
            credentialPresent: true,
            createdAt: '2026-12-18T00:00:00Z',
            updatedAt: '2026-12-18T00:00:00Z',
          },
        ],
        getProviderConnection: async () => ({
          tenantId: 'tenant-local',
          id: 'conn-1',
          name: 'Zhipu',
          source: 'user',
          adapterKind: 'openai-compatible',
          baseUrl: 'https://api.example.invalid/v1',
          modelId: 'glm-5.3-flash',
          enabled: true,
          credentialPresent: true,
          createdAt: '2026-12-18T00:00:00Z',
          updatedAt: '2026-12-18T00:00:00Z',
        }),
        getProviderCredential: async () => ({ ...secretBackend.seal('test-key'), updatedAt: '2026-12-18T00:00:00Z' }),
      } as unknown as NonNullable<Parameters<typeof createAgentTaskActivities>[0]['providerConnections']>,
      packageInputReader: {
        getPackageInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          releaseId: 'sha256:ea7f99',
          releaseDigest: 'sha256:ea7f99',
          assembledInput: 'Run public host guard',
          assetDigests: {},
          runContract: {
            appId: 'public-host-guard',
            releaseVersion: '2.2.2',
            triggerSource: 'manual',
          },
          resolvedRuntimeEnv: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'native' },
            provider: { connectionId: 'conn-1', modelId: 'glm-5.3-flash' },
            skillSlugs: [],
            mcpServerIds: [],
            vaultSecretNames: [],
            notify: { channelIds: ['hela-ops'], onEvents: ['timeout', 'failed'], enableAgentTool: true, maxAgentAlerts: 3 },
            capabilities: [],
            envVars: {},
            executionPolicy: { permissionMode: 'allow_all' },
          },
          createdAt: '2026-12-18T12:49:57Z',
        }),
      },
      liveClientFactory: (route, _mode, _max, _caps, onProgress, _validate, harnixOptions) => {
        const notifyTool = (harnixOptions?.extraTools ?? []).find((t) => t.name === 'notify_send');
        return {
          run: () => ({
            events: (async function* () {
              // no-op
            })(),
            result: (async () => {
              onProgress?.({
                kind: 'tool.completed',
                turn: 1,
                index: 1,
                totalInTurn: 2,
                toolCallId: 'tc-1',
                toolName: 'ssh_readonly_inspect',
                arguments: {},
                ok: true,
                durationMs: 100,
                resultContent: '{}',
              });
              await notifyTool?.execute(
                { severity: 'info', title: '公网安全巡检', message: '已完成巡检' },
                new AbortController().signal
              );
              onProgress?.({
                kind: 'tool.completed',
                turn: 1,
                index: 2,
                totalInTurn: 2,
                toolCallId: 'tc-2',
                toolName: 'notify_send',
                arguments: {},
                ok: true,
                durationMs: 30,
                resultContent: '{"ok":true}',
              });
              void route;
              return { status: 'cancelled' as const, usage: { turns: 1, toolCalls: 2, tokens: 100 } };
            })(),
            cancel: () => undefined,
          }),
        } as unknown as ReturnType<typeof createLivePackageAgentClient>;
      },
    });

    const env = new MockActivityEnvironment();
    const input: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'pkg-timeout-1',
      tenantId: 'tenant-local',
      workflowId: 'wf-t1',
      targetId: 'sage-dev-us',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://package/tenant-local/pkg-timeout-1',
      limits: { maxTurns: 20, maxToolCalls: 60, maxTokens: 200_000, timeoutMs: 300_000 },
    };

    await expect(env.run(activities.executeAgentSlice, input)).rejects.toThrow('TASK_SLICE_CANCELLED');
    expect(sentMessages).toHaveLength(2);
    // 1st: agent notify_send alert carries agent_alert context
    expect(sentMessages[0]?.title).toBe('公网安全巡检');
    expect(sentMessages[0]?.context).toMatchObject({
      instanceName: 'lnv',
      appId: 'public-host-guard',
      releaseVersion: '2.2.2',
      triggerSource: 'manual',
      triggerKind: 'agent_alert',
    });
    // 2nd: lifecycle timeout alert carries full context, tool progress, notify_send count, and URL
    expect(sentMessages[1]?.title).toBe('[Sage · lnv] 任务超时/取消：public-host-guard@2.2.2');
    expect(sentMessages[1]?.message).toContain('glm-5.3-flash');
    expect(sentMessages[1]?.message).toContain('已完成 `2` 次工具调用（已调 `notify_send` 1 次）');
    expect(sentMessages[1]?.message).toContain('http://sage.lan/tasks/pkg-timeout-1');
  });

  it('isolates TMPDIR inside acpWorkDir and fails non-retryably with ACP_AUTH_REQUIRED + lifecycle alert on unauthenticated ACP error', async () => {
    const secretBackend = new LocalAesGcmSecretBackend([randomBytes(32)]);
    const sentMessages: Array<{ readonly title: string; readonly severity: string; readonly message: string }> = [];
    const deliveries: Array<{ readonly status: string; readonly severity: string }> = [];
    let observedTmpDir: string | undefined;
    let observedCwd: string | undefined;
    const commitStore: TaskCommitStore = {
      claimSlice: async (): Promise<SliceClaim> => ({ status: 'claimed' }),
      commitSlice: async () => undefined,
      markEffectUnknown: async () => undefined,
      markSliceFailed: async () => undefined,
      cancelSlice: async () => undefined,
    };

    const activities = createAgentTaskActivities({
      store: commitStore,
      secretBackend,
      inputResolver: { resolve: async () => 'Run scheduled acp task' },
      instanceName: 'test-node',
      publicUrl: 'http://sage.example.invalid',
      notifications: {
        getNotificationChannel: async (_t, id) =>
          id === 'ops-notify'
            ? {
                tenantId: 'tenant-local',
                id: 'ops-notify',
                name: 'Ops Notify',
                kind: 'hela',
                config: { baseUrl: 'http://notify.example.invalid', apiKey: 'test-token' },
                enabled: true,
                createdAt: '2026-12-22T00:00:00Z',
                updatedAt: '2026-12-22T00:00:00Z',
              }
            : undefined,
        appendNotificationDelivery: async (tenantId, rec) => {
          deliveries.push({ status: rec.status, severity: rec.severity });
          return { tenantId, ...rec };
        },
      },
      sendNotificationImpl: async (_ch, msg) => {
        sentMessages.push({ title: msg.title, severity: msg.severity, message: msg.message });
        return { ok: true, status: 'sent', httpStatus: 200, payloadPreview: msg.title };
      },
      standaloneInputReader: {
        getStandaloneTaskInput: async (tenantId, taskId) => ({
          tenantId,
          taskId,
          title: 'Scheduled ACP task',
          prompt: 'Run scheduled acp task',
          resolvedSnapshot: {
            schemaVersion: 'RuntimeEnvSnapshot.v1',
            harness: { kind: 'acp', acpAgentId: 'kimi' },
            provider: {},
            skillSlugs: [],
            mcpServerIds: [],
            vaultSecretNames: [],
            notify: { channelIds: ['ops-notify'], onEvents: ['failed', 'timeout'], enableAgentTool: false, maxAgentAlerts: 5 },
            capabilities: [],
            envVars: {},
            executionPolicy: { permissionMode: 'allow_all', timeoutMs: 600_000 },
          },
          createdAt: '2026-12-22T00:00:00Z',
        }),
      },
      liveClientFactory: (_route, _mode, _max, _caps, _onProgress, _validate, harnixOptions) => {
        observedCwd = harnixOptions?.cwd;
        observedTmpDir = harnixOptions?.acpEnv?.TMPDIR;
        expect(observedTmpDir).toBeDefined();
        expect(observedCwd).toBeDefined();
        expect(observedTmpDir!.startsWith(`${observedCwd!}/`)).toBe(true);
        expect(existsSync(observedTmpDir!)).toBe(true);
        return {
          run: () => ({
            events: (async function* () {
              // no-op
            })(),
            result: Promise.resolve({
              status: 'failed' as const,
              usage: { turns: 1, toolCalls: 0, tokens: 0 },
              error: {
                code: 'HARNESS_FAILURE',
                message: 'ACP_AUTH_REQUIRED: JSON-RPC -32000 Authentication required',
                retryable: true,
              },
            }),
            cancel: () => undefined,
          }),
        } as unknown as ReturnType<typeof createLivePackageAgentClient>;
      },
    });

    const env = new MockActivityEnvironment();
    const input: ExecuteAgentSliceInput = {
      schemaVersion: '1',
      taskType: 'sage.agent-task.v1',
      taskId: 'adhoc-kimi-unauth-1',
      tenantId: 'tenant-local',
      workflowId: 'wf-kimi-unauth-1',
      targetId: 'sage-local-acp-kimi',
      attempt: 1,
      sliceNumber: 1,
      inputRef: 'task-input://standalone/tenant-local/adhoc-kimi-unauth-1',
      limits: { maxTurns: 32, maxToolCalls: 64, maxTokens: 1_000_000, timeoutMs: 600_000 },
    };

    let caught: unknown;
    try {
      await env.run(activities.executeAgentSlice, input);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeDefined();
    expect((caught as { type?: string; nonRetryable?: boolean }).type).toBe('ACP_AUTH_REQUIRED');
    expect((caught as { nonRetryable?: boolean }).nonRetryable).toBe(true);
    // TMPDIR and acpWorkDir must be cleaned up on failure
    expect(observedCwd).toBeDefined();
    expect(existsSync(observedCwd!)).toBe(false);
    // Lifecycle critical alert fired immediately
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({ severity: 'critical' });
    expect(sentMessages[0]?.message).toContain('ACP_AUTH_REQUIRED');
    expect(deliveries).toEqual([{ status: 'sent', severity: 'critical' }]);
  });
});
