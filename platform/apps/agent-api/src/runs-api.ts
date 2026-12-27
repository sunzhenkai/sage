import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import {
  assemblePackageInput,
  admitPackageRun,
  packageRunInputDigest,
  resolveEffectiveTaskConfig,
  validateAndResolveTaskParams,
  type AdmissionAuditOutboxPortV1,
  type AdmissionAuditRecordV1,
  type AdmissionIdempotencyRecordV1,
  type AdmissionIdempotencyStoreV1,
  type PackageRunManifestSummary,
  type PackageRunTaskDeclaration,
} from '@sage/agent-run-admission';
import type { AgentTaskSpecStorePort } from '@sage/platform-ports';
import type { ReleasePayload } from '@sage/agent-release-registry';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { DEFAULT_SLICE_MAX_TOKENS, MAX_SLICE_MAX_TOKENS, resolvePackageRunConnection, TASK_DESCRIPTION_MAX_LENGTH } from '@sage/task-domain';
import type { ProviderConnectionStore, ResolvedRuntimeEnvSnapshot, RunAgentSettingsStore, TaskPackageInputStore, TaskPackageInputRecord, TaskProjectionQueryStore } from '@sage/task-domain';
import type { ControlledEgressConnectorPort } from '@sage/tool-runtime';
import { fetchPackageSnapshots, PackageSnapshotError } from './package-snapshots.js';
import type { TaskControllerPort } from './task-api.js';
import type { AppStatusLookup } from './app-status.js';
import { RuntimeEnvResolveError, resolveAndFreezeTaskRuntimeEnv, type RuntimeEnvResolverStores } from './runtime-env-resolver.js';
import { parseTaskRuntimeEnvInput } from './runtime-profiles-api.js';
import { buildAcpRouteAuthorities } from './acp-routing.js';

export interface RunsPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): Promise<AuthenticatedPrincipal | undefined> | AuthenticatedPrincipal | undefined;
}

export interface ResolvedReleaseLockPayload {
  readonly manifest?: PackageRunManifestSummary;
  readonly assets?: ReadonlyArray<{ readonly relativePath: string; readonly kind: string; readonly content: string }>;
}

export interface PackageReleaseResolver {
  resolveRelease(tenantId: string, releaseId: string): Promise<{
    readonly release: ReleasePayload;
    readonly lockPayload: ResolvedReleaseLockPayload;
  } | undefined>;
}

export interface RegisterPackageRunsRoutesOptions {
  readonly tenantId: string;
  readonly controller: TaskControllerPort;
  readonly releaseResolver: PackageReleaseResolver;
  /** App 准入：Release 所属 App 软删/缺失时拒绝新运行。 */
  readonly appStatus?: AppStatusLookup;
  readonly taskStore: TaskPackageInputStore;
  readonly specStore: AgentTaskSpecStorePort;
  /** pilot 强认证（5.1）：true 时 stub 信任头停止提权，仅 service token 主体被认可。 */
  readonly serviceTokenRequired?: boolean;
  readonly authenticator: RunsPrincipalAuthenticator;
  readonly deploymentMode?: 'local' | 'pilot' | 'production';
  readonly settingsStore?: Pick<RunAgentSettingsStore, 'getRunAgentSettings'>;
  /** 注册表访问：准入依赖检查（manifest 路由匹配优先、设置默认兜底）。 */
  readonly providerConnections?: Pick<ProviderConnectionStore, 'getProviderConnection' | 'listProviderConnections'>;
  readonly idempotencyStore?: AdmissionIdempotencyStoreV1;
  readonly auditOutbox?: AdmissionAuditOutboxPortV1;
  /** 包运行输入快照的受控出口连接器：声明了 dataSources 的运行必需，缺省即 fail-closed。 */
  readonly snapshotConnector?: ControlledEgressConnectorPort;
  readonly runtimeEnvStores?: RuntimeEnvResolverStores;
  readonly taskDescriptions?: Pick<TaskProjectionQueryStore, 'updateTaskDescription'>;
  readonly acpTaskQueues?: Readonly<Record<string, string>>;
  readonly now?: () => Date;
}

export const CreatePackageRunRequestSchema = Type.Object({
  task: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: '^[a-z][a-z0-9-]{0,63}$' })),
  params: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 64 }), Type.Union([Type.String({ maxLength: 2_048 }), Type.Number()]), { maxProperties: 16 })),
  taskId: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' })),
  description: Type.Optional(Type.String({ maxLength: TASK_DESCRIPTION_MAX_LENGTH })),
  runtimeEnv: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
}, { additionalProperties: false });
export type CreatePackageRunRequest = Static<typeof CreatePackageRunRequestSchema>;

