import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Value } from 'typebox/value';
import {
  ApiScheduleDefinitionSchema,
  type ApiScheduleListResponse, type ApiScheduleSnapshot
} from '@sage/app-contracts';
import {
  mergeEffectiveTaskInputs,
  type PackageRunManifestSummary,
} from '@sage/agent-run-admission';
import {
  assertScheduleDefinition,
  scheduleDefinitionDigest,
  type ScheduleControlStore,
  type ScheduleDefinition,
  type SchedulePort,
  type ScheduleRef,
  type ScheduleSnapshot,
  type ScheduleState,
  type ScheduleTriggerEvent,
} from '@sage/platform-ports';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import type { RuntimeProfileStore, ScheduleRuntimeBindingStore } from '@sage/task-domain';
import type { AppStatusLookup } from './app-status.js';
import { parseTaskRuntimeEnvInput } from './runtime-profiles-api.js';

/**
 * /v1/schedules 与 /v1/apps/:appId/schedules：创建/列表/详情/全量更新/手动触发/暂停/恢复/删除/触发历史/声明式同步。
 * 认证由运行时注入的身份解析器负责（当前为固定开发 principal；后续接用户登录/鉴权）；
 * 所有管理操作写不可变审计；FOLLOW 绑定在控制面记录锚点 Release；next fire 由设施 adapter 提供。
 */

export interface ScheduleApiAuditPort {
  append(input: { readonly tenantId: string; readonly occurredAt: string; readonly category: 'schedule'; readonly decision: string; readonly reasonCode: string; readonly actorRef: string; readonly correlation: Readonly<Record<string, string | number>>; readonly authorityDigest: string }): Promise<void>;
}

export type ScheduleApiManifestView = Pick<PackageRunManifestSummary, 'tasks' | 'inputs'>;

export interface ScheduleApiResolvedRelease {
  readonly release: { readonly releaseRef: string; readonly releaseId: string; readonly contentDigest: string; readonly packageId: string };
  readonly manifest?: ScheduleApiManifestView;
}

export interface ScheduleApiReleaseResolver {
  resolveRelease(tenantId: string, releaseId: string): Promise<ScheduleApiResolvedRelease | undefined>;
  resolveLatestAppRelease?(tenantId: string, appId: string): Promise<ScheduleApiResolvedRelease | undefined>;
}

/**
 * 校验 Schedule invocation（task + params）是否与目标 Release 的 manifest（含子任务专属 inputs）兼容。
 * 复用于 POST /v1/schedules、PUT /v1/schedules/:id、POST /v1/apps/:appId/schedules/sync 以及发版保护闸门。
 */
export function validateScheduleBindingAgainstManifest(
  invocation: { readonly task: string; readonly params?: Readonly<Record<string, string | number>> },
  manifest?: ScheduleApiManifestView
): string[] {
  const violations: string[] = [];
  const declaredTasks = manifest?.tasks ?? [];
  const selectedTask = declaredTasks.find((task) => task.name === invocation.task);
  if (declaredTasks.length > 0 && selectedTask === undefined) {
    violations.push(`task '${invocation.task}' not declared (declared: ${declaredTasks.map((task) => task.name).join(', ') || '(none)'})`);
    return violations;
  }
  const effectiveInputs = mergeEffectiveTaskInputs(manifest?.inputs, selectedTask?.inputs);
  const providedParams = invocation.params ?? {};
  for (const key of Object.keys(providedParams)) {
    if (!effectiveInputs.some((declaration) => declaration.name === key)) {
      violations.push(`param '${key}' not declared`);
    }
  }
  for (const declaration of effectiveInputs) {
    const raw = providedParams[declaration.name];
    if (raw === undefined) {
      if (declaration.default === undefined && declaration.required) {
        violations.push(`param '${declaration.name}' is required and has no default`);
      }
      continue;
    }
    if (declaration.type === 'number' && typeof raw !== 'number') {
      violations.push(`param '${declaration.name}' must be a number`);
    } else if (declaration.type === 'string' && typeof raw !== 'string') {
      violations.push(`param '${declaration.name}' must be a string`);
    } else if (declaration.type === 'enum' && !(declaration.enum ?? []).includes(raw)) {
      violations.push(`param '${declaration.name}' must be one of: ${(declaration.enum ?? []).map((v) => String(v)).join(', ')}`);
    }
  }
  return violations;
}

export interface SchedulesPrincipalAuthenticator {
  authenticateRequest(request: FastifyRequest): Promise<AuthenticatedPrincipal | undefined> | AuthenticatedPrincipal | undefined;
}

export interface ScheduleBudgetAccountPort {
  upsertScheduleAccount(input: {
    readonly tenantId: string;
    readonly scheduleId: string;
    readonly limits: Readonly<Record<string, number>>;
    readonly windowMs?: number;
  }): Promise<'stored' | 'existing'>;
}

export interface RegisterSchedulesRoutesOptions {
  readonly tenantId: string;
  readonly store: ScheduleControlStore;
  readonly adapter: SchedulePort;
  readonly releaseResolver: ScheduleApiReleaseResolver;
  /** App 准入：锚点 Release 所属 App 软删/缺失时拒绝创建调度。 */
  readonly appStatus?: AppStatusLookup;
  /** 运行时注入的身份解析器；当前为固定开发 principal，后续换成用户登录/鉴权。 */
  readonly authenticator: SchedulesPrincipalAuthenticator;
  readonly audit: ScheduleApiAuditPort;
  /** 创建成功后开通 schedule 预算账户；缺省时跳过（单测可用；本地/生产运行时必注入）。 */
  readonly scheduleAccounts?: ScheduleBudgetAccountPort;
  readonly scheduleBindings?: ScheduleRuntimeBindingStore;
  readonly runtimeProfiles?: Pick<RuntimeProfileStore, 'getRuntimeProfile'>;
  readonly now?: () => Date;
}

