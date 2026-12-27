import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { Connection } from '@temporalio/client';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { ChatStore } from '@sage/chat-domain';
import { InMemoryCredentialProvider } from '@sage/local-fakes';
import type { AgentReleaseStore, InMemoryAgentReleaseStore } from '@sage/agent-release-registry';
import { PostgresBackedAgentReleaseStore } from './postgres-release-store.js';
import { HarnixAcpPool, createLocalKernelComposition } from '@sage/local-runtime';
import { LegacyAgentRunSpecV1Adapter, parseAgentExecutionFeatureConfig, runShadowEngine, selectAgentExecutionMode, type AgentExecutionMode, type AgentLifecycleOwner, type LegacyAdapterResult } from '@sage/agent-client';
import { PostgresTaskStore } from '@sage/task-store-postgres';
import { createLocalSecretBackendFromEnv } from '@sage/secret-vault';
import { CatalogServiceError, CatalogSyncManager, ProviderCatalogService, ProviderCatalogStore } from '@sage/provider-catalog';
import { TemporalScheduleAdapter } from '@sage/temporal-schedules';
import { registerSchedulesRoutes } from './schedules-api.js';
import { registerEffectResolutionsRoute } from './effect-resolutions-api.js';
import { EffectResolutionService } from './effect-resolution.js';
import { ServiceTokenAuthenticator } from './service-token.js';
import {
  PostgresAgentStateAdapter, PostgresAgentTaskSpecStore, PostgresToolEffectLedger, PostgresTaskRunLogQuery,
  PostgresScheduleStore, PostgresConsumptionLedger
} from '@sage/agent-state-postgres';
import { TASK_NAMESPACE, TASK_QUEUE } from '@sage/task-domain';
import { createDevRegistryBundle, publishDevRegistry } from '@sage/temporal-registry';
import { TemporalClientFactory, TrustedMultiTargetTaskController, TrustedTemporalRouter } from '@sage/temporal-routing';
import type { TrustedPrincipal } from '@sage/platform-ports';
import { ChatPromotionAuthorizer, createChatApi, registerTaskRoutes } from './index.js';
import { startChatKernelExecution, type ChatCanonicalCompatibilityOptions } from './chat-compatibility.js';
import { registerProviderCatalogRoutes } from './catalog-api.js';
import { registerAppsRoutes } from './apps-api.js';
import { registerAppRunsRoutes } from './app-runs-api.js';
import { registerPackageRunsRoutes, type ResolvedReleaseLockPayload } from './runs-api.js';
import { resolveDispatchRelease } from './schedule-dispatch-release.js';
import { registerScheduleDispatchRunRoute } from './schedule-dispatch-runs.js';
import { buildSnapshotEgressConnector, SNAPSHOT_EGRESS_ALLOWLIST_ENV } from './package-snapshots.js';
import { registerRunAgentSettingsRoutes } from './run-agent-settings-api.js';
import { registerMcpRoutes } from './mcp/index.js';
import { bootstrapDeploymentEnvProviderConnection, registerProviderConnectionRoutes } from './provider-connections-api.js';
import { registerSshTargetsRoutes } from './ssh-targets-api.js';
import { registerVaultSecretsRoutes } from './vault-secrets-api.js';
import { registerRuntimeProfilesRoutes } from './runtime-profiles-api.js';
import { registerRuntimeBindingsRoutes } from './runtime-bindings-api.js';
import { registerSkillsRoutes } from './skills-api.js';
import { registerMcpServersRoutes } from './mcp-servers-api.js';
import { registerNotifyChannelsRoutes } from './notify-channels-api.js';
import { registerNetProbeRulesRoutes } from './net-probe-rules-api.js';
import { createRunOutputArtifactResolver } from './run-output-resolver.js';
import { ApiStatsCollector } from './api-stats/collector.js';
import { registerApiStatsRoutes } from './api-stats/routes.js';
import { PostgresApiStatsStore } from './api-stats/store.js';
import { acpTargetIdFor, parseAcpTaskQueues } from './acp-routing.js';