export const PackageRunResponseSchema = Type.Object({
  schemaVersion: Type.Literal('PackageRunResult.v1'),
  status: Type.Union([Type.Literal('admitted'), Type.Literal('existing')]),
  taskId: Type.String({ minLength: 1 }),
  runId: Type.String({ minLength: 1 }),
  attemptId: Type.String({ minLength: 1 }),
  releaseRef: Type.String({ minLength: 1 }),
  releaseId: Type.String({ minLength: 1 }),
  specRef: Type.String({ minLength: 1 }),
  specDigest: Type.String({ minLength: 1 }),
  inputRef: Type.String({ minLength: 1 })
}, { additionalProperties: false });
export type PackageRunResponse = Static<typeof PackageRunResponseSchema>;

function sendError(reply: FastifyReply, status: number, code: string, message: string, retryable = false): FastifyReply {
  return reply.code(status).send({ error: { code, message, retryable } });
}

async function principalFor(request: FastifyRequest, options: RegisterPackageRunsRoutesOptions): Promise<AuthenticatedPrincipal | undefined> {
  if (options.authenticator.authenticateRequest) return options.authenticator.authenticateRequest(request);
  if (options.serviceTokenRequired === true) return undefined;
  const auth = request.headers['x-authentication-id'];
  if (typeof auth === 'string' && auth.length > 0) {
    return { authenticationId: auth, principalId: auth, tenantId: options.tenantId, roles: ['task-operator'] };
  }
  return undefined;
}

/** 内存幂等记录：以 tenant+key 为索引。 */
class InMemoryAdmissionIdempotencyStore implements AdmissionIdempotencyStoreV1 {
  readonly #records = new Map<string, AdmissionIdempotencyRecordV1>();
  async get(input: { readonly tenantId: string; readonly idempotencyKey: string }): Promise<AdmissionIdempotencyRecordV1 | undefined> {
    return this.#records.get(`${input.tenantId}\u0000${input.idempotencyKey}`);
  }
  async putIfAbsent(input: { readonly record: AdmissionIdempotencyRecordV1 }): Promise<{ readonly status: 'created' | 'existing'; readonly record: AdmissionIdempotencyRecordV1 }> {
    const key = `${input.record.tenantId}\u0000${input.record.idempotencyKey}`;
    const existing = this.#records.get(key);
    if (existing !== undefined) return { status: 'existing', record: existing };
    this.#records.set(key, input.record);
    return { status: 'created', record: input.record };
  }
  async putTerminal(input: { readonly record: Extract<AdmissionIdempotencyRecordV1, { readonly status: 'admitted' | 'rejected' }> }): Promise<{ readonly status: 'stored' | 'existing'; readonly record: AdmissionIdempotencyRecordV1 }> {
    const key = `${input.record.tenantId}\u0000${input.record.idempotencyKey}`;
    this.#records.set(key, input.record);
    return { status: 'stored', record: input.record };
  }
}

/** 内存审计 outbox：admitPackageRun 只要求 append 成功。 */
class InMemoryAuditOutbox implements AdmissionAuditOutboxPortV1 {
  readonly records: AdmissionAuditRecordV1[] = [];
  async append(input: { readonly tenantId: string; readonly record: AdmissionAuditRecordV1 }): Promise<'stored' | 'existing'> {
    void input;
    this.records.push(input.record);
    return 'stored';
  }
}