function budgetLimitsOf(definition: { readonly budget: { readonly limits: readonly { readonly dimension: string; readonly limit: number }[]; readonly windowMs?: number } }): {
  readonly limits: Readonly<Record<string, number>>;
  readonly windowMs?: number;
} {
  const limits: Record<string, number> = {};
  for (const item of definition.budget.limits) limits[item.dimension] = item.limit;
  return {
    limits,
    ...(definition.budget.windowMs === undefined ? {} : { windowMs: definition.budget.windowMs })
  };
}

function sendError(reply: FastifyReply, status: number, code: string, message: string, retryable = false): FastifyReply {
  return reply.code(status).send({ error: { code, message, retryable } });
}

const toApiSnapshot = async (snapshot: ScheduleSnapshot, adapter: SchedulePort): Promise<ApiScheduleSnapshot> => {
  const ref = { tenantId: snapshot.definition.tenantId, scheduleId: snapshot.definition.scheduleId };
  const nextFire = await adapter.nextFireAtMs?.(ref).catch(() => undefined);
  return {
    schemaVersion: '1', definition: snapshot.definition, revision: snapshot.revision, state: snapshot.state,
    contentDigest: snapshot.contentDigest, createdAtMs: snapshot.createdAtMs, updatedAtMs: snapshot.updatedAtMs,
    ...(snapshot.state === 'ACTIVE' && nextFire !== undefined ? { nextFireAtMs: nextFire } : {}),
    ...(snapshot.appId === undefined ? {} : { appId: snapshot.appId }),
    ...(snapshot.managedByApp === undefined ? {} : { managedByApp: snapshot.managedByApp }),
  };
};

const UPDATE_ALLOWED_FIELDS = new Set([
  'displayName',
  'trigger',
  'invocation',
  'params',
  'overlapPolicy',
  'misfirePolicy',
  'releaseBinding',
  'releaseId',
  'targetConstraints',
  'budget',
  'preflight',
  'runtimeEnv',
]);

const DEFINITION_UPDATE_FIELDS = new Set([
  'displayName',
  'trigger',
  'invocation',
  'params',
  'overlapPolicy',
  'misfirePolicy',
  'releaseBinding',
  'targetConstraints',
  'budget',
  'preflight',
]);

const ALLOWED_ENVIRONMENTS = new Set(['local', 'development', 'staging', 'production'] as const);

function diffDefinitionFields(prev: ScheduleDefinition, next: ScheduleDefinition): string[] {
  const changed: string[] = [];
  if ((prev.displayName ?? '') !== (next.displayName ?? '')) changed.push('displayName');
  if (JSON.stringify(prev.trigger) !== JSON.stringify(next.trigger)) changed.push('trigger');
  if (prev.overlapPolicy !== next.overlapPolicy) changed.push('overlapPolicy');
  if (prev.misfirePolicy !== next.misfirePolicy) changed.push('misfirePolicy');
  if (JSON.stringify(prev.budget) !== JSON.stringify(next.budget)) changed.push('budget');
  if (JSON.stringify(prev.invocation) !== JSON.stringify(next.invocation)) changed.push('invocation');
  if (JSON.stringify(prev.preflight ?? null) !== JSON.stringify(next.preflight ?? null)) changed.push('preflight');
  if (JSON.stringify(prev.releaseBinding) !== JSON.stringify(next.releaseBinding)) changed.push('releaseBinding');
  if (JSON.stringify(prev.targetConstraints) !== JSON.stringify(next.targetConstraints)) changed.push('targetConstraints');
  return changed;
}

