import { randomBytes } from 'node:crypto';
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
    expect(capturedEnv).toEqual({ APP_STAGE: 'local', demo_token: 'demo-vault-secret-998877' });
    expect(capturedCwd).toBeDefined();
    expect(writtenOutputs).toHaveLength(1);
    const archivedText = Buffer.from(writtenOutputs[0]!.packageBytes!).toString('latin1');
    expect(archivedText).not.toContain('demo-vault-secret-998877');
  });
});