export function registerPackageRunsRoutes(app: FastifyInstance, options: RegisterPackageRunsRoutesOptions): void {
  const now = options.now ?? (() => new Date());
  const idempotencyStore = options.idempotencyStore ?? new InMemoryAdmissionIdempotencyStore();
  const auditOutbox = options.auditOutbox ?? new InMemoryAuditOutbox();

  // A resident App keeps one immutable release and shared input defaults. Each
  // invocation owns its own execution envelope, including its mutable runtime state.
  const instances = new Map<string, {
    owner: string;
    resolved: NonNullable<Awaited<ReturnType<PackageReleaseResolver['resolveRelease']>>>;
    defaults: NonNullable<CreatePackageRunRequest['params']>;
  }>();
  const instanceSchema = Type.Pick(CreatePackageRunRequestSchema, ['params'], { additionalProperties: false });
  app.post<{ Params: { releaseId: string }; Body: CreatePackageRunRequest }>(
    '/v1/releases/:releaseId/instances', async (request, reply) => {
      const principal = await principalFor(request, options);
      if (principal?.tenantId !== options.tenantId) return sendError(reply, 401, 'AUTH_REQUIRED', 'Authentication required');
      if (options.deploymentMode && options.deploymentMode !== 'local') {
        return sendError(reply, 501, 'PACKAGE_RUN_ADMISSION_NOT_AVAILABLE', 'Package runs unavailable');
      }
      const body = request.body === undefined ? {} : request.body;
      if (!Value.Check(instanceSchema, body)) return sendError(reply, 400, 'INVALID_INSTANCE', 'Expected optional params');
      const resolved = await options.releaseResolver.resolveRelease(options.tenantId, request.params.releaseId);
      if (!resolved) return sendError(reply, 404, 'RELEASE_NOT_FOUND', 'Release not found');
      if (!resolved.lockPayload.manifest) return sendError(reply, 409, 'PACKAGE_RUN_MANIFEST_MISSING', 'Missing manifest');
      if (options.appStatus && !options.appStatus.getApp(options.tenantId, resolved.release.packageId)) {
        return sendError(reply, 404, 'APP_DELETED', 'App unavailable');
      }
      if (instances.size >= 256) return sendError(reply, 429, 'INSTANCE_LIMIT', 'Stop an unused instance first');
      const instanceId = randomUUID();
      instances.set(instanceId, { owner: principal.principalId, resolved, defaults: body.params ?? {} });
      return reply.code(201).send({ instanceId, releaseId: resolved.release.releaseId });
    });
  app.delete<{ Params: { instanceId: string } }>('/v1/instances/:instanceId', async (request, reply) => {
    const principal = await principalFor(request, options);
    if (principal?.tenantId !== options.tenantId) return sendError(reply, 401, 'AUTH_REQUIRED', 'Authentication required');
    const { instanceId } = request.params;
    if (instances.get(instanceId)?.owner !== principal.principalId) return sendError(reply, 404, 'INSTANCE_NOT_FOUND', 'Instance not found');
    instances.delete(instanceId);
    return reply.code(204).send();
  });

  type RunRoute = { Params: { releaseId: string; instanceId?: string }; Body: CreatePackageRunRequest };
  const route = {
    preValidation: async (request: FastifyRequest<RunRoute>, reply: FastifyReply) => {
      // 自由文本 input 已移除：出现即 410，指引改用声明参数或 Chat promotion。
      if (request.body !== null && typeof request.body === 'object' && !Array.isArray(request.body) && 'input' in (request.body as Record<string, unknown>)) {
        return sendError(reply, 410, 'INPUT_REMOVED', 'Free-form input was removed: submit declared params (see manifest inputs) or start from Chat promotion.', false);
      }
      const rejected = rejectedRunFields(request.body);
      if (rejected.length > 0) return sendError(reply, 400, 'PACKAGE_RUN_UNTRUSTED_FIELD', `Untrusted fields rejected: ${rejected.join(',')}`);
      // 使用 TypeBox 严格无强转校验（避免 Fastify 默认 AJV coerceTypes 将 number 强转为 string）。
      if (!Value.Check(CreatePackageRunRequestSchema, request.body)) {
        return sendError(reply, 400, 'PACKAGE_RUN_REJECTED', 'Invalid package run request payload');
      }
    },
    handler: async (request: FastifyRequest<RunRoute>, reply: FastifyReply) => {
      if (options.deploymentMode !== undefined && options.deploymentMode !== 'local') {
        return sendError(reply, 501, 'PACKAGE_RUN_ADMISSION_NOT_AVAILABLE', 'Package run admission is not available in this deployment mode', false);
      }
      const principal = await principalFor(request, options);
      if (!principal) return sendError(reply, 401, 'PACKAGE_RUN_AUTHENTICATION_REQUIRED', 'Package run API requires authentication');
      const { instanceId } = request.params;
      const instance = instanceId === undefined ? undefined : instances.get(instanceId);
      if (instanceId !== undefined && (!instance || instance.owner !== principal.principalId || principal.tenantId !== options.tenantId)) {
        return sendError(reply, 404, 'INSTANCE_NOT_FOUND', 'Instance not found');
      }
      // 幂等语义：显式 Idempotency-Key 以 (tenant, key) 定界重试——同键重放首次准入、跨输入复用即 409；
      // 未携带时以一次性请求键独立准入，每次点击都是新运行。输入摘要仅入 requestDigest 供审计/冲突校验，不参与去重。
      const headerKey = request.headers['idempotency-key'];
      let requestKey: string | undefined;
      if (headerKey !== undefined) {
        if (typeof headerKey !== 'string' || headerKey.trim().length === 0 || headerKey.trim().length > 255) {
          return sendError(reply, 400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be a single string of 1-255 characters (after trimming)');
        }
        requestKey = instance ? createHash('sha256').update(JSON.stringify([instanceId, headerKey.trim()])).digest('hex') : headerKey.trim();
      }
      try {
        const resolved = instance?.resolved ?? await options.releaseResolver.resolveRelease(options.tenantId, request.params.releaseId);
        if (resolved === undefined) return sendError(reply, 404, 'RELEASE_NOT_FOUND', 'Release not found');
        const release = resolved.release;
        const appRecord = options.appStatus?.getApp(options.tenantId, release.packageId);
        if (options.appStatus !== undefined && appRecord === undefined) {
          return sendError(reply, 404, 'APP_DELETED', `App '${release.packageId}' is deleted or missing`);
        }
        const manifest = resolved.lockPayload.manifest;
        if (manifest === undefined) return sendError(reply, 409, 'PACKAGE_RUN_MANIFEST_MISSING', 'Release has no manifest summary');

        // Task 解析：v1/未声明 tasks 的 manifest 视为隐式单任务；多任务未指定或指定不存在即拒绝。
        const declaredTasks = manifest.tasks ?? [];
        const requestedTask = request.body.task;
        let selectedTask: PackageRunTaskDeclaration | undefined = undefined;
        if (declaredTasks.length > 0) {
          if (declaredTasks.length > 1 && requestedTask === undefined) {
            return sendError(reply, 400, 'PACKAGE_PARAMS_INVALID', `Multiple tasks declared; specify one of: ${declaredTasks.map((task) => task.name).join(', ')}`);
          }
          selectedTask = requestedTask === undefined ? declaredTasks[0] : declaredTasks.find((task) => task.name === requestedTask);
          if (requestedTask !== undefined && selectedTask === undefined) {
            return sendError(reply, 400, 'PACKAGE_PARAMS_INVALID', `Unknown task '${requestedTask}'; available: ${declaredTasks.map((task) => task.name).join(', ')}`);
          }
        } else if (requestedTask !== undefined) {
          return sendError(reply, 400, 'PACKAGE_PARAMS_INVALID', `Release declares no tasks; unexpected task '${requestedTask}'`);
        }

        const effectiveTask = resolveEffectiveTaskConfig(manifest, selectedTask);

        let resolvedRuntimeEnv: ResolvedRuntimeEnvSnapshot | undefined;
        if (request.body.runtimeEnv !== undefined || options.runtimeEnvStores !== undefined) {
          const parsedEnv = parseTaskRuntimeEnvInput(request.body.runtimeEnv);
          if (parsedEnv.error) {
            return sendError(reply, 400, 'PACKAGE_RUNTIME_ENV_INVALID', parsedEnv.error);
          }
          try {
            resolvedRuntimeEnv = await resolveAndFreezeTaskRuntimeEnv({
              tenantId: options.tenantId,
              appId: release.packageId,
              ...(request.body.runtimeEnv === undefined ? {} : { runOverride: parsedEnv.value }),
              stores: options.runtimeEnvStores ?? {
                ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
                ...(options.providerConnections ? { providerConnections: options.providerConnections } : {}),
              },
              allowUnboundProvider: true,
            });
          } catch (err) {
            if (err instanceof RuntimeEnvResolveError) {
              return sendError(reply, err.status, err.code, err.message, false);
            }
            throw err;
          }
        }

        // 运行前依赖检查（fail-closed，双来源）：acp 模式无需 LLM provider；否则子任务/顶层 modelRoute 优先，
        // 未匹配回退运行环境绑定或运行 agent 设置默认；皆不可用即拒绝，不物化输入、不创建任务。
        if (resolvedRuntimeEnv?.harness.kind !== 'acp') {
          const settings = options.settingsStore === undefined ? undefined : await options.settingsStore.getRunAgentSettings(options.tenantId);
          const registry = options.providerConnections === undefined
            ? []
            : await options.providerConnections.listProviderConnections(options.tenantId).catch(() => [] as const);
          const effectiveConnectionId = resolvedRuntimeEnv?.provider.connectionId ?? settings?.providerConnectionId;
          const resolvedConnection = resolvePackageRunConnection(effectiveTask.modelRoute, registry, effectiveConnectionId);
          if (resolvedConnection === undefined) {
            return sendError(reply, 409, 'PROVIDER_DEPENDENCY_MISSING',
              `Package runs require a workspace provider: no enabled registry entry with a stored credential matches the manifest model route (${effectiveTask.modelRoute.model}${(effectiveTask.modelRoute.fallbacks ?? []).length > 0 ? ` or fallbacks ${(effectiveTask.modelRoute.fallbacks ?? []).join(', ')}` : ''}), and the run agent settings default is ${effectiveConnectionId === undefined ? 'unset' : `pinned to provider connection ${effectiveConnectionId} which is missing, disabled, or has no stored credential`}. Add an enabled workspace provider with a stored credential and select it in run agent settings.`, false);
          }
        }
        const assets = (resolved.lockPayload.assets ?? []).filter((asset) => typeof asset.content === 'string');
        const entry = assets.find((asset) => asset.relativePath === effectiveTask.entry);
        const allReferences = assets.filter((asset) => asset.kind === 'reference');
        const references =
          effectiveTask.references === undefined
            ? allReferences
            : allReferences.filter((asset) => effectiveTask.references!.includes(asset.relativePath));
        if (entry === undefined) return sendError(reply, 409, 'PACKAGE_RUN_ENTRY_MISSING', `Release has no entry prompt content for '${effectiveTask.entry}'`);

        // 参数解析：按合并后的有效 inputs 声明校验（未声明/类型不符/缺必填拒绝），缺省取默认值，再按任务绑定物化。
        const providedParams = { ...instance?.defaults, ...request.body.params };
        const paramResult = validateAndResolveTaskParams(effectiveTask.inputs, providedParams, selectedTask);
        if (paramResult.violations.length > 0) {
          return sendError(reply, 400, 'PACKAGE_PARAMS_INVALID', paramResult.violations[0]!);
        }
        const resolvedParams = paramResult.resolvedParams;

        // 数据源快照：经受控出口获取；onFailure: fail 的源失败即整体拒绝（fail-closed）。
        const snapshots = (await fetchPackageSnapshots(effectiveTask.dataSources, options.snapshotConnector)).snapshots;

        const declaresV2 = declaredTasks.length > 0 || effectiveTask.inputs.length > 0 || effectiveTask.dataSources.length > 0;
        const includeSnapshots = declaresV2 || snapshots.length > 0 ? snapshots : undefined;
        const assembled = assemblePackageInput({
          entryPrompt: entry.content,
          references: references.map((reference) => ({ relativePath: reference.relativePath, content: reference.content })),
          userInput: '',
          ...(includeSnapshots === undefined ? {} : { snapshots: includeSnapshots }),
          ...(declaresV2 ? { params: resolvedParams } : {})
        });
        const inputDigest = packageRunInputDigest('', release.contentDigest, assembled.assetDigests, declaresV2 ? {
          ...(selectedTask === undefined ? {} : { task: selectedTask.name }),
          params: resolvedParams,
          snapshots
        } : undefined);
        const taskId = request.body.taskId ?? `pkg-${randomUUID()}`;
        const runId = `run-${taskId}`;
        const attemptId = `attempt-${taskId}-1`;

        const effectiveManifest: PackageRunManifestSummary = {
          ...manifest,
          entry: effectiveTask.entry,
          modelRoute: effectiveTask.modelRoute,
          capabilityRefs: effectiveTask.capabilityRefs,
          ...(effectiveTask.budgets === undefined ? {} : { budgets: effectiveTask.budgets }),
        };

        const admitted = await admitPackageRun({
          tenantId: options.tenantId,
          principalRef: principal.principalId,
          taskId,
          runId,
          attemptId,
          // 无头请求传一次性键：每次请求独立准入、新 taskId 新运行；显式键的重复请求由幂等机重放/拒绝。
          requestIdempotencyKey: requestKey ?? randomUUID(),
          release: {
            releaseRef: release.releaseRef,
            releaseId: release.releaseId,
            releaseDigest: release.contentDigest,
            packageId: release.packageId,
            packageVersion: release.packageVersion,
            ownerRef: release.ownerRef,
            engineIds: release.compatibility.engineIds,
            kernelContractMajor: release.compatibility.kernelContractMajor,
          },
          manifest: effectiveManifest,
          inputDigest,
          admittedAt: now().toISOString(),
          specStore: options.specStore,
          auditOutbox,
          idempotencyStore,
        });

        const inputRef = `task-input://package/${encodeURIComponent(options.tenantId)}/${encodeURIComponent(taskId)}` as const;
        // 输出契约固化：任务声明的 schema 资产原文与产物名清单随包输入物化，供 worker 物化点校验。
        const declaredSchemaRef = selectedTask?.output.schema;
        const declaredSchemaAsset = declaredSchemaRef === undefined
          ? undefined
          : assets.find((asset) => asset.relativePath === declaredSchemaRef);
        const declaredFiles = selectedTask?.output.files ?? [];
        const declaredCapabilities = effectiveTask.capabilityRefs;
        const manifestRoute = effectiveTask.modelRoute;
        const appName = appRecord?.app.name?.trim();
        const runContract = {
          ...(selectedTask === undefined ? {} : { task: selectedTask.name }),
          ...(declaredSchemaAsset === undefined ? {} : { schema: declaredSchemaAsset.content }),
          ...(declaredFiles.length === 0 ? {} : { files: [...declaredFiles] }),
          ...(declaredCapabilities.length === 0 ? {} : { capabilityRefs: [...declaredCapabilities] }),
          ...(manifestRoute === undefined ? {} : { modelRoute: manifestRoute }),
          appId: release.packageId,
          ...(appName && appName !== release.packageId ? { appName } : {}),
          releaseVersion: release.packageVersion,
          triggerSource: 'manual' as const,
        };
        const record: TaskPackageInputRecord = {
          tenantId: options.tenantId,
          taskId,
          releaseId: release.releaseId,
          releaseDigest: release.contentDigest,
          assembledInput: assembled.text,
          assetDigests: assembled.assetDigests,
          ...(runContract === undefined ? {} : { runContract }),
          ...(resolvedRuntimeEnv === undefined ? {} : { resolvedRuntimeEnv }),
          createdAt: now().toISOString(),
        };

        // 幂等命中时不重复创建/启动 workflow，也不重写包输入；响应必须回填首次准入的
        // taskId/runId/attemptId（存于已提交的 spec），否则调用方拿到的是不存在的幻影 id。
        if (admitted.status === 'admitted') {
          await options.taskStore.writePackageInput(record);
          const baseSlice = packageRunSliceLimits(effectiveTask.budgets, effectiveTask.capabilityRefs);
          const policy = resolvedRuntimeEnv?.executionPolicy;
          const hasPolicyLimits = policy !== undefined && (policy.maxTurns !== undefined || policy.maxToolCalls !== undefined || policy.maxTokens !== undefined || policy.timeoutMs !== undefined);
          const slice = baseSlice === undefined && !hasPolicyLimits
            ? undefined
            : {
                maxTurns: Math.min(policy?.maxTurns ?? baseSlice?.maxTurns ?? 8, 64),
                maxToolCalls: Math.min(policy?.maxToolCalls ?? baseSlice?.maxToolCalls ?? 16, 64),
                maxTokens: Math.min(policy?.maxTokens ?? baseSlice?.maxTokens ?? DEFAULT_SLICE_MAX_TOKENS, MAX_SLICE_MAX_TOKENS),
                timeoutMs: Math.min(policy?.timeoutMs ?? baseSlice?.timeoutMs ?? 60_000, PACKAGE_SLICE_TIMEOUT_CAP_MS),
              };
          const authorities = buildAcpRouteAuthorities(resolvedRuntimeEnv, options.acpTaskQueues);
          await options.controller.create({ taskId, inputRef, ...(slice === undefined ? {} : { slice }) }, principal, undefined, authorities);
          const trimmedDescription = request.body.description?.trim();
          if (trimmedDescription && options.taskDescriptions?.updateTaskDescription) {
            await options.taskDescriptions.updateTaskDescription(options.tenantId, taskId, trimmedDescription);
          }
        }
        const effectiveTaskId = admitted.status === 'admitted' ? taskId : admitted.spec.taskId;
        const effectiveRunId = admitted.status === 'admitted' ? runId : admitted.spec.runId;
        const effectiveAttemptId = admitted.status === 'admitted' ? attemptId : admitted.spec.attemptId;
        const effectiveInputRef = admitted.status === 'admitted' ? inputRef
          : `task-input://package/${encodeURIComponent(options.tenantId)}/${encodeURIComponent(effectiveTaskId)}` as const;

        if (admitted.status === 'existing') reply.header('idempotent-replayed', 'true');
        return reply.code(admitted.status === 'admitted' ? 202 : 200).send({
          schemaVersion: 'PackageRunResult.v1',
          status: admitted.status,
          taskId: effectiveTaskId,
          runId: effectiveRunId,
          attemptId: effectiveAttemptId,
          releaseRef: release.releaseRef,
          releaseId: release.releaseId,
          specRef: admitted.spec.specRef,
          specDigest: admitted.spec.specDigest,
          inputRef: effectiveInputRef,
        });
      } catch (cause) {
        return mapped(reply, cause);
      }
    }
  };
  app.post<RunRoute>('/v1/releases/:releaseId/runs', { preValidation: route.preValidation }, route.handler);
  app.post<RunRoute>('/v1/instances/:instanceId/requests', { preValidation: route.preValidation }, route.handler);
}

function mapped(reply: FastifyReply, cause: unknown): FastifyReply {
  const code = cause instanceof Error ? cause.message.split(':')[0] : undefined;
  if (cause instanceof PackageSnapshotError || code === 'PACKAGE_SNAPSHOT_SOURCE_UNAVAILABLE') {
    return sendError(reply, 502, 'PACKAGE_SNAPSHOT_SOURCE_UNAVAILABLE', cause instanceof Error ? cause.message : 'Snapshot source unavailable', true);
  }
  if (code === 'RELEASE_NOT_FOUND') return sendError(reply, 404, 'RELEASE_NOT_FOUND', 'Release not found');
  if (code === 'PACKAGE_RUN_ADMISSION_IDEMPOTENCY_CONFLICT') return sendError(reply, 409, code, 'Package run idempotency conflict');
  if (code === 'ADMISSION_SPEC_COMMIT_FAILED') return sendError(reply, 409, code, 'Spec commit failed');
  if (typeof cause === 'object' && cause !== null && 'statusCode' in cause && typeof cause.statusCode === 'number') {
    return sendError(reply, cause.statusCode as number, 'PACKAGE_RUN_REJECTED', cause instanceof Error ? cause.message : 'Package run rejected');
  }
  return sendError(reply, 500, 'PACKAGE_RUN_UNAVAILABLE', cause instanceof Error ? cause.message : 'Package run unavailable', true);
}

const runFields = new Set(['task', 'params', 'taskId', 'description', 'runtimeEnv']);
function rejectedRunFields(body: unknown): string[] {
  const rejected: string[] = [];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return ['body'];
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!runFields.has(key)) rejected.push(key);
  }
  return rejected;
}

