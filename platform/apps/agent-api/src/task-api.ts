import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CrossChainTelemetryRecorder } from '@sage/observability';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import type { AgentEventV2 } from '@sage/agent-contracts';
import type { TaskRunLogAttemptSummary, TaskRunLogQueryPort } from '@sage/platform-ports';
import { PilotAdmissionDeniedError, type PilotAdmissionGate } from './pilot-admission.js';
import type { ProductionAdmissionRequest } from '@sage/agent-run-admission';
import { ProductionApiAdmissionRuntime } from './production-runtime.js';

import {
  CreateTaskRequestSchema,
  DEFAULT_SLICE_MAX_TOKENS,
  MAX_SLICE_MAX_TOKENS,
  TASK_DESCRIPTION_MAX_LENGTH,
  type CreateTaskRequest, type ResolvedRuntimeEnvSnapshot, type StandaloneTaskInputStore, type TaskArtifactReference, type TaskListFilter, type TaskPackageInputStore, type TaskProjectionQueryStore, type TaskQueryResult
} from '@sage/task-domain';
import { RuntimeEnvResolveError, resolveAndFreezeTaskRuntimeEnv, type RuntimeEnvResolverStores } from './runtime-env-resolver.js';
import { parseTaskRuntimeEnvInput } from './runtime-profiles-api.js';
import {
  RoutingUnavailableError, TargetClusterUnavailableError, TargetOverrideRejectedError, TaskRetryRejectedError, WorkflowStartOutcomeUnknownError,
  type TrustedRouteAuthorities
} from '@sage/temporal-routing';
import { buildAcpRouteAuthorities } from './acp-routing.js';

export interface TaskControllerPort {
  create(request: CreateTaskRequest, principal?: AuthenticatedPrincipal, correlation?: unknown, authorities?: TrustedRouteAuthorities): Promise<TaskQueryResult>;
  query(taskId: string): Promise<TaskQueryResult>;
  signal(taskId: string, kind: 'pause' | 'resume', controlId?: string, principal?: AuthenticatedPrincipal): Promise<TaskQueryResult>;
  cancel(taskId: string, controlId?: string, principal?: AuthenticatedPrincipal): Promise<TaskQueryResult>;
  retry(taskId: string, controlId?: string, principal?: AuthenticatedPrincipal): Promise<TaskQueryResult>;
}
export interface TaskPrincipalAuthenticator {
  authenticate?(authenticationId:string):Promise<AuthenticatedPrincipal|undefined>|AuthenticatedPrincipal|undefined;
  authenticateRequest?(request:FastifyRequest):Promise<AuthenticatedPrincipal|undefined>|AuthenticatedPrincipal|undefined;
}
export type TaskOperation = 'create'|'signal'|'cancel'|'retry'|'read'|'update';
export interface TaskOperationAuthorizer { authorize(principal:AuthenticatedPrincipal,operation:TaskOperation,taskId?:string):boolean }
export interface TaskAccessAuditRecord {
  readonly tenantId:string; readonly principalId:string; readonly authenticationId:string;
  readonly operation:TaskOperation; readonly taskId?:string; readonly outcome:'allowed'|'denied'; readonly occurredAt:string;
  readonly runId?:string; readonly attemptId?:string; readonly specDigest?:`sha256:${string}`;
  readonly path?:'LEGACY_TEMPORAL_TASK'|'DURABLE_COORDINATOR_V2'; readonly ownerRef?:`owner://${string}`;
  readonly adapterRef?:`adapter://${string}`; readonly runtimeRef?:`runtime://${string}`;
  readonly snapshotVersions?:Readonly<Record<string,string>>; readonly commandKey?:string;
  readonly logicalCursor?:`cursor://${string}`; readonly actor?:string; readonly reason?:string;
}
export type TaskLifecycleAuditRecord = TaskAccessAuditRecord & {
  readonly taskId:string; readonly path:NonNullable<TaskAccessAuditRecord['path']>;
  readonly outcome:'allowed'|'denied'; readonly reason:string;
};
export function buildTaskLifecycleAuditRecord(input: TaskLifecycleAuditRecord): TaskLifecycleAuditRecord {
  if (input.taskId.length === 0 || input.reason.length === 0) throw new TypeError('TASK_AUDIT_BOUNDS_INVALID');
  if (input.snapshotVersions !== undefined && Object.keys(input.snapshotVersions).length > 8) throw new TypeError('TASK_AUDIT_BOUNDS_INVALID');
  return Object.freeze({ ...input });
}
export interface TaskAccessAuditRecorder { record(record:TaskAccessAuditRecord):Promise<void>|void }
export interface TaskArtifactResolver { resolve(reference:TaskArtifactReference,principal:AuthenticatedPrincipal):Promise<TaskArtifactReference> }
export interface TaskRouteOptions {
  readonly tenantId:string; readonly authenticator:TaskPrincipalAuthenticator; readonly authorizer:TaskOperationAuthorizer;
  readonly deploymentMode?:'development'|'pilot'|'production'; readonly pilotAdmissionGate?:PilotAdmissionGate;
  readonly productionAdmission?:{readonly runtime:ProductionApiAdmissionRuntime;readonly drainTimeoutMs?:number;buildRequest(request:CreateTaskRequest,principal:AuthenticatedPrincipal):ProductionAdmissionRequest}; readonly accessAudit?:TaskAccessAuditRecorder;
  readonly runOutputs?: import('./run-output-resolver.js').RunOutputLookup;
  readonly queryStore?:TaskProjectionQueryStore; readonly artifactResolver?:TaskArtifactResolver; readonly telemetry?:CrossChainTelemetryRecorder;
  readonly runLogQuery?:TaskRunLogQueryPort;
  readonly freshnessThresholdMs?:number; readonly now?:()=>Date;
  /** 从工作流权威状态重建投影；未提供时不暴露 reconcile 端点。 */
  readonly repairTask?:(taskId:string)=>Promise<TaskQueryResult>;
  readonly standaloneInputs?: StandaloneTaskInputStore;
  readonly packageInputs?: Pick<TaskPackageInputStore, 'getPackageInput'>;
  readonly runtimeEnvStores?: RuntimeEnvResolverStores;
  readonly acpTaskQueues?: Readonly<Record<string, string>>;
}

