import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { InMemoryAgentTaskSpecStore } from '@sage/local-fakes';
import type { ControlledEgressConnectorPort, EgressTransportResponse } from '@sage/tool-runtime';
import type { TaskPackageInputRecord, ProviderConnectionRecord, RunAgentSettingsRecord } from '@sage/task-domain';
import { registerPackageRunsRoutes, type PackageReleaseResolver, type RegisterPackageRunsRoutesOptions } from './runs-api.js';
import { registerTaskRoutes, type TaskControllerPort } from './task-api.js';
import type { TaskQueryResult } from '@sage/task-domain';

const operator: AuthenticatedPrincipal = { authenticationId: 'auth-op', principalId: 'op', tenantId: 'tenant-local', roles: ['task-operator'] };

class FakeConnector implements ControlledEgressConnectorPort {
  readonly requests: string[] = [];
  constructor(private readonly respond: (url: string) => EgressTransportResponse | Error) {}
  async request(input: { readonly url: string }): Promise<EgressTransportResponse> {
    this.requests.push(input.url);
    const outcome = this.respond(input.url);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  }
  async health(): Promise<{ readonly healthy: boolean; readonly checkedAt: string }> { return { healthy: true, checkedAt: new Date().toISOString() }; }
}

const textResponse = (status: number, body: string): EgressTransportResponse => ({
  status, headers: { 'content-type': 'application/json' }, body: new Uint8Array(Buffer.from(body))
});

const release = {
  schemaVersion: '1' as const,
  releaseRef: 'release://sha256:' + 'a'.repeat(64),
  releaseId: 'sha256:' + 'a'.repeat(64),
  packageRef: 'package://package-platform/demo-assistant',
  packageId: 'demo-assistant',
  packageVersion: '1.0.0',
  packageDigest: 'sha256:' + 'b'.repeat(64),
  contentDigest: 'sha256:' + 'c'.repeat(64),
  lockDigest: 'sha256:' + 'd'.repeat(64),
  ownerRef: 'owner://package-platform',
  compatibility: { kernelContractMajor: 1, engineIds: ['engine-local'], engineCompatibilityDigests: ['sha256:' + 'e'.repeat(64)] },
  provenance: {
    compilerRef: 'compiler://local', compilerDigest: 'sha256:' + 'f'.repeat(64), compilerBuild: 'local-dev',
    sourceDigest: 'sha256:' + 'b'.repeat(64), lockDigest: 'sha256:' + 'd'.repeat(64), sbomDigest: 'sha256:' + '1'.repeat(64),
    provenanceDigest: 'sha256:' + '2'.repeat(64), policyDigest: 'sha256:' + '3'.repeat(64), signatureDigest: 'sha256:' + '4'.repeat(64)
  },
  signatureRefs: ['signature://release/1'],
  attestationRefs: ['sbom://release/1', 'provenance://release/1', 'signature://release/1'],
  dependencyDigests: ['sha256:' + '5'.repeat(64)]
};

const assets = [
  { relativePath: 'prompts/system.md', kind: 'prompt', content: '你是演示助手。' },
  { relativePath: 'references/product.md', kind: 'reference', content: '# 产品说明' },
  { relativePath: 'output.schema.json', kind: 'output-schema', content: '{\n  "type": "object",\n  "required": ["overview"],\n  "properties": { "overview": { "type": "string" } }\n}\n' }
];

const v2Manifest = {
  id: 'demo-assistant', version: '1.0.0', entry: 'prompts/system.md',
  modelRoute: { provider: 'anthropic', model: 'claude-sonnet-4-5' }, skillRefs: [], capabilityRefs: [],
  inputs: [
    { name: 'window', type: 'enum', enum: [1, 7, 30], default: 7, required: false },
    { name: 'language', type: 'string', required: false }
  ],
  dataSources: [{ name: 'trending', ref: 'capability://web-snapshot-reader/v1', url: 'https://api.github.com/search/repositories', maxBytes: 4096, onFailure: 'fail' }],
  tasks: [
    { name: 'digest', entry: 'prompts/system.md', params: [{ name: 'window', from: { kind: 'input', input: 'window' } }], output: { schema: 'output.schema.json', files: ['report.md'] } },
    { name: 'summary', entry: 'prompts/system.md', params: [], output: {} }
  ]
};