export interface ApiRuntimeConfig {
  readonly deploymentMode: 'local';
  readonly executionMode: AgentExecutionMode;
  readonly lifecycleOwner: AgentLifecycleOwner;
  readonly executionModeAudit: ReturnType<typeof selectAgentExecutionMode>['audit'];
  readonly tenantId: string;
  readonly postgresUrl: string;
  readonly temporalAddress: string;
  readonly host: string;
  readonly port: number;
  readonly principal: AuthenticatedPrincipal;
  /** 可选：ACP Agent 专属队列映射（源自 SAGE_ACP_TASK_QUEUES）。 */
  readonly acpTaskQueues?: Readonly<Record<string, string>>;
  /** 可注入的受信 env 视图（测试用）；缺省读 process.env。 */
  readonly secretEnv?: Record<string, string | undefined>;
}

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback;
  if (!value) throw new Error(`MISSING_RUNTIME_CONFIG:${name}`);
  return value;
};

export function readApiRuntimeConfig(): ApiRuntimeConfig {
  const deploymentMode = process.env.SAGE_DEPLOYMENT_MODE;
  if (deploymentMode !== 'local') throw new Error('LOCAL_RUNTIME_REQUIRES_SAGE_DEPLOYMENT_MODE_LOCAL');
  const tenantId = env('SAGE_TENANT_ID', 'tenant-local');
  const featureConfig = parseAgentExecutionFeatureConfig();
  const modeDecision = selectAgentExecutionMode({ config: featureConfig, tenantId, workload: 'interactive-chat' });
  const executionMode = modeDecision.mode;
  const authenticationId = env('SAGE_LOCAL_AUTHENTICATION_ID', 'local-dev-auth');
  return {
    deploymentMode: 'local', executionMode, lifecycleOwner: modeDecision.lifecycleOwner, executionModeAudit: modeDecision.audit, tenantId,
    postgresUrl: env('SAGE_POSTGRES_URL', 'postgres://sage:sage-local-only@127.0.0.1:15432/sage'),
    temporalAddress: env('SAGE_TEMPORAL_ADDRESS', '127.0.0.1:17233'),
    host: env('SAGE_HTTP_HOST', '0.0.0.0'),
    port: Number(env('SAGE_HTTP_PORT', '9610')),
    acpTaskQueues: parseAcpTaskQueues(process.env.SAGE_ACP_TASK_QUEUES),
    principal: {
      authenticationId, principalId: 'local-dev-principal', tenantId,
      roles: ['chat-task-promoter', 'task-operator', 'provider-catalog-admin']
    }
  };
}

function localController(config: ApiRuntimeConfig, tasks: PostgresTaskStore): TemporalClientFactory {
  void config;
  void tasks;
  return new TemporalClientFactory({
    tenantId: config.tenantId,
    credentials: localCredentials(config)
  });
}

function localCredentials(config: ApiRuntimeConfig): InMemoryCredentialProvider {
  const credentials = new InMemoryCredentialProvider();
  credentials.set('secret://temporal/sage-dev-us', new Uint8Array(), {
    scope: 'sage-dev-cluster/sage-dev', tenantId: config.tenantId, environment: 'development', purpose: 'temporal-workflow-client'
  });
  return credentials;
}

function localBundle(config: ApiRuntimeConfig) {
  const source = createDevRegistryBundle(`registry-local-${Date.now()}`);
  const sourceTarget = source.targets.find((target) => target.targetId === 'sage-dev-us');
  if (!sourceTarget) throw new Error('LOCAL_TEMPORAL_TARGET_NOT_FOUND');
  const defaultTarget = {
    ...sourceTarget,
    endpoint: config.temporalAddress,
    namespace: TASK_NAMESPACE,
    taskQueue: TASK_QUEUE,
    allowedTenantIds: [config.tenantId],
    isolationKey: 'sage-dev-local-namespace-queue',
    priority: 100,
    fallbackRank: 0,
  };
  const acpTargets = Object.entries(config.acpTaskQueues ?? {}).map(([agentId, taskQueue], idx) => ({
    ...defaultTarget,
    targetId: acpTargetIdFor(agentId),
    version: `sage-local-acp-${agentId}-v1`,
    taskQueue,
    isolationKey: `sage-dev-local-acp-${agentId}`,
    priority: 10,
    fallbackRank: idx + 1,
  }));
  const targets = [defaultTarget, ...acpTargets];
  const targetIds = targets.map((t) => t.targetId);
  return publishDevRegistry({
    ...source,
    targets,
    taskTypes: source.taskTypes.map((taskType) => ({ ...taskType, targetIds }))
  });
}