function routingError(reply: FastifyReply, cause: unknown): FastifyReply | undefined {
  if (cause instanceof RoutingUnavailableError) return reply.code(503).send({ error: { code: cause.code, message: cause.message, retryable: true, decisionId: cause.decision.decisionId } });
  if (cause instanceof TargetClusterUnavailableError) return reply.code(503).send({ error: { code: cause.code, message: cause.message, retryable: true, targetId: cause.targetId } });
  if (cause instanceof WorkflowStartOutcomeUnknownError) return reply.code(503).send({ error: { code: cause.code, message: cause.message, retryable: true, targetId: cause.targetId } });
  if (cause instanceof TargetOverrideRejectedError) return reply.code(400).send({ error: { code: cause.code, message: cause.message, retryable: false } });
  return undefined;
}

function productionAdmissionError(reply: FastifyReply, cause: unknown): FastifyReply | undefined {
  const code = cause instanceof Error ? cause.message
    : typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
  if (code === 'TENANT_BACKPRESSURE') return reply.code(429).send({ error: { code, message: 'Production admission queue capacity exceeded', retryable: true } });
  if (code === 'PRODUCTION_DRAINING') return reply.code(503).send({ error: { code, message: 'Production admission is draining', retryable: true } });
  if (code === 'NO_GO') {
    const reasons = typeof cause === 'object' && cause !== null && 'reasons' in cause && Array.isArray(cause.reasons) ? cause.reasons : [];
    return reply.code(503).send({ error: { code, message: 'Production readiness gate denied admission', retryable: false, reasons } });
  }
  return undefined;
}

const taskCreateFields = new Set(['taskId', 'taskType', 'inputRef', 'description', 'maxSlices', 'sliceDelayMs', 'slice']);
const taskSliceFields = new Set(['maxTurns', 'maxToolCalls', 'maxTokens', 'timeoutMs']);
const rawTargetAliases = new Set([
  'endpoint', 'address', 'host', 'namespace', 'taskqueue', 'queue', 'cluster', 'clusterid',
  'target', 'targetid', 'credential', 'credentialref', 'secret', 'secretref', 'connection', 'connectionref'
]);
const normalizeUntrustedField = (field: string): string => field.replaceAll('_', '').replaceAll('-', '').toLowerCase();

/** Runs in preValidation, before Fastify/AJV may remove additional properties. */
function rejectedTaskCreateFields(body: unknown): string[] {
  const rejected = new Set<string>();
  const inspect = (value: unknown, path: readonly string[]): void => {
    if (Array.isArray(value)) { value.forEach((entry, index) => inspect(entry, [...path, String(index)])); return; }
    if (value === null || typeof value !== 'object') return;
    const allowed = path.length === 0 ? taskCreateFields : path.length === 1 && path[0] === 'slice' ? taskSliceFields : new Set<string>();
    for (const [field, nested] of Object.entries(value as Record<string, unknown>)) {
      const fieldPath = [...path, field];
      if (rawTargetAliases.has(normalizeUntrustedField(field)) || !allowed.has(field)) rejected.add(fieldPath.join('.'));
      inspect(nested, fieldPath);
    }
  };
  inspect(body, []); return [...rejected];
}