/** 包运行 slice 预算来自 manifest budgets；缺省回退 controller 默认，超时上限对齐活动 startToClose（15 分钟）。 */
const PACKAGE_SLICE_TIMEOUT_CAP_MS = 900_000;
const RUNTIME_TOOL_CAPABILITY_REFS = new Set<string>([
  'capability://net-probe-readonly/v1',
  'capability://ssh-readonly-inspect/v1',
  'capability://web-tools/v1',
]);
function packageRunSliceLimits(budgets?: PackageRunManifestSummary['budgets'], capabilityRefs?: readonly string[]) {
  const hasRuntimeCapability = (capabilityRefs ?? []).some((ref) => RUNTIME_TOOL_CAPABILITY_REFS.has(ref));
  if (budgets === undefined && !hasRuntimeCapability) return undefined;
  return {
    maxTurns: budgets?.maxTurns !== undefined ? Math.min(budgets.maxTurns, 64) : (hasRuntimeCapability ? 12 : 1),
    maxToolCalls: Math.min(budgets?.maxToolCalls ?? (hasRuntimeCapability ? 32 : 4), 64),
    // 整次运行累计 input + output 总 token 预算（默认 1M，平台上限 10M）。
    maxTokens: Math.min(budgets?.maxTokens ?? DEFAULT_SLICE_MAX_TOKENS, MAX_SLICE_MAX_TOKENS),
    timeoutMs: Math.min(budgets?.maxDurationMs ?? 10_000, PACKAGE_SLICE_TIMEOUT_CAP_MS)
  };
}