async function temporalReady(address: string): Promise<void> {
  const connection = await Connection.connect({ address });
  await connection.close();
}

async function migrateStores(connectionString: string, chat: ChatStore, tasks: PostgresTaskStore, catalog: ProviderCatalogStore): Promise<void> {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 2_000 });
  const client = await pool.connect();
  const agentState = new PostgresAgentStateAdapter({ connectionString, connectionTimeoutMillis: 2_000 });
  try {
    await client.query('SELECT pg_advisory_lock(845231001)');
    await chat.migrate();
    await tasks.migrate();
    await catalog.migrate();
    // Run-log / effect / schedule authority tables live here; PostgresTaskRunLogQuery reads canonical_agent_events.
    await agentState.migrate();
  } finally {
    await client.query('SELECT pg_advisory_unlock(845231001)').catch(() => undefined);
    client.release();
    await pool.end();
    await agentState.close().catch(() => undefined);
  }
}

export interface ApiRuntime {
  readonly app: FastifyInstance;
  readonly config: ApiRuntimeConfig;
  readonly close: () => Promise<void>;
}

export async function createApiRuntime(config = readApiRuntimeConfig()): Promise<ApiRuntime> {
  // 凭据密封主密钥是必选配置：缺失或非法（非 base64 的 32 字节）直接拒绝启动，不进入无凭据能力的降级运行。
  const secretBackend = createLocalSecretBackendFromEnv(config.secretEnv);
  if (secretBackend === undefined) {
    throw new Error('LOCAL_RUNTIME_REQUIRES_SAGE_SECRET_MASTER_KEY: set SAGE_SECRET_MASTER_KEY to base64 of 32 bytes (e.g. openssl rand -base64 32), shared by agent-api and agent-worker; credential sealing has no plaintext fallback');
  }
  const chat = new ChatStore({ connectionString: config.postgresUrl, connectionTimeoutMillis: 2_000 });
  const tasks = new PostgresTaskStore({ connectionString: config.postgresUrl });
  const catalog = new ProviderCatalogStore({ connectionString: config.postgresUrl, connectionTimeoutMillis: 2_000 });
  const apiStatsStore = new PostgresApiStatsStore({ connectionString: config.postgresUrl, connectionTimeoutMillis: 2_000 });
  const catalogService = new ProviderCatalogService(catalog);
  const catalogManager = new CatalogSyncManager({ store: catalog });
  const temporalClients = localController(config, tasks);
  let app: FastifyInstance | undefined;
  try {
    await migrateStores(config.postgresUrl, chat, tasks, catalog);
    await apiStatsStore.migrate();
    try { await catalogService.listProviders(config.principal, { limit: '1' }); }
    catch (cause) { if (!(cause instanceof CatalogServiceError) || cause.code !== 'CATALOG_UNAVAILABLE') throw cause; }
    await catalogService.startRevisionMonitor();
    const registry = localBundle(config);
    const controller = new TrustedMultiTargetTaskController({
      router: new TrustedTemporalRouter({ registry }), clientFactory: temporalClients,
      routingStore: tasks, projectionStore: tasks, tenantId: config.tenantId,
      actorId: config.principal.principalId, contextId: 'local-api-runtime', environment: 'development',
      region: 'us-east', residency: 'us'
    });
  const kernelComposition = config.executionMode === 'legacy' ? undefined : createLocalKernelComposition();
  const canonicalAdapter = kernelComposition === undefined ? undefined : new LegacyAgentRunSpecV1Adapter({ specs: kernelComposition.specs });
  const canonicalCompatibility: ChatCanonicalCompatibilityOptions | undefined = kernelComposition === undefined || canonicalAdapter === undefined ? undefined : {
    lifecycleOwner: config.lifecycleOwner,
    enabled: config.lifecycleOwner === 'canonical' || config.executionMode === 'shadow',
    mode: config.executionMode === 'shadow' ? 'shadow' : 'kernel',
    adapter: canonicalAdapter,
    trustedContext: (input) => ({
      legacySource: 'chat-v1', adapterBuild: 'local-chat-kernel-v1', tenantId: input.tenantId,
      principalRef: `principal://${config.principal.principalId}`, taskId: `chat-${input.sessionId}`,
      attemptId: `chat-attempt:${input.runId}:${input.attempt}`, invocationId: `chat-invocation:${input.runId}:${input.attempt}`,
      specRef: `spec://chat/${encodeURIComponent(input.runId)}/attempt-${input.attempt}`,
      goalRef: `artifact://chat-input/${encodeURIComponent(input.userMessageId)}`,
      releaseRef: 'release://local/chat-kernel', releaseDigest: `sha256:${'1'.repeat(64)}`, engineId: kernelComposition.engine.engineId,
      allowedSkillRefs: [], allowedCapabilities: ['events'] as const, modelRouteRef: 'model://local/deterministic',
      contextPlanRef: 'context://local/empty', capabilityGrantRef: 'grant://local/events', executionPolicyRef: 'policy://local/bounded',
      boundsRef: 'bounds://local/default', governanceRef: 'governance://local/default', admittedAt: new Date().toISOString()
    }),
    execute: (mapped: Extract<LegacyAdapterResult, { readonly status: 'mapped' }>, context) => startChatKernelExecution({
      client: kernelComposition.kernelClient, eventStore: kernelComposition.events, tenantId: mapped.spec.tenantId,
      ownerToken: `api:${mapped.spec.taskId}`, envelope: mapped.envelope, engine: kernelComposition.engine,
      ...(context?.deadlineAt === undefined ? {} : { deadlineAt: context.deadlineAt }),
      ...(context?.signal === undefined ? {} : { signal: context.signal })
    }),
    shadowExecute: (mapped) => runShadowEngine({ namespace: config.executionModeAudit.shadowNamespace, envelope: mapped.envelope, spec: mapped.spec, engine: kernelComposition.engine })
  };
    const authenticate = (authenticationId?: string): AuthenticatedPrincipal | undefined =>
      authenticationId === undefined || authenticationId === config.principal.authenticationId ? config.principal : undefined;
    const acpPool = new HarnixAcpPool();
    app = await createChatApi({
      store: chat, tenantId: config.tenantId,
      providerConnections: tasks,
      settingsStore: tasks,
      acpPool,
      secretBackend,
      ...(canonicalCompatibility === undefined ? {} : { canonicalCompatibility }),
      promotion: {
        controller,
        authenticator: { authenticate, authenticateRequest: () => config.principal },
        authorizer: new ChatPromotionAuthorizer()
      }
    });
    const authenticator = { authenticate, authenticateRequest: () => config.principal };
    const runtimeEnvStores = {
      settingsStore: tasks,
      providerConnections: tasks,
      runtimeProfiles: tasks,
      appBindings: tasks,
      scheduleBindings: tasks,
      runtimeSkills: tasks,
      mcpServers: tasks,
      notificationChannels: tasks,
    };
    registerTaskRoutes(app, controller, {
      tenantId: config.tenantId, authenticator, authorizer: { authorize: (principal, operation) =>
        principal.tenantId === config.tenantId && (operation === 'read' || principal.roles.includes('task-operator')) },
      queryStore: tasks, runOutputs: tasks, deploymentMode: 'development',
      artifactResolver: createRunOutputArtifactResolver({ tenantId: config.tenantId, lookup: tasks }),
      runLogQuery: new PostgresTaskRunLogQuery({ connectionString: config.postgresUrl }),
      repairTask: (taskId) => controller.repairProjection(taskId),
      standaloneInputs: tasks,
      packageInputs: tasks,
      runtimeEnvStores,
      ...(config.acpTaskQueues ? { acpTaskQueues: config.acpTaskQueues } : {}),
    });
    // 投影巡检：修复缺失投影，并回收长期未续租的认领。0 表示关闭。
    const reconcileIntervalMs = Number(process.env.SAGE_TASK_RECONCILE_INTERVAL_MS ?? 60_000);
    if (Number.isFinite(reconcileIntervalMs) && reconcileIntervalMs > 0) {
      const reconcileTimer = setInterval(() => {
        void (async () => {
          try {
            const candidates = await tasks.listReconciliationCandidates(config.tenantId, 20, new Date(), 30_000);
            // 只补缺失的投影；运行中的投影落后于工作流是常态，交给手动 reconcile。
            for (const candidate of candidates.filter((item) => item.projection === undefined).slice(0, 10)) {
              await controller.repairProjection(candidate.routing.taskId);
            }
          } catch { /* 巡检失败不改变 API 可用性 */ }
          try { await tasks.expireStaleClaims?.(3_600_000); } catch { /* best effort */ }
        })();
      }, reconcileIntervalMs);
      reconcileTimer.unref();
      app.addHook('onClose', () => { clearInterval(reconcileTimer); });
    }
    // App / Draft / Release：agent_apps + agent_package_releases 写穿（010_agent_apps）；TaskSpec：agent_task_specs。重启后水合。
    const packageRegistry = await PostgresBackedAgentReleaseStore.open({ connectionString: config.postgresUrl, connectionTimeoutMillis: 2_000 });
    const packageStore: InMemoryAgentReleaseStore = packageRegistry.sync;
    const packageSpecStore = new PostgresAgentTaskSpecStore({ connectionString: config.postgresUrl, connectionTimeoutMillis: 2_000 });
    app.addHook('onClose', async () => {
      await Promise.allSettled([packageRegistry.close(), packageSpecStore.close()]);
    });
    const serviceToken = ServiceTokenAuthenticator.fromEnv(process.env, config.tenantId);
    const scheduleStore = new PostgresScheduleStore({ connectionString: config.postgresUrl });
    const scheduleLedger = new PostgresConsumptionLedger({ connectionString: config.postgresUrl });
    const scheduleAdapter = await TemporalScheduleAdapter.connect({ address: config.temporalAddress, namespace: 'sage-dev' });
    registerAppsRoutes(app, {
      tenantId: config.tenantId, store: packageRegistry, ownerNamespace: 'package-platform',
      authenticator, engineIds: ['engine-local'],
      schedules: { store: scheduleStore, adapter: scheduleAdapter },
    });
    registerAppRunsRoutes(app, {
      tenantId: config.tenantId, store: packageStore,
      packageRuns: tasks, packageInputs: tasks, taskViews: tasks, authenticator
    });
    registerPackageRunsRoutes(app, {
      tenantId: config.tenantId,
      controller,
      releaseResolver: {
        async resolveRelease(tenantId, releaseId): Promise<{ readonly release: ReturnType<AgentReleaseStore['resolveImmutableRelease']>['release']; readonly lockPayload: ResolvedReleaseLockPayload } | undefined> {
          try {
            const resolution = packageStore.resolveImmutableRelease(tenantId, `release://${releaseId}`);
            const stored = packageStore.getStoredRelease(tenantId, `release://${releaseId}`);
            const lockPayload = stored === undefined ? {} : (stored.lockPayload as ResolvedReleaseLockPayload);
            return { release: resolution.release as ReturnType<AgentReleaseStore['resolveImmutableRelease']>['release'], lockPayload };
          } catch {
            return undefined;
          }
        }
      },
      appStatus: packageStore,
      taskStore: tasks,
      specStore: packageSpecStore,
      settingsStore: tasks,
      providerConnections: tasks,
      authenticator,
      deploymentMode: 'local',
      snapshotConnector: buildSnapshotEgressConnector(process.env[SNAPSHOT_EGRESS_ALLOWLIST_ENV]),
      runtimeEnvStores,
      taskDescriptions: tasks,
      ...(config.acpTaskQueues ? { acpTaskQueues: config.acpTaskQueues } : {}),
    });
    // service token 只用于 MCP 外部入口与 dispatcher 内部解析端点。
    // schedules 管理链路是 web→server：当前复用固定开发 principal，后续由用户登录/鉴权接管。
    // 控制面记录与 dispatcher 共用 PostgresScheduleStore；创建时开通消费账本 schedule 账户。
    registerSchedulesRoutes(app, {
      tenantId: config.tenantId,
      store: scheduleStore,
      adapter: scheduleAdapter,
      releaseResolver: {
        async resolveRelease(tenantId, releaseId) {
          try {
            const resolution = packageStore.resolveImmutableRelease(tenantId, `release://${releaseId}`);
            const stored = packageStore.getStoredRelease(tenantId, `release://${releaseId}`);
            const lockPayload = stored === undefined ? {} : (stored.lockPayload as ResolvedReleaseLockPayload);
            const manifest = lockPayload.manifest;
            return {
              release: { releaseRef: resolution.release.releaseRef, releaseId: resolution.release.releaseId, contentDigest: resolution.release.contentDigest, packageId: resolution.release.packageId },
              ...(manifest === undefined ? {} : { manifest }),
            };
          } catch {
            return undefined;
          }
        },
        async resolveLatestAppRelease(tenantId, appId) {
          const latest = packageStore.listAppReleases(tenantId, appId)[0];
          if (latest === undefined) return undefined;
          const lockPayload = latest.lockPayload as ResolvedReleaseLockPayload;
          const manifest = lockPayload.manifest;
          return {
            release: {
              releaseRef: latest.release.releaseRef,
              releaseId: latest.release.releaseId,
              contentDigest: latest.release.contentDigest,
              packageId: latest.release.packageId,
            },
            ...(manifest === undefined ? {} : { manifest }),
          };
        }
      },
      appStatus: packageStore,
      authenticator,
      scheduleAccounts: scheduleLedger,
      scheduleBindings: tasks,
      runtimeProfiles: tasks,
      audit: { append: async (input: { readonly tenantId: string; readonly occurredAt: string; readonly category: 'schedule'; readonly decision: string; readonly reasonCode: string; readonly actorRef: string; readonly correlation: Readonly<Record<string, string | number>>; readonly authorityDigest: string }) => { process.stdout.write(`[schedule-audit] ${JSON.stringify(input)}\n`); } },
    });
    const scheduleDispatchToken = serviceToken;
    app.get<{ Params: { releaseId: string }; Querystring: { follow?: string } }>('/internal/schedule-dispatch/releases/:releaseId', async (request, reply) => {
      if (scheduleDispatchToken === undefined) return reply.code(503).send({ error: { code: 'SCHEDULE_DISPATCH_AUTH_UNCONFIGURED', retryable: false } });
      const authorization = request.headers.authorization;
      const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
      if (scheduleDispatchToken.verify(token) === undefined) return reply.code(401).send({ error: { code: 'SCHEDULE_AUTHENTICATION_REQUIRED', retryable: false } });
      try {
        const resolved = resolveDispatchRelease({
          store: packageStore,
          tenantId: config.tenantId,
          anchorReleaseId: request.params.releaseId,
          follow: request.query.follow === '1'
        });
        if (resolved === undefined) return reply.code(404).send({ error: { code: 'RELEASE_NOT_FOUND', retryable: false } });
        const { release } = resolved;
        const lockPayload = resolved.lockPayload as ResolvedReleaseLockPayload;
        const manifest = lockPayload.manifest;
        const assets = (lockPayload.assets ?? []).filter((asset) => typeof asset.content === 'string');
        const entry = manifest === undefined ? undefined : assets.find((asset) => asset.relativePath === manifest.entry);
        const declaredSchemaAsset = manifest === undefined ? undefined : assets.find((asset) => manifest.tasks?.some((task) => task.output?.schema === asset.relativePath));
        return reply.code(200).send({
          release: { releaseRef: release.releaseRef, releaseId: release.releaseId, releaseDigest: release.contentDigest, packageId: release.packageId, packageVersion: release.packageVersion, ownerRef: release.ownerRef, engineIds: release.compatibility.engineIds, kernelContractMajor: release.compatibility.kernelContractMajor },
          ...(manifest === undefined ? {} : { manifest }),
          ...(entry === undefined ? {} : { entryPrompt: entry.content }),
          prompts: assets.filter((asset) => asset.kind === 'prompt').map((asset) => ({ relativePath: asset.relativePath, content: asset.content })),
          references: assets.filter((asset) => asset.kind === 'reference').map((asset) => ({ relativePath: asset.relativePath, content: asset.content })),
          ...(declaredSchemaAsset === undefined ? {} : { declaredSchemaAsset: { relativePath: declaredSchemaAsset.relativePath, content: declaredSchemaAsset.content } })
        });
      } catch {
        return reply.code(404).send({ error: { code: 'RELEASE_NOT_FOUND', retryable: false } });
      }
    });
    registerScheduleDispatchRunRoute(app, {
      controller,
      principal: config.principal,
      tenantId: config.tenantId,
      packageInputs: tasks,
      standaloneInputs: tasks,
      ...(config.acpTaskQueues ? { acpTaskQueues: config.acpTaskQueues } : {}),
      ...(scheduleDispatchToken === undefined ? {} : { serviceToken: scheduleDispatchToken })
    });

    // 统一裁决端点（D6）。本地模式以 Postgres effect 台账 + service token 认证；
    // 动作执行走任务控制面 retry/cancel（「未提交+继续」新 attempt，「已提交+继续」Ledger replay 幂等）。
    const effectLedger = new PostgresToolEffectLedger({ connectionString: config.postgresUrl });
    registerEffectResolutionsRoute(app, {
      service: new EffectResolutionService(effectLedger, {
        append: async (input) => { process.stdout.write(`[resolution-audit] ${JSON.stringify(input)}\n`); return { auditRef: `audit://${input.category}` }; },
        query: async () => ({ records: [] }),
        health: async () => ({ healthy: true, checkedAt: new Date().toISOString() })
      }),
      ledger: effectLedger,
      authenticator: {
        authenticate: async (input): Promise<TrustedPrincipal> => {
          const token = input.authorization === undefined ? '' : input.authorization.startsWith('Bearer ') ? input.authorization.slice(7).trim() : '';
          const verified = serviceToken === undefined ? undefined : serviceToken.verify(token);
          if (serviceToken === undefined) {
            // 本地未配置 service token：trust-header stub（与既有链路的本地回退一致）。
            const header = input.authorization;
            if (typeof header === 'string' && header.startsWith('Bearer ')) return { principalRef: 'service-token://dev', tenantId: config.tenantId, maximumScopes: ['effect:resolve'], subject: 'local', issuer: 'local', authenticatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString() };
          }
          if (verified === undefined) throw new Error('IDENTITY_INVALID');
          return { principalRef: verified.principalId, tenantId: config.tenantId, maximumScopes: ['effect:resolve'], subject: verified.principalId, issuer: 'service-token', authenticatedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300_000).toISOString() };
        }
      },
      expectedAudience: 'sage-api',
      taskControl: { retry: async (taskId) => controller.retry(taskId), cancel: async (taskId) => controller.cancel(taskId) }
    });

    const bootstrapEnv = config.secretEnv ?? process.env;
    try {
      const bootstrap = await bootstrapDeploymentEnvProviderConnection(tasks, secretBackend, bootstrapEnv, config.tenantId);
      if (bootstrap === 'skipped' && (bootstrapEnv.SAGE_BOOTSTRAP_PROVIDER_API_KEY ?? '').trim().length > 0) {
        process.stdout.write('WARN: deployment-env provider bootstrap skipped — SAGE_BOOTSTRAP_PROVIDER_BASE_URL/SAGE_BOOTSTRAP_PROVIDER_MODEL are required (baseUrl must be a public HTTPS URL) alongside SAGE_BOOTSTRAP_PROVIDER_API_KEY\n');
      }
    } catch (cause) {
      process.stdout.write(`WARN: deployment-env provider bootstrap skipped (${cause instanceof Error ? cause.message : 'unknown cause'})\n`);
    }
    registerRunAgentSettingsRoutes(app, { tenantId: config.tenantId, settingsStore: tasks, providerConnections: tasks, secretBackend, acpPool, authenticator });
    registerProviderConnectionRoutes(app, { tenantId: config.tenantId, store: tasks, secretBackend, authenticator });
    registerSshTargetsRoutes(app, { tenantId: config.tenantId, store: tasks, secretBackend, authenticator });
    registerNetProbeRulesRoutes(app, { tenantId: config.tenantId, store: tasks, authenticator });
    registerVaultSecretsRoutes(app, { tenantId: config.tenantId, store: tasks, secretBackend, authenticator });
    registerRuntimeProfilesRoutes(app, { tenantId: config.tenantId, store: tasks, settingsStore: tasks, providerConnections: tasks, vaultSecrets: tasks, authenticator });
    registerRuntimeBindingsRoutes(app, {
      tenantId: config.tenantId,
      appBindings: tasks,
      scheduleBindings: tasks,
      runtimeProfiles: tasks,
      settingsStore: tasks,
      resolveScheduleAppId: async (tenantId, scheduleId) => {
        const record = await scheduleStore.getRecord({ tenantId, scheduleId });
        if (!record) return undefined;
        if (record.appId) return record.appId;
        const binding = record.definition.releaseBinding;
        const anchorId =
          binding.strategy === 'FIXED'
            ? binding.releaseId
            : await scheduleStore.getFollowAnchor({ tenantId, scheduleId });
        if (!anchorId) return undefined;
        try {
          return packageStore.resolveImmutableRelease(tenantId, `release://${anchorId}`).release.packageId;
        } catch {
          return undefined;
        }
      },
      authenticator,
    });
    registerSkillsRoutes(app, { tenantId: config.tenantId, store: tasks, authenticator });
    registerMcpServersRoutes(app, { tenantId: config.tenantId, store: tasks, vaultSecrets: tasks, secretBackend, authenticator });
    registerNotifyChannelsRoutes(app, { tenantId: config.tenantId, store: tasks, vaultSecrets: tasks, secretBackend, authenticator });
    registerProviderCatalogRoutes(app, { service: catalogService, store: catalog, manager: catalogManager, authenticator });
    registerMcpRoutes(app, { serviceToken });
    const apiStatsCollector = new ApiStatsCollector({
      store: apiStatsStore,
      serviceToken,
      defaultSessionPrincipalId: config.principal.principalId,
    });
    apiStatsCollector.attach(app);
    registerApiStatsRoutes(app, {
      tenantId: config.tenantId,
      store: apiStatsStore,
      authenticator,
      serviceToken,
    });
    await catalogManager.start();
    // 根路径:服务状态页(浏览器打开 sage.lan 的首屏)。返回 JSON 而非 404,
    // 并给出常用入口(API /readyz、MCP /mcp)与 service token 配置指引。
    app.get('/', async () => ({
      status: 'alive',
      service: 'sage-agent-api',
      endpoints: { readyz: '/readyz', livez: '/livez', mcp: '/mcp' },
      mcp: { transport: 'Streamable HTTP (POST)', auth: 'Authorization: Bearer <SAGE_SERVICE_TOKEN>' },
    }));
    app.get('/livez', async () => ({ status: 'alive' }));
    const secretBackendMode = secretBackend.describe().mode;
    app.get('/readyz', async (_request, reply) => {
      try {
        await Promise.all([
          chat.getSession(config.tenantId, 'health-sentinel'),
          tasks.listTaskViews(config.tenantId, { limit: 1 }),
          temporalReady(config.temporalAddress)
        ]);
        return { status: 'ready', secretBackend: { mode: secretBackendMode } };
      } catch {
        return reply.code(503).send({ status: 'not_ready', dependencies: ['postgres', 'temporal'], secretBackend: { mode: secretBackendMode } });
      }
    });
    const close = async (): Promise<void> => {
      catalogManager.beginShutdown();
      await app?.close();
      await catalogManager.close();
      await catalogService.close();
      await temporalClients.close();
      await Promise.allSettled([chat.close(), tasks.close(), catalog.close(), apiStatsStore.close()]);
    };
    return { app, config, close };
  } catch (cause) {
    catalogManager.beginShutdown();
    await app?.close().catch(() => undefined);
    await catalogManager.close().catch(() => undefined);
    await catalogService.close().catch(() => undefined);
    await temporalClients.close().catch(() => undefined);
    await Promise.allSettled([chat.close(), tasks.close(), catalog.close(), apiStatsStore.close()]);
    throw cause;
  }
}

export async function startApiRuntime(): Promise<void> {
  const runtime = await createApiRuntime();
  let closing: Promise<void> | undefined;
  const shutdown = (): void => { closing ??= runtime.close(); void closing.then(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await runtime.app.listen({ host: runtime.config.host, port: runtime.config.port });
  process.stdout.write(`agent-api listening on ${runtime.config.host}:${runtime.config.port}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void startApiRuntime();