const taskPrincipalCache=new WeakMap<FastifyRequest,AuthenticatedPrincipal>();
async function principalFor(request:FastifyRequest,options:TaskRouteOptions):Promise<AuthenticatedPrincipal>{
  const cached=taskPrincipalCache.get(request);if(cached)return cached;
  if(options.authenticator.authenticateRequest){const principal=await options.authenticator.authenticateRequest(request);if(!principal||principal.tenantId!==options.tenantId)throw Object.assign(new Error('TASK_AUTHENTICATION_REQUIRED'),{statusCode:401});taskPrincipalCache.set(request,principal);return principal;}
  const auth=request.headers['x-authentication-id'];
  if(typeof auth!=='string'||auth.length===0) throw Object.assign(new Error('TASK_AUTHENTICATION_REQUIRED'),{statusCode:401});
  const principal=await options.authenticator.authenticate?.(auth);
  if(!principal||principal.authenticationId!==auth||principal.tenantId!==options.tenantId) throw Object.assign(new Error('TASK_AUTHENTICATION_REQUIRED'),{statusCode:401});
  taskPrincipalCache.set(request,principal);return principal;
}
async function authorize(request:FastifyRequest,options:TaskRouteOptions,operation:TaskOperation,taskId?:string):Promise<AuthenticatedPrincipal>{
  const principal=await principalFor(request,options);
  const allowed=options.authorizer.authorize(principal,operation,taskId);
  if(options.accessAudit){
    try{await options.accessAudit.record({tenantId:options.tenantId,principalId:principal.principalId,authenticationId:principal.authenticationId,operation,...(taskId===undefined?{}:{taskId}),outcome:allowed?'allowed':'denied',occurredAt:(options.now??(()=>new Date()))().toISOString()});}
    catch{if(options.deploymentMode==='pilot'||options.deploymentMode==='production')throw Object.assign(new Error('TASK_ACCESS_AUDIT_UNAVAILABLE'),{statusCode:503});}
  }else if(options.deploymentMode==='pilot'||options.deploymentMode==='production')throw Object.assign(new Error('TASK_ACCESS_AUDIT_UNAVAILABLE'),{statusCode:503});
  if(!allowed) throw Object.assign(new Error('TASK_OPERATION_FORBIDDEN'),{statusCode:403});
  return principal;
}
const parseLimit=(value:unknown):number|undefined=>{if(value===undefined)return undefined;const parsed=Number(value);if(!Number.isInteger(parsed)||parsed<1||parsed>500)throw Object.assign(new Error('INVALID_TASK_LIST_FILTER'),{statusCode:400});return parsed;};
/** 正整数或 undefined；非法返回 null（区别于 undefined=未提供）。 */
const parseRunLogSequence=(value:string|undefined):number|undefined|null=>{if(value===undefined)return undefined;const parsed=Number(value);return Number.isInteger(parsed)&&parsed>=1&&parsed<=500?parsed:null;};
const rejectedControlFields=(body:unknown,allowed:ReadonlySet<string>):string[]=>body&&typeof body==='object'&&!Array.isArray(body)?Object.keys(body as Record<string,unknown>).filter((field)=>!allowed.has(field)):[];
const signalFields=new Set(['kind','controlId']);const controlFields=new Set(['controlId']);
const signalBodySchema={type:'object',required:['kind'],additionalProperties:false,properties:{kind:{type:'string',enum:['pause','resume']},controlId:{type:'string',minLength:1,maxLength:128}}} as const;
const controlBodySchema={type:'object',additionalProperties:false,properties:{controlId:{type:'string',minLength:1,maxLength:128}}} as const;
const controlPreValidation=(options:TaskRouteOptions,operation:'signal'|'cancel'|'retry',allowed:ReadonlySet<string>)=>async(request:FastifyRequest,reply:FastifyReply)=>{
  await authorize(request,options,operation,(request.params as {taskId?:string}).taskId);
  const rejected=rejectedControlFields(request.body,allowed);
  if(rejected.length)return reply.code(400).send({error:{code:'TASK_CONTROL_UNTRUSTED_FIELD_REJECTED',message:rejected.join(','),retryable:false}});
};
async function controlConflict(options:TaskRouteOptions,taskId:string,operation:'pause'|'resume'|'cancel'|'retry',now:()=>Date,threshold:number):Promise<string|undefined>{
  if(!options.queryStore)return undefined;
  const task=await options.queryStore.getTaskView(options.tenantId,taskId,now(),threshold);
  if(!task)return 'TASK_NOT_FOUND';
  // 投影不可用/落后时状态不可信：交给工作流的幂等 signal handler 判定，而不是在这里拒绝。
  const trusted=task.freshness==='fresh';
  if(operation==='pause'&&trusted&&task.status!=='running')return 'TASK_CONTROL_NOT_APPLICABLE';
  if(operation==='resume'&&trusted&&task.status!=='paused')return 'TASK_CONTROL_NOT_APPLICABLE';
  if(operation==='retry'&&trusted&&task.status!=='failed')return 'TASK_CONTROL_NOT_APPLICABLE';
  if(operation==='cancel'&&trusted&&['succeeded','cancelled','effect_unknown'].includes(task.status))return 'TASK_CONTROL_NOT_APPLICABLE';
  return undefined;
}
function conflictReply(reply:FastifyReply,code:string):FastifyReply{return reply.code(code==='TASK_NOT_FOUND'?404:409).send({error:{code,message:code==='TASK_NOT_FOUND'?'Task not found':'Task control is not applicable to the current persisted state',retryable:false}});}