export function registerSchedulesRoutes(app: FastifyInstance, options: RegisterSchedulesRoutesOptions): void {
  const now = options.now ?? (() => new Date());
  const audit = async (principal: AuthenticatedPrincipal, decision: string, reasonCode: string, correlation: Record<string, string | number>, authorityDigest: string): Promise<void> => {
    await options.audit.append({ tenantId: principal.tenantId, occurredAt: now().toISOString(), category: 'schedule', decision, reasonCode, actorRef: principal.principalId, correlation, authorityDigest });
  };

  const principalFor = async (request: FastifyRequest): Promise<AuthenticatedPrincipal | undefined> => {
    return options.authenticator.authenticateRequest(request);
  };

  app.post<{ Body: unknown }>('/v1/schedules', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const body = request.body as Record<string, unknown> | null;
    const definition = (body ?? {})['definition'];
    const releaseId = (body ?? {})['releaseId'];
    const rawRuntimeEnv = (body ?? {})['runtimeEnv'];
    let parsedRuntimeEnv: ReturnType<typeof parseTaskRuntimeEnvInput>['value'];
    if (rawRuntimeEnv !== undefined) {
      const parsed = parseTaskRuntimeEnvInput(rawRuntimeEnv);
      if (parsed.error) return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', `runtimeEnv invalid: ${parsed.error}`);
      parsedRuntimeEnv = parsed.value;
      if (parsedRuntimeEnv?.profileId && options.runtimeProfiles) {
        const prof = await options.runtimeProfiles.getRuntimeProfile(options.tenantId, parsedRuntimeEnv.profileId);
        if (!prof) return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', `Runtime profile '${parsedRuntimeEnv.profileId}' was not found`);
      }
    }
    if (!Value.Check(ApiScheduleDefinitionSchema, definition)) return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'Schedule definition failed canonical validation');
    if (typeof releaseId !== 'string' || releaseId.length === 0) return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'releaseId (binding anchor) is required');
    if (definition.tenantId !== options.tenantId || principal.tenantId !== options.tenantId) return sendError(reply, 403, 'SCHEDULE_FORBIDDEN', 'Schedule tenant mismatch');
    try {
      assertScheduleDefinition(definition);
    } catch (cause) {
      return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', cause instanceof Error ? cause.message : 'invalid schedule definition');
    }
    // 创建时绑定校验：按当时 Release 校验 task 存在与 params 合法（spec: ai-app-schedule-plane）。
    const resolved = await options.releaseResolver.resolveRelease(options.tenantId, releaseId);
    if (resolved === undefined) return sendError(reply, 404, 'SCHEDULE_VALIDATION_FAILED', `Anchor release ${releaseId} not found`);
    if (options.appStatus !== undefined && options.appStatus.getApp(options.tenantId, resolved.release.packageId) === undefined) {
      return sendError(reply, 400, 'SCHEDULE_VALIDATION_FAILED', `Anchor release ${releaseId} belongs to a deleted app`);
    }
    const violations = validateScheduleBindingAgainstManifest(definition.invocation, resolved.manifest);
    if (violations.length > 0) {
      await audit(principal, 'DENY', 'SCHEDULE_VALIDATION_FAILED', { schedule_id: definition.scheduleId }, scheduleDefinitionDigest(definition));
      return sendError(reply, 400, 'SCHEDULE_VALIDATION_FAILED', `Binding validation failed: ${violations.join('; ')}`);
    }
    const fixedDigest = definition.releaseBinding.strategy === 'FIXED' ? definition.releaseBinding.contentDigest : undefined;
    if (fixedDigest !== undefined && fixedDigest !== resolved.release.contentDigest) {
      return sendError(reply, 400, 'SCHEDULE_VALIDATION_FAILED', `FIXED binding digest does not match anchor release ${releaseId} (${resolved.release.contentDigest})`);
    }
    let facilitySnapshot: ScheduleSnapshot;
    try {
      facilitySnapshot = await options.adapter.create(definition);
    } catch (cause) {
      const code = cause instanceof Error ? cause.message.split(':')[0]! : 'SCHEDULE_UNAVAILABLE';
      const status = code === 'SCHEDULE_ALREADY_EXISTS' ? 409 : 502;
      return sendError(reply, status, code, cause instanceof Error ? cause.message.slice(0, 512) : 'schedule facility unavailable', status === 502);
    }
    // 账本先于控制面记录：失败只撤设施，不留下 DELETED tombstone 占住 scheduleId。
    if (options.scheduleAccounts !== undefined) {
      try {
        const budget = budgetLimitsOf(definition);
        await options.scheduleAccounts.upsertScheduleAccount({
          tenantId: options.tenantId,
          scheduleId: definition.scheduleId,
          limits: budget.limits,
          ...(budget.windowMs === undefined ? {} : { windowMs: budget.windowMs })
        });
      } catch (cause) {
        await options.adapter.remove({ tenantId: options.tenantId, scheduleId: definition.scheduleId }).catch(() => undefined);
        return sendError(
          reply,
          502,
          'SCHEDULE_BUDGET_ACCOUNT_UNAVAILABLE',
          cause instanceof Error ? cause.message.slice(0, 512) : 'failed to provision schedule budget account',
          true
        );
      }
    }
    const enrichedSnapshot: ScheduleSnapshot = {
      ...facilitySnapshot,
      appId: resolved.release.packageId,
      managedByApp: false,
    };
    const stored = await options.store.putRecord({
      snapshot: enrichedSnapshot,
      followAnchorReleaseId: releaseId,
      appId: resolved.release.packageId,
      managedByApp: false,
    });
    if (stored === 'existing') {
      await options.adapter.remove({ tenantId: options.tenantId, scheduleId: definition.scheduleId }).catch(() => undefined);
      return sendError(reply, 409, 'SCHEDULE_ALREADY_EXISTS', `Schedule ${definition.scheduleId} already exists`);
    }
    if (parsedRuntimeEnv !== undefined && options.scheduleBindings !== undefined) {
      await options.scheduleBindings.upsertScheduleRuntimeBinding(
        options.tenantId,
        definition.scheduleId,
        {
          ...(parsedRuntimeEnv.profileId === undefined ? {} : { profileId: parsedRuntimeEnv.profileId }),
          override: parsedRuntimeEnv,
          updatedBy: principal.principalId,
        },
        now().toISOString()
      );
    }
    await audit(principal, 'CREATED', 'SCHEDULE_CREATED', { schedule_id: definition.scheduleId, app_id: resolved.release.packageId, release_id: releaseId, strategy: definition.releaseBinding.strategy }, enrichedSnapshot.contentDigest);
    const response = await toApiSnapshot(enrichedSnapshot, options.adapter);
    return reply.code(201).send(response);
  });

  app.get<{ Querystring: { appId?: string; task?: string; state?: string } }>('/v1/schedules', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const rawState = request.query.state;
    let stateFilter: ScheduleState | undefined;
    if (rawState !== undefined && rawState !== '') {
      if (rawState !== 'ACTIVE' && rawState !== 'PAUSED') {
        return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', "state filter must be 'ACTIVE' or 'PAUSED'");
      }
      stateFilter = rawState;
    }
    const appIdFilter = typeof request.query.appId === 'string' && request.query.appId.trim() !== '' ? request.query.appId.trim() : undefined;
    const taskFilter = typeof request.query.task === 'string' && request.query.task.trim() !== '' ? request.query.task.trim() : undefined;
    const records = await options.store.listRecords(options.tenantId, {
      ...(stateFilter === undefined ? {} : { state: stateFilter }),
      ...(appIdFilter === undefined ? {} : { appId: appIdFilter }),
      ...(taskFilter === undefined ? {} : { task: taskFilter }),
      limit: 200,
    });
    const schedules = await Promise.all(
      records.filter(record => record.state !== 'DELETED').map(record => toApiSnapshot(record, options.adapter))
    );
    const response: ApiScheduleListResponse = { schemaVersion: 'ScheduleListResult.v1', schedules };
    return reply.code(200).send(response);
  });

  app.get<{ Params: { appId: string } }>('/v1/apps/:appId/schedules', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const { appId } = request.params;
    if (options.appStatus !== undefined && options.appStatus.getApp(options.tenantId, appId) === undefined) {
      return sendError(reply, 404, 'APP_NOT_FOUND', `App '${appId}' not found`);
    }
    const records = await options.store.listRecords(options.tenantId, { appId, limit: 200 });
    const activeRecords = records.filter(record => record.state !== 'DELETED');
    const schedules = await Promise.all(
      activeRecords.map(async (record) => {
        const snap = await toApiSnapshot(record, options.adapter);
        const recent: readonly ScheduleTriggerEvent[] = await options.store
          .listTriggerEvents({ tenantId: options.tenantId, scheduleId: record.definition.scheduleId }, { limit: 1 })
          .catch(() => []);
        const latestTrigger = recent[0];
        return {
          ...snap,
          ...(latestTrigger === undefined ? {} : { latestTrigger }),
        };
      })
    );
    return reply.code(200).send({ schemaVersion: 'AppScheduleListResult.v1', appId, schedules });
  });

  app.post<{ Params: { appId: string }; Body: unknown }>('/v1/apps/:appId/schedules/sync', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const { appId } = request.params;
    if (options.appStatus !== undefined && options.appStatus.getApp(options.tenantId, appId) === undefined) {
      return sendError(reply, 404, 'APP_NOT_FOUND', `App '${appId}' not found`);
    }
    const rawBody = request.body === undefined || request.body === null ? {} : request.body;
    if (typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'body must be an object');
    }
    const body = rawBody as Record<string, unknown>;
    const dryRun = body['dryRun'] === undefined ? true : body['dryRun'];
    if (typeof dryRun !== 'boolean') {
      return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'dryRun must be a boolean');
    }
    const explicitReleaseId = typeof body['releaseId'] === 'string' && body['releaseId'].trim() !== '' ? body['releaseId'].trim() : undefined;
    let allowedEnvironments: Array<'local' | 'development' | 'staging' | 'production'> = ['local'];
    if (body['allowedEnvironments'] !== undefined) {
      if (!Array.isArray(body['allowedEnvironments']) || body['allowedEnvironments'].length === 0) {
        return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'allowedEnvironments must be a non-empty array');
      }
      const parsedEnvs: Array<'local' | 'development' | 'staging' | 'production'> = [];
      for (const env of body['allowedEnvironments']) {
        if (typeof env !== 'string' || !ALLOWED_ENVIRONMENTS.has(env as 'local')) {
          return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', `invalid environment '${String(env)}'`);
        }
        parsedEnvs.push(env as 'local' | 'development' | 'staging' | 'production');
      }
      allowedEnvironments = parsedEnvs;
    }

    const resolved = explicitReleaseId !== undefined
      ? await options.releaseResolver.resolveRelease(options.tenantId, explicitReleaseId)
      : (options.releaseResolver.resolveLatestAppRelease ? await options.releaseResolver.resolveLatestAppRelease(options.tenantId, appId) : undefined);
    if (resolved === undefined || resolved.release.packageId !== appId) {
      return sendError(reply, 404, 'RELEASE_NOT_FOUND', `No release found for app '${appId}'`);
    }

    const blueprints = (resolved.manifest?.tasks ?? [])
      .filter((task) => task.defaultSchedule !== undefined)
      .map((task) => ({ task, blueprint: task.defaultSchedule! }));

    const createPlan: Array<{ readonly scheduleId: string; readonly task: string; readonly initialState: 'ACTIVE' | 'PAUSED'; readonly definition: ScheduleDefinition }> = [];
    const updatePlan: Array<{ readonly scheduleId: string; readonly task: string; readonly changedFields: readonly string[]; readonly existing: ScheduleSnapshot; readonly definition: ScheduleDefinition }> = [];
    const unchanged: Array<{ readonly scheduleId: string; readonly task: string }> = [];
    const unmanaged: Array<{ readonly scheduleId: string; readonly task: string; readonly reason: string }> = [];
    const conflicts: Array<{ readonly scheduleId: string; readonly task: string; readonly reason: string }> = [];

    for (const { task, blueprint } of blueprints) {
      const desiredDef: ScheduleDefinition = {
        schemaVersion: '1',
        scheduleId: blueprint.scheduleId,
        tenantId: options.tenantId,
        ...(blueprint.displayName === undefined ? {} : { displayName: blueprint.displayName }),
        trigger: blueprint.trigger,
        overlapPolicy: blueprint.overlapPolicy,
        misfirePolicy: blueprint.misfirePolicy,
        releaseBinding: { strategy: 'FOLLOW' },
        targetConstraints: { allowedEnvironments },
        budget: {
          limits: [{ dimension: 'runs', limit: blueprint.budgetRunsPerDay }],
          windowMs: 86_400_000,
        },
        invocation: {
          task: task.name,
          ...(blueprint.params === undefined ? {} : { params: { ...blueprint.params } }),
        },
        ...(blueprint.preflight === undefined
          ? {}
          : {
              preflight: {
                kind: 'http-json' as const,
                url: blueprint.preflight.url,
                method: blueprint.preflight.method,
                ...(blueprint.preflight.headers === undefined ? {} : { headers: { ...blueprint.preflight.headers } }),
                timeoutMs: blueprint.preflight.timeoutMs,
                jsonPath: blueprint.preflight.jsonPath,
                ...(blueprint.preflight.equals === undefined ? {} : { equals: blueprint.preflight.equals }),
                ...(blueprint.preflight.in === undefined ? {} : { in: [...blueprint.preflight.in] }),
                onError: blueprint.preflight.onError,
              },
            }),
      };
      try {
        assertScheduleDefinition(desiredDef);
      } catch (cause) {
        conflicts.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          reason: cause instanceof Error ? cause.message : 'invalid blueprint schedule definition',
        });
        continue;
      }
      const paramViolations = validateScheduleBindingAgainstManifest(desiredDef.invocation, resolved.manifest);
      if (paramViolations.length > 0) {
        conflicts.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          reason: paramViolations.join('; '),
        });
        continue;
      }
      const existing = await options.store.getRecord({ tenantId: options.tenantId, scheduleId: blueprint.scheduleId });
      if (existing === undefined) {
        createPlan.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          initialState: blueprint.enabled ? 'ACTIVE' : 'PAUSED',
          definition: desiredDef,
        });
        continue;
      }
      if (existing.state === 'DELETED') {
        conflicts.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          reason: 'scheduleId already exists as a DELETED tombstone',
        });
        continue;
      }
      if (existing.appId !== undefined && existing.appId !== appId) {
        conflicts.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          reason: `scheduleId belongs to another app '${existing.appId}'`,
        });
        continue;
      }
      if (existing.managedByApp !== true) {
        unmanaged.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          reason: 'existing schedule is manually managed (managedByApp=false)',
        });
        continue;
      }
      const desiredDigest = scheduleDefinitionDigest(desiredDef);
      if (existing.contentDigest === desiredDigest) {
        unchanged.push({ scheduleId: blueprint.scheduleId, task: task.name });
      } else {
        updatePlan.push({
          scheduleId: blueprint.scheduleId,
          task: task.name,
          changedFields: diffDefinitionFields(existing.definition, desiredDef),
          existing,
          definition: desiredDef,
        });
      }
    }

    if (dryRun) {
      return reply.code(200).send({
        schemaVersion: 'AppScheduleSyncResult.v1',
        appId,
        releaseId: resolved.release.releaseId,
        dryRun: true,
        create: createPlan.map((item) => ({ scheduleId: item.scheduleId, task: item.task, initialState: item.initialState, definition: item.definition })),
        update: updatePlan.map((item) => ({ scheduleId: item.scheduleId, task: item.task, changedFields: item.changedFields, definition: item.definition })),
        unchanged,
        unmanaged,
        conflicts,
      });
    }

    const appliedCreated: string[] = [];
    const appliedUpdated: string[] = [];
    for (const item of createPlan) {
      let createdSnap = await options.adapter.create(item.definition);
      if (options.scheduleAccounts !== undefined) {
        const budget = budgetLimitsOf(item.definition);
        try {
          await options.scheduleAccounts.upsertScheduleAccount({
            tenantId: options.tenantId,
            scheduleId: item.scheduleId,
            limits: budget.limits,
            ...(budget.windowMs === undefined ? {} : { windowMs: budget.windowMs }),
          });
        } catch (cause) {
          await options.adapter.remove({ tenantId: options.tenantId, scheduleId: item.scheduleId }).catch(() => undefined);
          return sendError(reply, 502, 'SCHEDULE_BUDGET_ACCOUNT_UNAVAILABLE', cause instanceof Error ? cause.message.slice(0, 512) : 'budget account error', true);
        }
      }
      if (item.initialState === 'PAUSED') {
        createdSnap = await options.adapter.pause({ tenantId: options.tenantId, scheduleId: item.scheduleId });
      }
      const toStore: ScheduleSnapshot = {
        ...createdSnap,
        revision: 1,
        state: item.initialState,
        contentDigest: scheduleDefinitionDigest(item.definition),
        appId,
        managedByApp: true,
      };
      const stored = await options.store.putRecord({
        snapshot: toStore,
        followAnchorReleaseId: resolved.release.releaseId,
        appId,
        managedByApp: true,
      });
      if (stored === 'existing') {
        await options.adapter.remove({ tenantId: options.tenantId, scheduleId: item.scheduleId }).catch(() => undefined);
        conflicts.push({ scheduleId: item.scheduleId, task: item.task, reason: 'concurrent create conflict' });
        continue;
      }
      await audit(principal, 'CREATED', 'SCHEDULE_SYNC_CREATED', { schedule_id: item.scheduleId, app_id: appId, release_id: resolved.release.releaseId }, toStore.contentDigest);
      appliedCreated.push(item.scheduleId);
    }

    for (const item of updatePlan) {
      await options.adapter.update(item.definition, item.existing.revision);
      if (options.scheduleAccounts !== undefined && item.changedFields.includes('budget')) {
        const budget = budgetLimitsOf(item.definition);
        await options.scheduleAccounts.upsertScheduleAccount({
          tenantId: options.tenantId,
          scheduleId: item.scheduleId,
          limits: budget.limits,
          ...(budget.windowMs === undefined ? {} : { windowMs: budget.windowMs }),
        });
      }
      const nextSnap: ScheduleSnapshot = {
        ...item.existing,
        definition: item.definition,
        revision: item.existing.revision + 1,
        contentDigest: scheduleDefinitionDigest(item.definition),
        updatedAtMs: now().getTime(),
        appId,
        managedByApp: true,
      };
      await options.store.replaceRecord(nextSnap, {
        followAnchorReleaseId: resolved.release.releaseId,
        appId,
        managedByApp: true,
      });
      await audit(principal, 'UPDATED', 'SCHEDULE_SYNC_UPDATED', { schedule_id: item.scheduleId, app_id: appId, release_id: resolved.release.releaseId }, nextSnap.contentDigest);
      appliedUpdated.push(item.scheduleId);
    }

    return reply.code(200).send({
      schemaVersion: 'AppScheduleSyncResult.v1',
      appId,
      releaseId: resolved.release.releaseId,
      dryRun: false,
      create: createPlan.map((item) => ({ scheduleId: item.scheduleId, task: item.task, initialState: item.initialState })),
      update: updatePlan.map((item) => ({ scheduleId: item.scheduleId, task: item.task, changedFields: item.changedFields })),
      unchanged,
      unmanaged,
      conflicts,
      applied: { created: appliedCreated, updated: appliedUpdated },
    });
  });

  app.get<{ Params: { scheduleId: string } }>('/v1/schedules/:scheduleId', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const record = await options.store.getRecord({ tenantId: options.tenantId, scheduleId: request.params.scheduleId });
    if (record === undefined || record.state === 'DELETED') return sendError(reply, 404, 'SCHEDULE_NOT_FOUND', `Schedule ${request.params.scheduleId} not found`);
    return reply.code(200).send(await toApiSnapshot(record, options.adapter));
  });

  app.get<{ Params: { scheduleId: string }; Querystring: { limit?: string } }>('/v1/schedules/:scheduleId/triggers', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const limit = Math.min(Math.max(Number(request.query.limit ?? 50) || 50, 1), 200);
    const ref: ScheduleRef = { tenantId: options.tenantId, scheduleId: request.params.scheduleId };
    const events = await options.store.listTriggerEvents(ref, { limit });
    return reply.code(200).send({ schemaVersion: 'ScheduleTriggerHistory.v1', scheduleId: ref.scheduleId, events });
  });

  app.post<{ Params: { scheduleId: string } }>('/v1/schedules/:scheduleId/trigger', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const ref: ScheduleRef = { tenantId: options.tenantId, scheduleId: request.params.scheduleId };
    const record = await options.store.getRecord(ref);
    if (record === undefined || record.state === 'DELETED') return sendError(reply, 404, 'SCHEDULE_NOT_FOUND', `Schedule ${ref.scheduleId} not found`);
    if (record.state === 'PAUSED') {
      return sendError(reply, 409, 'SCHEDULE_PAUSED', `Schedule ${ref.scheduleId} is paused; resume before manual trigger`);
    }
    if (options.adapter.trigger === undefined) {
      return sendError(reply, 501, 'SCHEDULE_UNAVAILABLE', 'Schedule facility does not support manual trigger');
    }
    try {
      await options.adapter.trigger(ref);
    } catch (cause) {
      const code = cause instanceof Error ? cause.message.split(':')[0]! : 'SCHEDULE_UNAVAILABLE';
      const status = code === 'SCHEDULE_NOT_FOUND' ? 404 : 502;
      return sendError(reply, status, code, cause instanceof Error ? cause.message.slice(0, 512) : 'schedule facility unavailable', status === 502);
    }
    await audit(principal, 'TRIGGERED', 'SCHEDULE_MANUAL_TRIGGERED', { schedule_id: ref.scheduleId }, record.contentDigest);
    return reply.code(202).send({
      schemaVersion: 'ScheduleTriggerResult.v1',
      scheduleId: ref.scheduleId,
      status: 'triggered',
      triggeredAt: now().toISOString(),
    });
  });

  app.post<{ Params: { scheduleId: string; action: string } }>('/v1/schedules/:scheduleId/:action', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const action = request.params.action;
    if (action !== 'pause' && action !== 'resume') return sendError(reply, 404, 'SCHEDULE_NOT_FOUND', `Unknown schedule action ${action}`);
    const ref: ScheduleRef = { tenantId: options.tenantId, scheduleId: request.params.scheduleId };
    const record = await options.store.getRecord(ref);
    if (record === undefined) return sendError(reply, 404, 'SCHEDULE_NOT_FOUND', `Schedule ${ref.scheduleId} not found`);
    let facilitySnapshot: ScheduleSnapshot;
    try {
      facilitySnapshot = action === 'pause' ? await options.adapter.pause(ref) : await options.adapter.resume(ref);
    } catch (cause) {
      const code = cause instanceof Error ? cause.message.split(':')[0]! : 'SCHEDULE_UNAVAILABLE';
      return sendError(reply, 502, code, cause instanceof Error ? cause.message.slice(0, 512) : 'schedule facility unavailable', true);
    }
    // 控制面 revision 权威：任何状态转换都递增（设施镜像不承载 revision 语义）；保留 appId/managedByApp 元数据。
    const snapshot: ScheduleSnapshot = {
      ...facilitySnapshot,
      revision: record.revision + 1,
      contentDigest: facilitySnapshot.contentDigest,
      updatedAtMs: now().getTime(),
      ...(record.appId === undefined ? {} : { appId: record.appId }),
      ...(record.managedByApp === undefined ? {} : { managedByApp: record.managedByApp }),
    };
    await options.store.replaceRecord(snapshot);
    await audit(principal, action === 'pause' ? 'PAUSED' : 'RESUMED', `SCHEDULE_${action.toUpperCase()}`, { schedule_id: ref.scheduleId }, snapshot.contentDigest);
    return reply.code(200).send(await toApiSnapshot(snapshot, options.adapter));
  });

  app.delete<{ Params: { scheduleId: string } }>('/v1/schedules/:scheduleId', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const ref: ScheduleRef = { tenantId: options.tenantId, scheduleId: request.params.scheduleId };
    const record = await options.store.getRecord(ref);
    if (record === undefined || record.state === 'DELETED') return sendError(reply, 404, 'SCHEDULE_NOT_FOUND', `Schedule ${ref.scheduleId} not found`);
    await options.adapter.remove(ref);
    const deleted: ScheduleSnapshot = { ...record, state: 'DELETED', revision: record.revision + 1, updatedAtMs: now().getTime() };
    await options.store.replaceRecord(deleted);
    await audit(principal, 'DELETED', 'SCHEDULE_DELETED', { schedule_id: ref.scheduleId }, deleted.contentDigest);
    return reply.code(200).send(await toApiSnapshot(deleted, options.adapter));
  });

  app.put<{ Params: { scheduleId: string }; Body: unknown }>('/v1/schedules/:scheduleId', async (request, reply) => {
    const principal = await principalFor(request);
    if (principal === undefined) return sendError(reply, 401, 'SCHEDULE_AUTHENTICATION_REQUIRED', 'Schedule API requires an authenticated principal');
    const ref: ScheduleRef = { tenantId: options.tenantId, scheduleId: request.params.scheduleId };
    const record = await options.store.getRecord(ref);
    if (record === undefined || record.state === 'DELETED') return sendError(reply, 404, 'SCHEDULE_NOT_FOUND', `Schedule ${ref.scheduleId} not found`);
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'body must be an object');
    }
    for (const key of Object.keys(body)) {
      if (!UPDATE_ALLOWED_FIELDS.has(key)) {
        return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', `unsupported field '${key}'`);
      }
    }

    let currentRecord = record;
    const touchesDefinition = Object.keys(body).some((key) => DEFINITION_UPDATE_FIELDS.has(key));

    if (touchesDefinition) {
      const prevDef = currentRecord.definition;
      let nextDisplayName: string | undefined = prevDef.displayName;
      if ('displayName' in body) {
        if (body['displayName'] === null || body['displayName'] === '') {
          nextDisplayName = undefined;
        } else if (typeof body['displayName'] === 'string') {
          const trimmed = body['displayName'].trim();
          nextDisplayName = trimmed.length === 0 ? undefined : trimmed;
        } else {
          return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'displayName must be a string or null');
        }
      }

      let nextInvocation = prevDef.invocation;
      if ('invocation' in body) {
        const rawInv = body['invocation'];
        if (!rawInv || typeof rawInv !== 'object' || Array.isArray(rawInv)) {
          return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'invocation must be an object');
        }
        const inv = rawInv as Record<string, unknown>;
        nextInvocation = {
          task: inv['task'] === undefined ? prevDef.invocation.task : (inv['task'] as string),
          ...(inv['params'] === undefined
            ? (prevDef.invocation.params === undefined ? {} : { params: prevDef.invocation.params })
            : { params: inv['params'] as Record<string, string | number> }),
        };
      }
      if ('params' in body) {
        const rawParams = body['params'];
        if (rawParams === null) {
          nextInvocation = { task: nextInvocation.task };
        } else if (!rawParams || typeof rawParams !== 'object' || Array.isArray(rawParams)) {
          return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'params must be a string/number map');
        } else {
          const clean: Record<string, string | number> = {};
          for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
            if (typeof v !== 'string' && typeof v !== 'number') {
              return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', `params.${k} must be a string or number`);
            }
            clean[k] = v;
          }
          nextInvocation = { task: nextInvocation.task, params: clean };
        }
      }

      let nextPreflight = prevDef.preflight;
      if ('preflight' in body) {
        nextPreflight = body['preflight'] === null ? undefined : (body['preflight'] as ScheduleDefinition['preflight']);
      }

      const nextDef: ScheduleDefinition = {
        schemaVersion: '1',
        scheduleId: prevDef.scheduleId,
        tenantId: prevDef.tenantId,
        ...(nextDisplayName === undefined ? {} : { displayName: nextDisplayName }),
        trigger: ('trigger' in body ? body['trigger'] : prevDef.trigger) as ScheduleDefinition['trigger'],
        overlapPolicy: ('overlapPolicy' in body ? body['overlapPolicy'] : prevDef.overlapPolicy) as ScheduleDefinition['overlapPolicy'],
        misfirePolicy: ('misfirePolicy' in body ? body['misfirePolicy'] : prevDef.misfirePolicy) as ScheduleDefinition['misfirePolicy'],
        releaseBinding: ('releaseBinding' in body ? body['releaseBinding'] : prevDef.releaseBinding) as ScheduleDefinition['releaseBinding'],
        targetConstraints: ('targetConstraints' in body ? body['targetConstraints'] : prevDef.targetConstraints) as ScheduleDefinition['targetConstraints'],
        budget: ('budget' in body ? body['budget'] : prevDef.budget) as ScheduleDefinition['budget'],
        invocation: nextInvocation,
        ...(nextPreflight === undefined ? {} : { preflight: nextPreflight }),
      };

      if (!Value.Check(ApiScheduleDefinitionSchema, nextDef)) {
        return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', 'Updated schedule definition failed canonical validation');
      }
      try {
        assertScheduleDefinition(nextDef);
      } catch (cause) {
        return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', cause instanceof Error ? cause.message : 'invalid schedule definition');
      }

      // 解析目标 Release 并重验 task + params 兼容性。
      const explicitReleaseId = typeof body['releaseId'] === 'string' && body['releaseId'].trim() !== '' ? body['releaseId'].trim() : undefined;
      let targetRelease: ScheduleApiResolvedRelease | undefined;
      let nextFollowAnchor: string | undefined;
      if (nextDef.releaseBinding.strategy === 'FIXED') {
        targetRelease = await options.releaseResolver.resolveRelease(options.tenantId, nextDef.releaseBinding.releaseId);
        if (targetRelease === undefined) {
          return sendError(reply, 404, 'SCHEDULE_VALIDATION_FAILED', `Target release ${nextDef.releaseBinding.releaseId} not found`);
        }
        if (nextDef.releaseBinding.contentDigest !== targetRelease.release.contentDigest) {
          return sendError(reply, 400, 'SCHEDULE_VALIDATION_FAILED', `FIXED binding digest does not match target release ${nextDef.releaseBinding.releaseId}`);
        }
        nextFollowAnchor = targetRelease.release.releaseId;
      } else {
        const anchorId = explicitReleaseId ?? (await options.store.getFollowAnchor(ref));
        if (currentRecord.appId !== undefined && options.releaseResolver.resolveLatestAppRelease !== undefined) {
          targetRelease = await options.releaseResolver.resolveLatestAppRelease(options.tenantId, currentRecord.appId);
        }
        if (targetRelease === undefined && anchorId !== undefined) {
          targetRelease = await options.releaseResolver.resolveRelease(options.tenantId, anchorId);
        }
        if (targetRelease === undefined) {
          return sendError(reply, 404, 'SCHEDULE_VALIDATION_FAILED', 'Unable to resolve target release for FOLLOW schedule');
        }
        nextFollowAnchor = explicitReleaseId ?? anchorId ?? targetRelease.release.releaseId;
      }
      if (options.appStatus !== undefined && options.appStatus.getApp(options.tenantId, targetRelease.release.packageId) === undefined) {
        return sendError(reply, 400, 'SCHEDULE_VALIDATION_FAILED', `Target release belongs to a deleted app '${targetRelease.release.packageId}'`);
      }
      const updateViolations = validateScheduleBindingAgainstManifest(nextDef.invocation, targetRelease.manifest);
      if (updateViolations.length > 0) {
        await audit(principal, 'DENY', 'SCHEDULE_VALIDATION_FAILED', { schedule_id: ref.scheduleId }, scheduleDefinitionDigest(nextDef));
        return sendError(reply, 400, 'SCHEDULE_VALIDATION_FAILED', `Binding validation failed: ${updateViolations.join('; ')}`);
      }

      const nextDigest = scheduleDefinitionDigest(nextDef);
      const budgetChanged = JSON.stringify(prevDef.budget) !== JSON.stringify(nextDef.budget);
      try {
        await options.adapter.update(nextDef, currentRecord.revision);
      } catch (cause) {
        const code = cause instanceof Error ? cause.message.split(':')[0]! : 'SCHEDULE_UNAVAILABLE';
        const status = code === 'SCHEDULE_NOT_FOUND' ? 404 : code === 'SCHEDULE_REVISION_CONFLICT' ? 409 : 502;
        return sendError(reply, status, code, cause instanceof Error ? cause.message.slice(0, 512) : 'schedule facility unavailable', status === 502);
      }
      if (budgetChanged && options.scheduleAccounts !== undefined) {
        const budget = budgetLimitsOf(nextDef);
        try {
          await options.scheduleAccounts.upsertScheduleAccount({
            tenantId: options.tenantId,
            scheduleId: ref.scheduleId,
            limits: budget.limits,
            ...(budget.windowMs === undefined ? {} : { windowMs: budget.windowMs }),
          });
        } catch (cause) {
          return sendError(reply, 502, 'SCHEDULE_BUDGET_ACCOUNT_UNAVAILABLE', cause instanceof Error ? cause.message.slice(0, 512) : 'failed to update schedule budget account', true);
        }
      }

      const nextAppId = targetRelease.release.packageId;
      currentRecord = {
        ...currentRecord,
        definition: nextDef,
        revision: currentRecord.revision + 1,
        contentDigest: nextDigest,
        updatedAtMs: now().getTime(),
        appId: nextAppId,
      };
      try {
        await options.store.replaceRecord(currentRecord, {
          ...(nextFollowAnchor === undefined ? {} : { followAnchorReleaseId: nextFollowAnchor }),
          appId: nextAppId,
        });
      } catch (cause) {
        const code = cause instanceof Error ? cause.message.split(':')[0]! : 'SCHEDULE_UNAVAILABLE';
        if (code === 'SCHEDULE_REVISION_CONFLICT') {
          return sendError(reply, 409, 'SCHEDULE_REVISION_CONFLICT', cause instanceof Error ? cause.message : 'schedule revision conflict');
        }
        throw cause;
      }
      await audit(principal, 'UPDATED', 'SCHEDULE_UPDATED', { schedule_id: ref.scheduleId, app_id: nextAppId, revision: currentRecord.revision }, nextDigest);
    }

    const rawRuntimeEnv = body['runtimeEnv'];
    if (rawRuntimeEnv === null && options.scheduleBindings !== undefined) {
      await options.scheduleBindings.deleteScheduleRuntimeBinding(options.tenantId, ref.scheduleId);
    } else if (rawRuntimeEnv !== undefined && options.scheduleBindings !== undefined) {
      const parsed = parseTaskRuntimeEnvInput(rawRuntimeEnv);
      if (parsed.error || !parsed.value) return sendError(reply, 400, 'SCHEDULE_RULE_INVALID', parsed.error ?? 'invalid runtimeEnv');
      if (parsed.value.profileId && options.runtimeProfiles) {
        const prof = await options.runtimeProfiles.getRuntimeProfile(options.tenantId, parsed.value.profileId);
        if (!prof) return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', `Runtime profile '${parsed.value.profileId}' was not found`);
      }
      await options.scheduleBindings.upsertScheduleRuntimeBinding(
        options.tenantId,
        ref.scheduleId,
        {
          ...(parsed.value.profileId === undefined ? {} : { profileId: parsed.value.profileId }),
          override: parsed.value,
          updatedBy: principal.principalId,
        },
        now().toISOString()
      );
    }
    const snapshot = await toApiSnapshot(currentRecord, options.adapter);
    const binding = options.scheduleBindings ? await options.scheduleBindings.getScheduleRuntimeBinding(options.tenantId, ref.scheduleId) : undefined;
    return reply.code(200).send({ ...snapshot, ...(binding ? { runtimeEnv: binding } : {}) });
  });
}

export const scheduleAuditCorrelationId = (): string => randomUUID();