interface Harness {
  app: import('fastify').FastifyInstance;
  controller: TaskControllerPort;
  inject(payload: unknown, headers?: Record<string, string>): Promise<{ statusCode: number; json(): Record<string, unknown> }>;
  // fastify inject 需要 InjectPayload；测试侧统一收窄为对象 payload。

  storedInputs: readonly TaskPackageInputRecord[];
}

interface HarnessSeeds {
  readonly connections?: ReadonlyArray<ProviderConnectionRecord>;
  /** null = 显式 unset（不落默认种子）。 */
  readonly settingsConnectionId?: string | null;
}

async function harness(manifest: Record<string, unknown>, connector?: ControlledEgressConnectorPort, seeds: HarnessSeeds = {}): Promise<Harness> {
  const resolver: PackageReleaseResolver = {
    async resolveRelease(_tenantId, releaseId) {
      if (releaseId !== 'a'.repeat(64)) return undefined;
      return { release: release as never, lockPayload: { manifest: manifest as never, assets } };
    }
  };
  const storedInputs: TaskPackageInputRecord[] = [];
  const taskStore = {
    async writePackageInput(record: TaskPackageInputRecord): Promise<{ status: 'stored' }> { storedInputs.push(record); return { status: 'stored' as const }; },
    async getPackageInput(): Promise<TaskPackageInputRecord | undefined> { return storedInputs[0]; }
  };
  const connections = new Map<string, ProviderConnectionRecord>();
  const seedEntries = seeds.connections ?? [{
    tenantId: 'tenant-local', id: 'conn-ok', name: 'ok', source: 'user', adapterKind: 'anthropic',
    baseUrl: 'https://api.example', modelId: 'm1', enabled: true, credentialPresent: true,
    createdAt: '2026-08-25T00:00:00.000Z', updatedAt: '2026-08-25T00:00:00.000Z'
  }];
  for (const record of seedEntries) connections.set(`tenant-local/${record.id}`, record);
  const settingsConnectionId = seeds.settingsConnectionId === null ? undefined : (seeds.settingsConnectionId ?? 'conn-ok');
  const settingsStore = {
    async getRunAgentSettings(): Promise<RunAgentSettingsRecord | undefined> {
      return settingsConnectionId === undefined ? undefined : { tenantId: 'tenant-local', providerConnectionId: settingsConnectionId, updatedAt: '2026-08-25T00:00:00.000Z', updatedBy: 'principal://op' };
    }
  };
  const controller: TaskControllerPort = {
    async create(): Promise<TaskQueryResult> { return { workflow: { status: 'running' } } as unknown as TaskQueryResult; },
    async query(): Promise<TaskQueryResult> { throw new Error('unused'); },
    async signal(): Promise<TaskQueryResult> { throw new Error('unused'); },
    async cancel(): Promise<TaskQueryResult> { throw new Error('unused'); },
    async retry(): Promise<TaskQueryResult> { throw new Error('unused'); }
  };
  const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
  registerPackageRunsRoutes(app, {
    tenantId: 'tenant-local', controller, releaseResolver: resolver,
    taskStore, specStore: new InMemoryAgentTaskSpecStore(),
    settingsStore, providerConnections: { async listProviderConnections(t: string) { return [...connections.values()].filter((entry) => entry.tenantId === t); }, async getProviderConnection(t: string, id: string) { return connections.get(`${t}/${id}`); } },
    authenticator: { authenticateRequest: () => operator },
    deploymentMode: 'local',
    ...(connector === undefined ? {} : { snapshotConnector: connector }),
    now: () => new Date('2026-08-17T00:00:00.000Z')
  } satisfies RegisterPackageRunsRoutesOptions);
  const url = `/v1/releases/${'a'.repeat(64)}/runs`;
  return {
    app, controller, storedInputs,
    inject: (payload: unknown, headers?: Record<string, string>) => app.inject({ method: 'POST', url, payload: payload as Record<string, unknown>, ...(headers === undefined ? {} : { headers }) })
  };
}