export function registerTaskRoutes(app: FastifyInstance, controller: TaskControllerPort, options:TaskRouteOptions): void {
  if(!options?.tenantId||!options.authenticator||(!options.authenticator.authenticate&&!options.authenticator.authenticateRequest)||!options.authorizer) throw new Error('TASK_HTTP_AUTH_CONFIGURATION_REQUIRED');
  const productionAdmission=options.productionAdmission;
  const drainTimeoutMs=productionAdmission?.drainTimeoutMs??30_000;
  if(options.deploymentMode==='production'&&(!(productionAdmission?.runtime instanceof ProductionApiAdmissionRuntime)||!options.accessAudit
    ||!Number.isInteger(drainTimeoutMs)||drainTimeoutMs<1)) throw new Error('PRODUCTION_ADMISSION_COMPOSITION_REQUIRED');
  if(options.deploymentMode==='production')app.addHook('preClose',async()=>{
    productionAdmission!.runtime.beginDrain();
    await productionAdmission!.runtime.drain(drainTimeoutMs);
  });
  const tenantId=options.tenantId;const threshold=options.freshnessThresholdMs??30_000;const now=options.now??(()=>new Date());
  const enrichTaskEnv = async (taskId: string, payload: Record<string, unknown>) => {
    let runtimeEnv: ResolvedRuntimeEnvSnapshot | undefined;
    let title: string | undefined;
    if (options.standaloneInputs) {
      const standalone = await options.standaloneInputs.getStandaloneTaskInput(tenantId, taskId).catch(() => undefined);
      if (standalone) {
        runtimeEnv = standalone.resolvedSnapshot;
        title = standalone.title;
      }
    }
    if (!runtimeEnv && options.packageInputs) {
      const pkg = await options.packageInputs.getPackageInput(tenantId, taskId).catch(() => undefined);
      if (pkg?.resolvedRuntimeEnv) runtimeEnv = pkg.resolvedRuntimeEnv;
    }
    return {
      ...payload,
      ...(title !== undefined ? { title } : {}),
      ...(runtimeEnv !== undefined ? { runtimeEnv } : {}),
    };
  };
  app.post<{ Body: CreateTaskRequest }>('/v1/tasks', {
    schema: { body: CreateTaskRequestSchema },
    preValidation: async (request, reply) => { const rejected = rejectedTaskCreateFields(request.body); if (rejected.length > 0) return reply.code(400).send({ error: { code: 'TARGET_OVERRIDE_REJECTED', message: `Untrusted or unknown Task create fields rejected: ${rejected.join(',')}`, retryable: false } }); }
  }, async (request, reply) => {
    try {
      const principal=await authorize(request,options,'create',request.body.taskId);
      const description = request.body.description?.trim();
      if(options.deploymentMode==='production'){
        const admitted = await productionAdmission!.runtime.admit(productionAdmission!.buildRequest(request.body,principal));
        if (description && options.queryStore?.updateTaskDescription) {
          await options.queryStore.updateTaskDescription(tenantId, request.body.taskId, description);
        }
        return reply.code(202).send(admitted);
      }
      if(options.deploymentMode==='pilot'){
        if(!options.pilotAdmissionGate)throw new PilotAdmissionDeniedError('approval_gate_missing');
        await options.pilotAdmissionGate.assertApproved();
      }
      const created = await controller.create(request.body,principal);
      if (description && options.queryStore?.updateTaskDescription) {
        await options.queryStore.updateTaskDescription(tenantId, request.body.taskId, description);
      }
      return reply.code(202).send(created);
    }
    catch (cause) {
      if(cause instanceof PilotAdmissionDeniedError)return reply.code(503).send({error:{code:cause.code,message:cause.message,retryable:cause.retryable,reason:cause.reason}});
      const admissionResponse=productionAdmissionError(reply,cause);if(admissionResponse)return admissionResponse;
      const response = routingError(reply, cause); if (response) return response; throw cause;
    }
  });
  app.post('/v1/tasks/adhoc', async (request, reply) => {
    try {
      const principal = await authorize(request, options, 'create');
      if (!options.standaloneInputs) {
        return reply.code(503).send({ error: { code: 'STANDALONE_TASK_UNAVAILABLE', message: 'Standalone task store is not configured', retryable: true } });
      }
      const body = request.body as Record<string, unknown> | null;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: 'body must be an object', retryable: false } });
      }
      for (const k of Object.keys(body)) {
        if (!['title', 'prompt', 'description', 'taskId', 'runtimeEnv', 'slice'].includes(k)) {
          return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: `unsupported field '${k}'`, retryable: false } });
        }
      }
      if (typeof body.title !== 'string' || body.title.trim().length === 0 || body.title.length > 200) {
        return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: 'title must be 1-200 characters', retryable: false } });
      }
      if (typeof body.prompt !== 'string' || body.prompt.trim().length === 0 || body.prompt.length > 65_536) {
        return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: 'prompt must be 1-65536 characters', retryable: false } });
      }
      let description: string | undefined;
      if (body.description !== undefined) {
        if (typeof body.description !== 'string' || body.description.length > TASK_DESCRIPTION_MAX_LENGTH) {
          return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: `description must be at most ${TASK_DESCRIPTION_MAX_LENGTH} characters`, retryable: false } });
        }
        const trimmed = body.description.trim();
        if (trimmed.length > 0) description = trimmed;
      }
      let taskId: string;
      if (body.taskId !== undefined) {
        if (typeof body.taskId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(body.taskId)) {
          return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: 'Invalid taskId', retryable: false } });
        }
        taskId = body.taskId;
      } else {
        taskId = `adhoc-${randomUUID()}`;
      }
      const parsedEnv = parseTaskRuntimeEnvInput(body.runtimeEnv);
      if (parsedEnv.error) {
        return reply.code(400).send({ error: { code: 'ADHOC_TASK_INVALID', message: parsedEnv.error, retryable: false } });
      }
      const snapshot = await resolveAndFreezeTaskRuntimeEnv({
        tenantId,
        ...(parsedEnv.value ? { runOverride: parsedEnv.value } : {}),
        stores: options.runtimeEnvStores ?? {},
      });
      const inputRef = `task-input://standalone/${encodeURIComponent(tenantId)}/${encodeURIComponent(taskId)}` as const;
      await options.standaloneInputs.writeStandaloneTaskInput({
        tenantId,
        taskId,
        title: body.title.trim(),
        prompt: body.prompt,
        ...(parsedEnv.value ? { runtimeEnv: parsedEnv.value } : {}),
        resolvedSnapshot: snapshot,
        createdAt: now().toISOString(),
        createdBy: principal.principalId,
      });
      const rawSlice = body.slice as { maxTurns?: number; maxToolCalls?: number; maxTokens?: number; timeoutMs?: number } | undefined;
      const policy = snapshot.executionPolicy;
      const slice = rawSlice !== undefined || policy.maxTurns !== undefined || policy.maxToolCalls !== undefined || policy.maxTokens !== undefined || policy.timeoutMs !== undefined
        ? {
            maxTurns: Math.min(rawSlice?.maxTurns ?? policy.maxTurns ?? 8, 64),
            maxToolCalls: Math.min(rawSlice?.maxToolCalls ?? policy.maxToolCalls ?? 16, 64),
            maxTokens: Math.min(rawSlice?.maxTokens ?? policy.maxTokens ?? DEFAULT_SLICE_MAX_TOKENS, MAX_SLICE_MAX_TOKENS),
            timeoutMs: Math.min(rawSlice?.timeoutMs ?? policy.timeoutMs ?? 180_000, 900_000),
          }
        : undefined;
      const authorities = buildAcpRouteAuthorities(snapshot, options.acpTaskQueues);
      const created = await controller.create({ taskId, inputRef, ...(slice ? { slice } : {}) }, principal, undefined, authorities);
      if (description && options.queryStore?.updateTaskDescription) {
        await options.queryStore.updateTaskDescription(tenantId, taskId, description);
      }
      return reply.code(202).send({ ...created, taskId, inputRef, title: body.title.trim(), ...(description ? { description } : {}), runtimeEnv: snapshot });
    } catch (cause) {
      if (cause instanceof RuntimeEnvResolveError) {
        return reply.code(cause.status).send({ error: { code: cause.code, message: cause.message, retryable: false } });
      }
      const response = routingError(reply, cause); if (response) return response; throw cause;
    }
  });
  app.get<{Querystring:{status?:TaskListFilter['status'];taskType?:TaskListFilter['taskType'];environment?:TaskListFilter['environment'];limit?:string}}>('/v1/tasks',async(request)=>{
    await authorize(request,options,'read');if(!options.queryStore)return {tasks:[]};
    return {tasks:await options.queryStore.listTaskViews(tenantId,{...(request.query.status===undefined?{}:{status:request.query.status}),...(request.query.taskType===undefined?{}:{taskType:request.query.taskType}),...(request.query.environment===undefined?{}:{environment:request.query.environment}),...(request.query.limit===undefined?{}:{limit:parseLimit(request.query.limit)!})},now(),threshold)};
  });
  app.get<{ Params: { taskId: string }; Querystring: { waitMs?: string } }>(
    '/v1/tasks/:taskId/result', async (request, reply) => {
      const { taskId } = request.params;
      await authorize(request, options, 'read', taskId);
      const raw = request.query.waitMs ?? '0';
      if (typeof raw !== 'string' || !/^\d{1,5}$/.test(raw) || Number(raw) > 30000) {
        return reply.code(400).send({ error: { code: 'INVALID_WAIT_MS', retryable: false } });
      }
      const deadline = performance.now() + Number(raw);
      try {
        while (!reply.raw.destroyed) {
          const { workflow } = await controller.query(taskId);
          const { status, artifactRef, failureCode } = workflow;
          if (status === 'succeeded' || status === 'failed' || status === 'cancelled') {
            const record = status === 'succeeded' ? await options.runOutputs?.getRunOutput(tenantId, taskId) : undefined;
            const result = record && record.artifactRef === artifactRef ? {
              mediaType: record.mediaType,
              encoding: record.packageBytes ? 'base64' : 'utf-8',
              content: record.packageBytes ? Buffer.from(record.packageBytes).toString('base64') : record.output,
            } : undefined;
            return { taskId, status, artifactRef, failureCode, result };
          }
          const remaining = deadline - performance.now();
          if (remaining <= 0) return reply.code(202).send({ taskId, status });
          await delay(Math.min(250, remaining));
        }
      } catch (cause) {
        const response = routingError(reply, cause);
        if (response) return response;
        throw cause;
      }
    });
  app.get<{ Params: { taskId: string } }>('/v1/tasks/:taskId', async (request,reply) => {
    await authorize(request,options,'read',request.params.taskId);
    if(options.queryStore){
      const task=await options.queryStore.getTaskView(tenantId,request.params.taskId,now(),threshold);
      if(!task)return reply.code(404).send({error:{code:'TASK_NOT_FOUND',retryable:false}});
      if(task.freshness!=='unavailable')return enrichTaskEnv(request.params.taskId, task as unknown as Record<string, unknown>);
      // 投影缺失时以工作流状态为准，但保留 unavailable 新鲜度，避免把重建结果伪装成已同步投影。
      try{
        const authoritative=await controller.query(request.params.taskId);
        const state=authoritative.workflow;
        return enrichTaskEnv(request.params.taskId, {...task,status:state.status,revision:state.committedSlices,
          ...(state.checkpointRef===undefined?{}:{checkpointRef:state.checkpointRef}),
          ...(state.artifactRef===undefined?{}:{artifactRef:state.artifactRef}),
          ...(state.failureCode===undefined?{}:{failureCode:state.failureCode})});
      }catch{return enrichTaskEnv(request.params.taskId, task as unknown as Record<string, unknown>);}
    }
    try{return enrichTaskEnv(request.params.taskId, (await controller.query(request.params.taskId)) as unknown as Record<string, unknown>);}catch(cause){const response=routingError(reply,cause);if(response)return response;throw cause;}
  });
  app.patch<{ Params: { taskId: string } }>('/v1/tasks/:taskId', async (request, reply) => {
    await authorize(request, options, 'update', request.params.taskId);
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: { code: 'TASK_UPDATE_INVALID', message: 'body must be an object', retryable: false } });
    }
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((k) => k !== 'description')) {
      return reply.code(400).send({ error: { code: 'TASK_UPDATE_INVALID', message: 'only description field is supported', retryable: false } });
    }
    const raw = body.description;
    let normalized: string | null;
    if (raw === null) {
      normalized = null;
    } else if (typeof raw === 'string') {
      if (raw.length > TASK_DESCRIPTION_MAX_LENGTH) {
        return reply.code(400).send({ error: { code: 'TASK_UPDATE_INVALID', message: `description must be at most ${TASK_DESCRIPTION_MAX_LENGTH} characters`, retryable: false } });
      }
      const trimmed = raw.trim();
      normalized = trimmed.length === 0 ? null : trimmed;
    } else {
      return reply.code(400).send({ error: { code: 'TASK_UPDATE_INVALID', message: 'description must be a string or null', retryable: false } });
    }
    if (!options.queryStore?.updateTaskDescription) {
      return reply.code(503).send({ error: { code: 'TASK_DESCRIPTION_UNAVAILABLE', message: 'Task description store is not configured', retryable: true } });
    }
    const updated = await options.queryStore.updateTaskDescription(tenantId, request.params.taskId, normalized);
    if (!updated) {
      return reply.code(404).send({ error: { code: 'TASK_NOT_FOUND', retryable: false } });
    }
    const task = await options.queryStore.getTaskView(tenantId, request.params.taskId, now(), threshold);
    if (!task) {
      return reply.code(404).send({ error: { code: 'TASK_NOT_FOUND', retryable: false } });
    }
    return enrichTaskEnv(request.params.taskId, task as unknown as Record<string, unknown>);
  });
  app.get<{Params:{taskId:string}}>('/v1/tasks/:taskId/events',async(request)=>{await authorize(request,options,'read',request.params.taskId);return {events:await options.queryStore?.listTaskEvents(tenantId,request.params.taskId)??[]};});
  app.get<{Params:{taskId:string}}>('/v1/tasks/:taskId/artifacts',async(request)=>{
    await authorize(request,options,'read',request.params.taskId);
    const store=options.queryStore;
    if(!store)return {artifacts:[],bundle:null};
    const [artifacts,bundle]=await Promise.all([
      store.listTaskArtifacts(tenantId,request.params.taskId),
      store.getTaskArtifactBundle(tenantId,request.params.taskId)
    ]);
    return {artifacts,bundle:bundle??null};
  });
  app.get<{Params:{taskId:string;artifactId:string}}>('/v1/tasks/:taskId/artifacts/:artifactId',async(request,reply)=>{
    const principal=await authorize(request,options,'read',request.params.taskId);
    const reference=await options.queryStore?.getTaskArtifact(tenantId,request.params.taskId,request.params.artifactId);
    if(!reference)return reply.code(404).send({error:{code:'TASK_ARTIFACT_NOT_FOUND',retryable:false}});
    try{
      const resolved=options.artifactResolver?await options.artifactResolver.resolve(reference,principal):reference;
      if(request.query && (request.query as {download?:string}).download==='1' && resolved.content!==undefined){
        const raw=resolved.encoding==='base64'?Buffer.from(resolved.content,'base64'):Buffer.from(resolved.content,'utf8');
        return reply.type(resolved.mediaType).header('content-disposition',`attachment; filename="${resolved.name}"`).send(raw);
      }
      return resolved;
    }catch{
      const view=await options.queryStore?.getTaskView(tenantId,request.params.taskId,now(),threshold).catch(()=>undefined);
      if(view?.sessionId&&view.runId&&view.messageId)try{options.telemetry?.record('sage_artifact_store_unavailable_total',1,{tenant_id:tenantId,message_id:view.messageId,session_id:view.sessionId,run_id:view.runId,task_id:view.taskId,workflow_id:view.workflowId,target_id:view.targetId,attempt:view.attempt},{artifact_id:reference.artifactId});}catch{/* Telemetry cannot change Artifact response. */}
      return reply.code(503).send({error:{code:'ARTIFACT_STORE_UNAVAILABLE',retryable:true},artifact:reference});
    }
  });
  app.get<{Params:{taskId:string};Querystring:{runId?:string;attemptId?:string;fromSequence?:string;limit?:string}}>('/v1/tasks/:taskId/run-logs',async(request,reply)=>{
    await authorize(request,options,'read',request.params.taskId);
    if(!options.runLogQuery)return {attempts:[],events:[]};
    if(options.queryStore){const task=await options.queryStore.getTaskView(tenantId,request.params.taskId,now(),threshold).catch(()=>undefined);if(!task)return reply.code(404).send({error:{code:'TASK_NOT_FOUND',retryable:false}});}
    const query=request.query;
    const runIdGiven=query.runId!==undefined&&query.runId.length>0;const attemptIdGiven=query.attemptId!==undefined&&query.attemptId.length>0;
    if(runIdGiven!==attemptIdGiven)return reply.code(400).send({error:{code:'INVALID_RUN_LOG_QUERY',message:'runId and attemptId must be provided together',retryable:false}});
    const fromSequence=parseRunLogSequence(query.fromSequence);const limit=parseRunLogSequence(query.limit);
    if(fromSequence===null||limit===null)return reply.code(400).send({error:{code:'INVALID_RUN_LOG_QUERY',message:'fromSequence and limit must be positive integers (limit<=500)',retryable:false}});
    let attempts:readonly TaskRunLogAttemptSummary[];
    try{attempts=await options.runLogQuery.listAttemptSummaries({tenantId,taskId:request.params.taskId});}
    catch{return reply.code(503).send({error:{code:'RUN_LOG_STORE_UNAVAILABLE',retryable:true}});}
    let selected:TaskRunLogAttemptSummary|undefined;
    if(runIdGiven&&attemptIdGiven){
      selected=attempts.find((attempt)=>attempt.runId===query.runId&&attempt.attemptId===query.attemptId);
      if(!selected)return reply.code(404).send({error:{code:'RUN_LOG_ATTEMPT_NOT_FOUND',retryable:false}});
    }else selected=attempts[0];
    if(selected===undefined)return {attempts:[],events:[]};
    const pageSize=limit??200;
    let events:readonly AgentEventV2[];
    try{events=await options.runLogQuery.listRunLogEvents({tenantId,taskId:request.params.taskId,runId:selected.runId,attemptId:selected.attemptId,...(fromSequence===undefined?{}:{fromSequence}),limit:pageSize});}
    catch{return reply.code(503).send({error:{code:'RUN_LOG_STORE_UNAVAILABLE',retryable:true}});}
    // 严格白名单：仅 canonical 事件字段可离开 API；payload 保持内核契约的有界标量。
    const whitelisted=events.map((event)=>({schemaVersion:event.schemaVersion,eventId:event.eventId,taskId:event.taskId,runId:event.runId,attemptId:event.attemptId,invocationId:event.invocationId,specDigest:event.specDigest,sequence:event.sequence,type:event.type,payload:event.payload,...(event.receiptRefs===undefined?{}:{receiptRefs:event.receiptRefs}),...(event.artifactRefs===undefined?{}:{artifactRefs:event.artifactRefs})}));
    const lastSequence=events.length>0?events[events.length-1]?.sequence:undefined;
    return {attempts,selected:{runId:selected.runId,attemptId:selected.attemptId},events:whitelisted,...(events.length===pageSize&&lastSequence!==undefined?{nextFromSequence:lastSequence+1}:{})};
  });
  app.post<{ Params: { taskId: string }; Body: { kind: 'pause' | 'resume'; controlId?: string } }>('/v1/tasks/:taskId/signals',{schema:{body:signalBodySchema},preValidation:controlPreValidation(options,'signal',signalFields)}, async (request, reply) => {
    const rejected=rejectedControlFields(request.body,signalFields);if(rejected.length)return reply.code(400).send({error:{code:'TASK_CONTROL_UNTRUSTED_FIELD_REJECTED',message:rejected.join(','),retryable:false}});
    try{const principal=await authorize(request,options,'signal',request.params.taskId);const conflict=await controlConflict(options,request.params.taskId,request.body.kind,now,threshold);if(conflict)return conflictReply(reply,conflict);return reply.code(202).send(await controller.signal(request.params.taskId, request.body.kind, request.body.controlId ?? `control-${randomUUID()}`,principal));}
    catch(cause){const response=routingError(reply,cause);if(response)return response;throw cause;}
  });
  // Backward-compatible singular route retained for legacy clients.
  app.post<{ Params: { taskId: string }; Body: { kind: 'pause' | 'resume'; controlId?: string } }>('/v1/tasks/:taskId/signal',{schema:{body:signalBodySchema},preValidation:controlPreValidation(options,'signal',signalFields)}, async (request, reply) => {
    const rejected=rejectedControlFields(request.body,signalFields);if(rejected.length)return reply.code(400).send({error:{code:'TASK_CONTROL_UNTRUSTED_FIELD_REJECTED',message:rejected.join(','),retryable:false}});
    try{const principal=await authorize(request,options,'signal',request.params.taskId);const conflict=await controlConflict(options,request.params.taskId,request.body.kind,now,threshold);if(conflict)return conflictReply(reply,conflict);return reply.code(202).send(await controller.signal(request.params.taskId, request.body.kind, request.body.controlId ?? `control-${randomUUID()}`,principal));}
    catch(cause){const response=routingError(reply,cause);if(response)return response;throw cause;}
  });
  app.post<{ Params: { taskId: string }; Body: { controlId?: string } }>('/v1/tasks/:taskId/cancel',{schema:{body:controlBodySchema},preValidation:controlPreValidation(options,'cancel',controlFields)}, async (request, reply) => {
    const rejected=rejectedControlFields(request.body,controlFields);if(rejected.length)return reply.code(400).send({error:{code:'TASK_CONTROL_UNTRUSTED_FIELD_REJECTED',message:rejected.join(','),retryable:false}});
    try{const principal=await authorize(request,options,'cancel',request.params.taskId);const conflict=await controlConflict(options,request.params.taskId,'cancel',now,threshold);if(conflict)return conflictReply(reply,conflict);return reply.code(202).send(await controller.cancel(request.params.taskId, request.body.controlId ?? `control-${randomUUID()}`,principal));}
    catch(cause){const response=routingError(reply,cause);if(response)return response;throw cause;}
  });
  app.post<{ Params: { taskId: string }; Body: Record<string, never> }>('/v1/tasks/:taskId/reconcile', async (request,reply) => {
    try{
      await authorize(request,options,'retry',request.params.taskId);
      if(!options.repairTask)return reply.code(503).send({error:{code:'TASK_RECONCILE_UNAVAILABLE',retryable:true}});
      return reply.code(202).send(await options.repairTask(request.params.taskId));
    }
    catch(cause){const response=routingError(reply,cause);if(response)return response;throw cause;}
  });
  app.post<{ Params: { taskId: string }; Body: { controlId?: string } }>('/v1/tasks/:taskId/retry',{schema:{body:controlBodySchema},preValidation:controlPreValidation(options,'retry',controlFields)}, async (request, reply) => {
    const rejected=rejectedControlFields(request.body,controlFields);if(rejected.length)return reply.code(400).send({error:{code:'TASK_CONTROL_UNTRUSTED_FIELD_REJECTED',message:rejected.join(','),retryable:false}});
    try { const principal=await authorize(request,options,'retry',request.params.taskId);const conflict=await controlConflict(options,request.params.taskId,'retry',now,threshold);if(conflict)return conflictReply(reply,conflict);return reply.code(202).send(await controller.retry(request.params.taskId, request.body.controlId ?? `control-${randomUUID()}`,principal)); }
    catch (cause) {
      const retryRejected = cause instanceof TaskRetryRejectedError || (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'TASK_EFFECT_UNKNOWN_REQUIRES_RESOLUTION');
      if (retryRejected) { const error = cause as TaskRetryRejectedError; return reply.code(409).send({ error: { code: error.code, message: error.message, retryable: false } }); }
      const response = routingError(reply, cause); if (response) return response; throw cause;
    }
  });
}