const v1Manifest = {
  id: 'demo-assistant', version: '1.0.0', entry: 'prompts/system.md',
  modelRoute: { provider: 'anthropic', model: 'claude-sonnet-4-5' }, skillRefs: [], capabilityRefs: []
};

const errorOf = (response: { json(): unknown }): { code: string; message: string; retryable: boolean } =>
  (response.json() as { error: { code: string; message: string; retryable: boolean } }).error;

describe('package runs v2 admission', () => {
  it('dispatches a second request while the first create is blocked', async () => {
    const { app, controller } = await harness(v1Manifest);
    const start = await app.inject({ method: 'POST', url: `/v1/releases/${'a'.repeat(64)}/instances`, payload: {} });
    const url = `/v1/instances/${start.json().instanceId}/requests`;
    const create = controller.create;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    controller.create = async (...args) => {
      controller.create = create;
      entered();
      await gate;
      return create(...args);
    };
    const send = () => app.inject({ method: 'POST', url, payload: {} }).then((r) => r.statusCode);
    const first = send();
    await started;
    try {
      expect(await send()).toBe(202);
    } finally {
      release();
    }
    expect(await first).toBe(202);
    await app.close();
  });

  it('accepts concurrent requests on one resident release and returns independent results', async () => {
    const { app, controller, storedInputs } = await harness({ ...v2Manifest, dataSources: [] });
    const done = new Set<string>();
    let notify!: () => void;
    const queried = new Promise<void>((resolve) => { notify = resolve; });
    controller.query = async (taskId) => {
      notify();
      return { workflow: done.has(taskId)
        ? { status: 'succeeded', artifactRef: `artifact://${taskId}` }
        : { status: 'running' } } as TaskQueryResult;
    };
    registerTaskRoutes(app, controller, {
      tenantId: operator.tenantId, authenticator: { authenticateRequest: () => operator },
      authorizer: { authorize: (_, operation, id) => operation === 'read' && id !== 'private' },
      runOutputs: { async getRunOutput(_, id) {
        return { artifactRef: `artifact://${id}`, mediaType: 'text/plain', output: id };
      } }
    });
    const start = await app.inject({ method: 'POST', url: `/v1/releases/${'a'.repeat(64)}/instances`, payload: { params: { window: 30 } } });
    expect(start.statusCode).toBe(201);
    const base = `/v1/instances/${start.json().instanceId}`;
    const send = (params = {}) => app.inject({ method: 'POST', url: base + '/requests', payload: { task: 'digest', params } });
    const first = await send();
    expect(first.statusCode).toBe(202);
    const a = first.json().taskId;
    const result = (id: string, ms = 0) => app.inject({ method: 'GET', url: `/v1/tasks/${id}/result?waitMs=${ms}` });
    expect((await result('private')).statusCode).toBe(403);
    const waiting = result(a, 3000).then((response) => response.json());
    await queried;
    const second = await send({ window: 1 });
    expect(second.statusCode).toBe(202);
    const b = second.json().taskId;
    expect(a).not.toBe(b);
    expect(storedInputs[0]?.assembledInput).toContain('window: 30');
    expect(storedInputs[1]?.assembledInput).toContain('window: 1');
    expect((await result(b, 5)).statusCode).toBe(202);
    expect((await result(b, 30001)).statusCode).toBe(400);
    done.add(b);
    expect((await result(b)).json()).toMatchObject({ status: 'succeeded', result: { content: b } });
    expect((await result(a)).statusCode).toBe(202);
    expect((await app.inject({ method: 'DELETE', url: base })).statusCode).toBe(204);
    expect((await send()).statusCode).toBe(404);
    done.add(a);
    expect(await waiting).toMatchObject({ status: 'succeeded', result: { content: a } });
    await app.close();
  });

  it('admits a declared task with default params and injected snapshot', async () => {
    const connector = new FakeConnector(() => textResponse(200, '{"items":["repo-a"]}'));
    const h = await harness(v2Manifest, connector);
    const response = await h.inject({ task: 'digest' });
    expect(response.statusCode).toBe(202);
    expect(connector.requests).toContain('https://api.github.com/search/repositories');
    const stored = h.storedInputs[0]!;
    expect(stored.assembledInput).toContain('[snapshot: trending]');
    expect(stored.assembledInput).toContain('{"items":["repo-a"]}');
    expect(stored.assembledInput).toContain('--- params ---');
    expect(stored.assembledInput).toContain('window: 7');
    expect(stored.assembledInput).not.toContain('--- user input ---');
    // 输出契约随包输入固化：schema 资产原文 + 声明文件名，供 worker 物化点校验。
    expect(stored.runContract).toMatchObject({ task: 'digest', files: ['report.md'] });
    expect(stored.runContract?.schema).toContain('"type": "object"');
  });

  it('rejects params violations with PACKAGE_PARAMS_INVALID', async () => {
    const h = await harness(v2Manifest, new FakeConnector(() => textResponse(200, '{}')));
    const cases: ReadonlyArray<{ readonly payload: unknown; readonly detail: string }> = [
      { payload: { task: 'digest', params: { ghost: 1 } }, detail: "Unknown param 'ghost'" },
      { payload: { task: 'digest', params: { window: 90 } }, detail: 'must be one of' },
      { payload: { task: 'digest', params: { window: '7' } }, detail: 'must be one of' },
      { payload: { task: 'ghost' }, detail: "Unknown task 'ghost'" },
      { payload: {}, detail: 'Multiple tasks declared' }
    ];
    for (const testCase of cases) {
      const response = await h.inject(testCase.payload);
      expect(response.statusCode).toBe(400);
      const body = response.json() as { error: { code: string; message: string } };
      expect(body.error.code).toBe('PACKAGE_PARAMS_INVALID');
      expect(body.error.message).toContain(testCase.detail);
    }
    expect(h.storedInputs).toHaveLength(0);
  });

  it('returns 410 INPUT_REMOVED for legacy free-form input', async () => {
    const h = await harness(v2Manifest);
    const response = await h.inject({ input: 'hello' });
    expect(response.statusCode).toBe(410);
    expect(errorOf(response).code).toBe('INPUT_REMOVED');
  });

  it('fails closed when a fail-mode snapshot source errors (502, retryable)', async () => {
    const h = await harness(v2Manifest, new FakeConnector(() => textResponse(503, 'unavailable')));
    const response = await h.inject({ task: 'digest' });
    expect(response.statusCode).toBe(502);
    expect(errorOf(response).code).toBe('PACKAGE_SNAPSHOT_SOURCE_UNAVAILABLE');
    expect(errorOf(response).retryable).toBe(true);
    expect(h.storedInputs).toHaveLength(0);
  });

  it('degrades markMissing sources to annotation sections', async () => {
    const manifest = { ...v2Manifest, dataSources: [{ ...v2Manifest.dataSources[0]!, onFailure: 'markMissing' }] };
    const h = await harness(manifest, new FakeConnector(() => textResponse(503, 'unavailable')));
    const response = await h.inject({ task: 'digest' });
    expect(response.statusCode).toBe(202);
    expect(h.storedInputs[0]!.assembledInput).toContain('[snapshot trending unavailable: HTTP_503]');
  });

  it('fails closed for declared dataSources without a connector', async () => {
    const h = await harness(v2Manifest);
    const response = await h.inject({ task: 'digest' });
    expect(response.statusCode).toBe(502);
    expect(errorOf(response).code).toBe('PACKAGE_SNAPSHOT_SOURCE_UNAVAILABLE');
  });

  it('rejects oversize snapshot bodies per declared maxBytes', async () => {
    const h = await harness(v2Manifest, new FakeConnector(() => textResponse(200, 'x'.repeat(5000))));
    const response = await h.inject({ task: 'digest' });
    expect(response.statusCode).toBe(502);
    expect(errorOf(response).message).toContain('trending');
  });

  it('keeps v1 manifests equivalent: implicit task, no params/snapshots sections', async () => {
    const h = await harness(v1Manifest);
    const response = await h.inject({});
    expect(response.statusCode).toBe(202);
    const stored = h.storedInputs[0]!;
    expect(stored.assembledInput).not.toContain('--- snapshots ---');
    expect(stored.assembledInput).not.toContain('--- params ---');
    expect(stored.assembledInput).not.toContain('--- user input ---');
    // v1：无任务/输出声明，但 modelRoute 仍固化（执行边界双来源解析的输入）。
    expect(stored.runContract).toMatchObject({ modelRoute: { provider: 'anthropic', model: 'claude-sonnet-4-5' } });
    expect(stored.runContract?.schema).toBeUndefined();
    expect(stored.runContract?.files).toBeUndefined();
    const rejected = await h.inject({ task: 'digest' });
    expect(rejected.statusCode).toBe(400);
  });

  it('admits via manifest route when settings are unset (dual-source resolution)', async () => {
    const manifestRouteEntry: ProviderConnectionRecord = { tenantId: 'tenant-local', id: 'conn-sonnet', name: 'sonnet', source: 'user', adapterKind: 'anthropic', baseUrl: 'https://api.example', modelId: 'claude-sonnet-4-5', enabled: true, credentialPresent: true, createdAt: '2026-08-25T00:00:00.000Z', updatedAt: '2026-08-25T00:00:00.000Z' };
    const connector = new FakeConnector(() => textResponse(200, '{}'));
    const noSettings = await harness(v2Manifest, connector, { connections: [manifestRouteEntry], settingsConnectionId: null });
    const response = await noSettings.inject({ task: 'digest' });
    expect(response.statusCode).toBe(202);
  });

  it('rejects with dual-source guidance when neither manifest route nor settings default resolves', async () => {
    const neither = await harness(v1Manifest, undefined, { connections: [], settingsConnectionId: null });
    const response = await neither.inject({});
    expect(response.statusCode).toBe(409);
    expect(errorOf(response).code).toBe('PROVIDER_DEPENDENCY_MISSING');
    expect(errorOf(response).message).toContain('manifest model route');
    expect(errorOf(response).message).toContain('unset');
  });

  it('replays the original admission when the same Idempotency-Key repeats a v2 submission', async () => {
    const connector = new FakeConnector(() => textResponse(200, '{"fixed":true}'));
    const h = await harness(v2Manifest, connector);
    const headers = { 'idempotency-key': 'client-retry-key' };
    const first = await h.inject({ task: 'digest', taskId: 'pkg-v2fixed' }, headers);
    const second = await h.inject({ task: 'digest', taskId: 'pkg-v2fixed' }, headers);
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(200);
    expect((second.json() as { status: string }).status).toBe('existing');
    expect((second.json() as { taskId: string }).taskId).toBe(first.json().taskId);
    expect(h.storedInputs).toHaveLength(1);
  });

  it('starts independent v2 runs for headerless repeats with identical snapshot content', async () => {
    const connector = new FakeConnector(() => textResponse(200, '{"fixed":true}'));
    const h = await harness(v2Manifest, connector);
    const first = await h.inject({ task: 'digest' });
    const second = await h.inject({ task: 'digest' });
    expect(first.statusCode).toBe(202);
    expect(second.statusCode).toBe(202);
    expect((second.json() as { status: string }).status).toBe('admitted');
    expect((second.json() as { taskId: string }).taskId).not.toBe((first.json() as { taskId: string }).taskId);
    expect(h.storedInputs).toHaveLength(2);
  });

  it('persists declared capabilityRefs into runContract and passes multi-turn slice limits', async () => {
    const manifestWithProbe = {
      id: 'probe-app',
      version: '1.0.0',
      entry: 'prompts/system.md',
      modelRoute: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      skillRefs: [],
      capabilityRefs: ['capability://net-probe-readonly/v1'],
      budgets: { maxTurns: 10, maxToolCalls: 25, maxTokens: 50_000, maxDurationMs: 120_000 },
      tasks: [{ name: 'audit', entry: 'prompts/system.md', params: [], output: { schema: 'output.schema.json', files: ['report.json'] } }]
    };
    const resolver: PackageReleaseResolver = {
      async resolveRelease(_tenantId, releaseId) {
        if (releaseId !== 'a'.repeat(64)) return undefined;
        return { release: release as never, lockPayload: { manifest: manifestWithProbe as never, assets } };
      }
    };
    const storedInputs: TaskPackageInputRecord[] = [];
    const createdSlices: unknown[] = [];
    const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
    registerPackageRunsRoutes(app, {
      tenantId: 'tenant-local',
      controller: {
        async create(input) {
          createdSlices.push(input.slice);
          return { workflow: { status: 'running' } } as unknown as TaskQueryResult;
        },
        async query() { throw new Error('unused'); },
        async signal() { throw new Error('unused'); },
        async cancel() { throw new Error('unused'); },
        async retry() { throw new Error('unused'); }
      },
      releaseResolver: resolver,
      taskStore: {
        async writePackageInput(record) { storedInputs.push(record); return { status: 'stored' as const }; },
        async getPackageInput() { return storedInputs[0]; }
      },
      specStore: new InMemoryAgentTaskSpecStore(),
      settingsStore: {
        async getRunAgentSettings() {
          return { tenantId: 'tenant-local', providerConnectionId: 'conn-ok', updatedAt: '2026-08-25T00:00:00.000Z', updatedBy: 'principal://op' };
        }
      },
      providerConnections: {
        async listProviderConnections() {
          return [{
            tenantId: 'tenant-local', id: 'conn-ok', name: 'ok', source: 'user', adapterKind: 'anthropic',
            baseUrl: 'https://api.example', modelId: 'm1', enabled: true, credentialPresent: true,
            createdAt: '2026-08-25T00:00:00.000Z', updatedAt: '2026-08-25T00:00:00.000Z'
          }];
        },
        async getProviderConnection() { return undefined; }
      },
      authenticator: { authenticateRequest: () => operator },
      deploymentMode: 'local'
    });

    const response = await app.inject({
      method: 'POST',
      url: `/v1/releases/${'a'.repeat(64)}/runs`,
      payload: { task: 'audit', params: {} }
    });
    expect(response.statusCode).toBe(202);
    expect(storedInputs[0]?.runContract?.capabilityRefs).toEqual(['capability://net-probe-readonly/v1']);
    expect(storedInputs[0]?.runContract).toMatchObject({
      appId: 'demo-assistant',
      releaseVersion: '1.0.0',
      triggerSource: 'manual',
    });
    expect(createdSlices[0]).toEqual({ maxTurns: 10, maxToolCalls: 25, maxTokens: 50_000, timeoutMs: 120_000 });
  });

  it('materializes per-task entry prompt, scoped references, merged inputs, budgets, and modelRoute (v2.1)', async () => {
    const richAssets = [
      { relativePath: 'prompts/system.md', kind: 'prompt', content: 'TOP_LEVEL_PROMPT' },
      { relativePath: 'prompts/premarket.md', kind: 'prompt', content: 'PREMARKET_TASK_PROMPT' },
      { relativePath: 'references/common.md', kind: 'reference', content: 'COMMON_REF' },
      { relativePath: 'references/premarket.md', kind: 'reference', content: 'PREMARKET_REF' },
      { relativePath: 'references/other-task.md', kind: 'reference', content: 'OTHER_TASK_REF' },
    ];
    const richManifest = {
      id: 'multi-task-app',
      version: '2.1.0',
      entry: 'prompts/system.md',
      modelRoute: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
      skillRefs: [],
      capabilityRefs: [],
      budgets: { maxTokens: 50_000, maxTurns: 6, maxToolCalls: 10, maxDurationMs: 60_000 },
      inputs: [{ name: 'market', type: 'enum', enum: ['CN', 'US'], default: 'CN', required: false }],
      tasks: [
        {
          name: 'premarket',
          description: 'Premarket analysis',
          entry: 'prompts/premarket.md',
          references: ['references/common.md', 'references/premarket.md'],
          inputs: [{ name: 'lookback', type: 'number', default: 5, required: false }],
          params: [
            { name: 'market', from: { kind: 'input', input: 'market' } },
            { name: 'lookback', from: { kind: 'input', input: 'lookback' } },
          ],
          budgets: { maxTurns: 14, maxDurationMs: 240_000 },
          modelRoute: { provider: 'openai', model: 'gpt-4o-mini' },
          capabilityRefs: ['capability://net-probe-readonly/v1'],
          output: {},
        },
      ],
    };
    const storedInputs: TaskPackageInputRecord[] = [];
    const createdSlices: unknown[] = [];
    const app = Fastify({ logger: false, ajv: { customOptions: { removeAdditional: false } } });
    registerPackageRunsRoutes(app, {
      tenantId: 'tenant-local',
      controller: {
        async create(input) {
          createdSlices.push(input.slice);
          return { workflow: { status: 'running' } } as unknown as TaskQueryResult;
        },
        async query() { throw new Error('unused'); },
        async signal() { throw new Error('unused'); },
        async cancel() { throw new Error('unused'); },
        async retry() { throw new Error('unused'); }
      },
      releaseResolver: {
        async resolveRelease(_t, releaseId) {
          if (releaseId !== 'a'.repeat(64)) return undefined;
          return { release: release as never, lockPayload: { manifest: richManifest as never, assets: richAssets } };
        }
      },
      taskStore: {
        async writePackageInput(record) { storedInputs.push(record); return { status: 'stored' as const }; },
        async getPackageInput() { return storedInputs[0]; }
      },
      specStore: new InMemoryAgentTaskSpecStore(),
      settingsStore: {
        async getRunAgentSettings() {
          return { tenantId: 'tenant-local', providerConnectionId: 'conn-ok', updatedAt: '2026-08-25T00:00:00.000Z', updatedBy: 'principal://op' };
        }
      },
      providerConnections: {
        async listProviderConnections() {
          return [{
            tenantId: 'tenant-local', id: 'conn-ok', name: 'ok', source: 'user', adapterKind: 'openai-compatible',
            baseUrl: 'https://api.example', modelId: 'gpt-4o-mini', enabled: true, credentialPresent: true,
            createdAt: '2026-08-25T00:00:00.000Z', updatedAt: '2026-08-25T00:00:00.000Z'
          }];
        },
        async getProviderConnection() { return undefined; }
      },
      authenticator: { authenticateRequest: () => operator },
      deploymentMode: 'local'
    });

    const response = await app.inject({
      method: 'POST',
      url: `/v1/releases/${'a'.repeat(64)}/runs`,
      payload: { task: 'premarket', params: { lookback: 10 } }
    });
    expect(response.statusCode).toBe(202);
    const stored = storedInputs[0]!;
    expect(stored.assembledInput).toContain('PREMARKET_TASK_PROMPT');
    expect(stored.assembledInput).not.toContain('TOP_LEVEL_PROMPT');
    expect(stored.assembledInput).toContain('COMMON_REF');
    expect(stored.assembledInput).toContain('PREMARKET_REF');
    expect(stored.assembledInput).not.toContain('OTHER_TASK_REF');
    expect(stored.assembledInput).toContain('lookback: 10');
    expect(stored.assembledInput).toContain('market: CN');
    expect(stored.runContract?.modelRoute).toEqual({ provider: 'openai', model: 'gpt-4o-mini' });
    expect(stored.runContract?.capabilityRefs).toEqual(['capability://net-probe-readonly/v1']);
    expect(createdSlices[0]).toEqual({ maxTurns: 14, maxToolCalls: 10, maxTokens: 50_000, timeoutMs: 240_000 });
  });
});
