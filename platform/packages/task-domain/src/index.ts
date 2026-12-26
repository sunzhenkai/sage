import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';
import type { ResolvedRuntimeEnvSnapshot } from './runtime-env.js';

const Id = Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]*$' });
const Timestamp = Type.String({ format: 'date-time' });
const Reference = (scheme: string, id: string) => Type.String({ pattern: `^${scheme}://[^\\s]+$`, maxLength: 2_048, $id: id });

/** Constants remain stable; trusted routing adds a second trusted TaskType and dynamic trusted targets. */
export const TASK_TYPE = 'sage.agent-task.v1' as const;
export const BATCH_TASK_TYPE = 'sage.batch-agent-task.v1' as const;
export const TASK_TYPES = [TASK_TYPE, BATCH_TASK_TYPE] as const;
export const TASK_QUEUE = 'sage-agent-task-v1' as const;
export const TASK_NAMESPACE = 'sage-dev' as const;
export const TASK_TARGET = 'sage-dev-single' as const;
export const TASK_CONTROL_SIGNAL = 'sage.task.control.v1' as const;
export const TASK_STATE_QUERY = 'sage.task.state.v1' as const;

export const TaskTypeIdSchema = Type.Union([Type.Literal(TASK_TYPE), Type.Literal(BATCH_TASK_TYPE)], { $id: 'TaskTypeId.v1' });
export type TaskTypeId = Static<typeof TaskTypeIdSchema>;
export const TaskInputRefSchema = Reference('task-input', 'TaskInputRef.v1');
export const TaskCheckpointRefSchema = Reference('checkpoint', 'TaskCheckpointRef.v1');
export const TaskArtifactRefSchema = Reference('artifact', 'TaskArtifactRef.v1');
export const CredentialRefSchema = Reference('secret', 'TemporalCredentialRef.v1');
export type TaskInputRef = `task-input://${string}`;
export type TaskCheckpointRef = `checkpoint://${string}`;
export type TaskArtifactRef = `artifact://${string}`;
export type CredentialRef = `secret://${string}`;

export const TaskStatusSchema = Type.Union([
  Type.Literal('running'), Type.Literal('paused'), Type.Literal('effect_unknown'),
  Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled')
], { $id: 'TaskStatus.v1' });
export type TaskStatus = Static<typeof TaskStatusSchema>;

export const TaskLifecyclePathSchema = Type.Union([
  Type.Literal('LEGACY_TEMPORAL_TASK'), Type.Literal('DURABLE_COORDINATOR_V2')
], { $id: 'TaskLifecyclePath.v1' });
export type TaskLifecyclePath = Static<typeof TaskLifecyclePathSchema>;
export const TaskOwnerStateSchema = Type.Union([
  Type.Literal('PREPARED'), Type.Literal('STARTING'), Type.Literal('STARTED'),
  Type.Literal('START_UNKNOWN'), Type.Literal('TARGET_UNAVAILABLE'), Type.Literal('RELEASED')
], { $id: 'TaskOwnerState.v1' });
export type TaskOwnerState = Static<typeof TaskOwnerStateSchema>;
export const ProjectionFreshnessSchema = Type.Union([
  Type.Literal('fresh'), Type.Literal('stale'), Type.Literal('unavailable')
], { $id: 'ProjectionFreshness.v1' });

export const TaskControlSchema = Type.Object({
  kind: Type.Union([Type.Literal('pause'), Type.Literal('resume'), Type.Literal('cancel'), Type.Literal('retry')]),
  controlId: Id
}, { additionalProperties: false, $id: 'TaskControl.v1' });
export type TaskControl = Static<typeof TaskControlSchema>;

export const DEFAULT_SLICE_MAX_TOKENS = 1_000_000;
export const MAX_SLICE_MAX_TOKENS = 10_000_000;

export const TaskSliceLimitsSchema = Type.Object({
  maxTurns: Type.Integer({ minimum: 1, maximum: 64 }),
  maxToolCalls: Type.Integer({ minimum: 0, maximum: 64 }),
  // 整次运行累计 input + output 总 token 预算上限（单轮输出仍由 worker 独立封顶）。
  maxTokens: Type.Integer({ minimum: 1, maximum: MAX_SLICE_MAX_TOKENS }),
  // 上限对齐 live provider / ACP 多源采集长任务（活动 startToClose 15 分钟）；echo 执行毫秒级完成不受影响。
  timeoutMs: Type.Integer({ minimum: 100, maximum: 900_000 })
}, { additionalProperties: false, $id: 'TaskSliceLimits.v1' });
export type TaskSliceLimits = Static<typeof TaskSliceLimitsSchema>;

export const WorkflowTargetSnapshotSchema = Type.Object({
  schemaVersion: Type.Literal('1'), snapshotId: Id, routeDecisionId: Id,
  targetId: Id, targetProfileVersion: Id, clusterId: Id, isolationKey: Id,
  endpoint: Type.String({ minLength: 1, maxLength: 512 }), namespace: Id, taskQueue: Id,
  credentialRef: CredentialRefSchema, taskType: TaskTypeIdSchema, taskTypeVersion: Id,
  policyVersion: Id, registryVersion: Id, environment: Type.Union([Type.Literal('development'), Type.Literal('staging'), Type.Literal('production')]),
  region: Id, residency: Id, selectedAt: Timestamp,
  adapterRef: Type.Optional(Type.String({ pattern: '^adapter://[^\\s]+$', maxLength: 2_048 })),
  targetRef: Type.Optional(Type.String({ pattern: '^target://[^\\s]+$', maxLength: 2_048 })),
  runtimeCompatibilityRef: Type.Optional(Type.String({ pattern: '^runtime-compatibility://[^\\s]+$', maxLength: 2_048 })),
  runtimeBuildRef: Type.Optional(Type.String({ pattern: '^runtime://[^\\s]+$', maxLength: 2_048 })),
  requirementsDigest: Type.Optional(Type.String({ pattern: '^sha256:[a-f0-9]{64}$' })),
  routingRationale: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 }))
}, { additionalProperties: false, $id: 'WorkflowTargetSnapshot.v1' });
export type WorkflowTargetSnapshot = Static<typeof WorkflowTargetSnapshotSchema>;

export const CoordinatorTargetSnapshotSchema = Type.Object({
  schemaVersion: Type.Literal('1'), snapshotId: Id, routeDecisionId: Id,
  targetRef: Reference('target', 'CoordinatorTargetRef.v1'),
  adapterRef: Reference('adapter', 'CoordinatorAdapterRef.v1'),
  runtimeCompatibilityRef: Reference('runtime-compatibility', 'RuntimeCompatibilityRef.v1'),
  taskType: TaskTypeIdSchema, taskTypeVersion: Id, policyVersion: Id, registryVersion: Id,
  environment: Type.Union([Type.Literal('development'), Type.Literal('staging'), Type.Literal('production')]),
  region: Id, residency: Id, selectedAt: Timestamp
}, { additionalProperties: false, $id: 'CoordinatorTargetSnapshot.v1' });
export type CoordinatorTargetSnapshot = Static<typeof CoordinatorTargetSnapshotSchema>;
export const isCoordinatorTargetSnapshot = (value: unknown): value is CoordinatorTargetSnapshot => Value.Check(CoordinatorTargetSnapshotSchema, value);
export const assertCoordinatorTargetSnapshot = (value: unknown): asserts value is CoordinatorTargetSnapshot => {
  if (!isCoordinatorTargetSnapshot(value)) throw new Error('COORDINATOR_TARGET_SNAPSHOT_INVALID');
};

export const RouteCandidateEvaluationSchema = Type.Object({
  targetId: Id, targetProfileVersion: Id, eligible: Type.Boolean(),
  reasons: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { maxItems: 32 }),
  health: Type.Union([Type.Literal('healthy'), Type.Literal('degraded'), Type.Literal('unavailable')]),
  capacityAvailable: Type.Integer({ minimum: 0 }), backlog: Type.Integer({ minimum: 0 }),
  priority: Type.Integer(), fallbackRank: Type.Integer({ minimum: 0 })
}, { additionalProperties: false, $id: 'RouteCandidateEvaluation.v1' });
export type RouteCandidateEvaluation = Static<typeof RouteCandidateEvaluationSchema>;

export const RouteDecisionSchema = Type.Object({
  schemaVersion: Type.Literal('1'), decisionId: Id, taskId: Id, taskType: TaskTypeIdSchema,
  tenantId: Id, actorId: Id, contextId: Id, environment: Type.Union([Type.Literal('development'), Type.Literal('staging'), Type.Literal('production')]),
  region: Id, residency: Id, registryVersion: Id, policyVersion: Id,
  requirementsDigest: Type.Optional(Type.String({ pattern: '^sha256:[a-f0-9]{64}$' })),
  candidates: Type.Array(RouteCandidateEvaluationSchema), chosenTargetId: Type.Optional(Id),
  rejectionCode: Type.Optional(Type.Literal('ROUTING_UNAVAILABLE')), explanation: Type.String({ minLength: 1, maxLength: 2_048 }),
  decidedAt: Timestamp
}, { additionalProperties: false, $id: 'RouteDecision.v1' });
export type RouteDecision = Static<typeof RouteDecisionSchema>;

export const AgentTaskWorkflowInputSchema = Type.Object({
  schemaVersion: Type.Literal('1'), taskType: TaskTypeIdSchema, taskId: Id, tenantId: Id,
  workflowId: Id, targetId: Id, inputRef: TaskInputRefSchema,
  sessionId: Type.Optional(Id), runId: Type.Optional(Id), messageId: Type.Optional(Id),
  checkpointRef: Type.Optional(TaskCheckpointRefSchema), attempt: Type.Integer({ minimum: 1, maximum: 1_000 }),
  maxSlices: Type.Integer({ minimum: 1, maximum: 100 }), sliceDelayMs: Type.Integer({ minimum: 1, maximum: 60_000 }),
  slice: TaskSliceLimitsSchema
}, { additionalProperties: false, $id: 'AgentTaskWorkflowInput.v1' });
export type AgentTaskWorkflowInput = Static<typeof AgentTaskWorkflowInputSchema>;
export interface TaskCreateCorrelation { readonly sessionId:string; readonly runId:string; readonly messageId:string }

export const WorkflowStartEnvelopeSchema = Type.Object({
  schemaVersion: Type.Literal('1'), workflowType: Type.Literal('AgentTaskWorkflow'),
  workflowId: Id, taskQueue: Id, snapshotId: Id,
  targetSnapshotDigest: Type.Optional(Type.String({ pattern: '^sha256:[a-f0-9]{64}$' })), input: AgentTaskWorkflowInputSchema
}, { additionalProperties: false, $id: 'WorkflowStartEnvelope.v1' });
export type WorkflowStartEnvelope = Static<typeof WorkflowStartEnvelopeSchema>;

export const TaskRoutingRecordSchema = Type.Object({
  schemaVersion: Type.Literal('1'), tenantId: Id, taskId: Id, workflowId: Id, taskType: TaskTypeIdSchema,
  status: Type.Union([Type.Literal('start_pending'), Type.Literal('started'), Type.Literal('target_unavailable')]),
  snapshot: WorkflowTargetSnapshotSchema, decision: RouteDecisionSchema, startEnvelope: WorkflowStartEnvelopeSchema,
  createdAt: Timestamp, workflowStartedAt: Type.Optional(Timestamp), startFailureCode: Type.Optional(Id),
  lifecyclePath: Type.Optional(TaskLifecyclePathSchema), ownerToken: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
  ownerState: Type.Optional(TaskOwnerStateSchema), startIdempotencyKey: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
  adapterRef: Type.Optional(Type.String({ pattern: '^adapter://[^\\s]+$', maxLength: 2_048 })),
  runtimeRef: Type.Optional(Type.String({ pattern: '^runtime://[^\\s]+$', maxLength: 2_048 })),
  logicalCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
  preparedAt: Type.Optional(Timestamp), startingAt: Type.Optional(Timestamp), ownerAcquiredAt: Type.Optional(Timestamp),
  ownerReleasedAt: Type.Optional(Timestamp), lastOwnerConflictAt: Type.Optional(Timestamp),
  lastStartErrorCode: Type.Optional(Id)
}, { additionalProperties: false, $id: 'TaskRoutingRecord.v1' });
export type TaskRoutingRecord = Static<typeof TaskRoutingRecordSchema>;

export const TaskWorkflowStateSchema = Type.Object({
  schemaVersion: Type.Literal('1'), taskType: TaskTypeIdSchema, taskId: Id, workflowId: Id,
  targetId: Id, attempt: Type.Integer({ minimum: 1 }), status: TaskStatusSchema,
  committedSlices: Type.Integer({ minimum: 0 }), manualRetries: Type.Integer({ minimum: 0 }),
  checkpointRef: Type.Optional(TaskCheckpointRefSchema), artifactRef: Type.Optional(TaskArtifactRefSchema),
  lastControlId: Type.Optional(Id), failureCode: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  failureDetail: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 }))
}, { additionalProperties: false, $id: 'TaskWorkflowState.v1' });
export type TaskWorkflowState = Static<typeof TaskWorkflowStateSchema>;

export const ExecuteAgentSliceInputSchema = Type.Object({
  schemaVersion: Type.Literal('1'), taskType: TaskTypeIdSchema, taskId: Id, tenantId: Id, workflowId: Id, targetId: Id,
  sessionId: Type.Optional(Id), runId: Type.Optional(Id), messageId: Type.Optional(Id),
  attempt: Type.Integer({ minimum: 1 }), sliceNumber: Type.Integer({ minimum: 1, maximum: 100 }),
  /** 手动重试的执行代次；缺省为 1（旧历史与旧二进制一致）。 */
  generation: Type.Optional(Type.Integer({ minimum: 1 })),
  inputRef: TaskInputRefSchema, checkpointRef: Type.Optional(TaskCheckpointRefSchema), limits: TaskSliceLimitsSchema
}, { additionalProperties: false, $id: 'ExecuteAgentSliceInput.v1' });
export type ExecuteAgentSliceInput = Static<typeof ExecuteAgentSliceInputSchema>;

export const AgentSliceResultSchema = Type.Object({
  schemaVersion: Type.Literal('1'), taskId: Id, sliceNumber: Type.Integer({ minimum: 1 }),
  outcome: Type.Union([Type.Literal('committed'), Type.Literal('effect_unknown'), Type.Literal('failed')]), done: Type.Boolean(),
  checkpointRef: Type.Optional(TaskCheckpointRefSchema), artifactRef: Type.Optional(TaskArtifactRefSchema),
  duplicate: Type.Boolean(), detail: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  failureCode: Type.Optional(Type.String({ minLength: 1, maxLength: 128 }))
}, { additionalProperties: false, $id: 'AgentSliceResult.v1' });
export type AgentSliceResult = Static<typeof AgentSliceResultSchema>;

export const TASK_DESCRIPTION_MAX_LENGTH = 2_048;

export const CreateTaskRequestSchema = Type.Object({
  taskId: Id, taskType: Type.Optional(TaskTypeIdSchema), inputRef: TaskInputRefSchema,
  description: Type.Optional(Type.String({ maxLength: TASK_DESCRIPTION_MAX_LENGTH })),
  maxSlices: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  sliceDelayMs: Type.Optional(Type.Integer({ minimum: 1, maximum: 60_000 })), slice: Type.Optional(TaskSliceLimitsSchema)
}, { additionalProperties: false, $id: 'CreateTaskRequest.v1' });
export type CreateTaskRequest = Static<typeof CreateTaskRequestSchema>;

export const TaskProjectionSchema = Type.Object({
  schemaVersion: Type.Literal('1'), taskType: TaskTypeIdSchema, tenantId: Id, taskId: Id, workflowId: Id,
  targetId: Id, attempt: Type.Integer({ minimum: 1 }), status: TaskStatusSchema,
  revision: Type.Integer({ minimum: 0 }), projectionSource: Type.Union([Type.Literal('writer'), Type.Literal('history')]),
  historyEventId: Type.String({ pattern: '^[0-9]+$', maxLength: 20 }),
  checkpointRef: Type.Optional(TaskCheckpointRefSchema), artifactRef: Type.Optional(TaskArtifactRefSchema),
  lastControlId: Type.Optional(Id), projectionUpdatedAt: Timestamp, historyObservedAt: Timestamp,
  lifecyclePath: Type.Optional(TaskLifecyclePathSchema), ownerToken: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
  adapterRef: Type.Optional(Type.String({ pattern: '^adapter://[^\\s]+$', maxLength: 2_048 })),
  runtimeRef: Type.Optional(Type.String({ pattern: '^runtime://[^\\s]+$', maxLength: 2_048 })),
  logicalCursor: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 })),
  authorityReceiptDigest: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  projectionFreshness: Type.Optional(ProjectionFreshnessSchema), freshnessReason: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  lastReconciledAt: Type.Optional(Timestamp), lastRepairId: Type.Optional(Id),
  lastReconciliationError: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  projectionAuditVersion: Type.Optional(Type.Integer({ minimum: 0 })),
  failureCode: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  failureDetail: Type.Optional(Type.String({ minLength: 1, maxLength: 2_048 }))
}, { additionalProperties: false, $id: 'TaskProjection.v1' });
export type TaskProjection = Static<typeof TaskProjectionSchema>;

export type ProjectionFreshness = Static<typeof ProjectionFreshnessSchema>;
export interface TaskQueryResult { readonly workflow: TaskWorkflowState; readonly projection?: TaskProjection; readonly projectionFreshness: ProjectionFreshness; readonly targetSnapshot?: WorkflowTargetSnapshot }

export type SliceClaim =
  | { readonly status: 'claimed' }
  | { readonly status: 'in_progress' }
  | { readonly status: 'cancelled' }
  | { readonly status: 'committed'; readonly result: AgentSliceResult }
  | { readonly status: 'effect_unknown'; readonly result: AgentSliceResult }
  | { readonly status: 'failed'; readonly result: AgentSliceResult };

export interface TaskCommitStore {
  claimSlice(input: ExecuteAgentSliceInput, idempotencyKey: string, ownerToken: string, leaseExpiresAt: string): Promise<SliceClaim>;
  commitSlice(idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void>;
  markEffectUnknown(idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void>;
  markSliceFailed(idempotencyKey: string, ownerToken: string, result: AgentSliceResult, projection: TaskProjection): Promise<void>;
  cancelSlice(idempotencyKey: string, ownerToken: string, projection: TaskProjection): Promise<void>;
  /** 心跳续租；返回 false 表示认领已丢失。实现方可选提供。 */
  renewLease?(idempotencyKey: string, ownerToken: string, leaseExpiresAt: string): Promise<boolean>;
  /** 可重试失败或超时退出时主动归还自己持有的未结算租约；返回 true 表示成功归还。实现方可选提供。 */
  releaseLease?(idempotencyKey: string, ownerToken: string): Promise<boolean>;
}
export interface TaskProjectionStore {
  getProjection(tenantId: string, taskId: string): Promise<TaskProjection | undefined>;
  writeProjection(projection: TaskProjection): Promise<void>;
  backfillProjection(limit?: number): Promise<number>;
  /** 常规投影推进的 Timeline 事件追加；可选——实现方未提供时写入方跳过，不改变投影语义。 */
  appendProjectionEvents?(events: readonly TaskProjectionEvent[]): Promise<number>;
}
export interface TaskStartClaim {
  readonly status: 'claimed' | 'already_claimed' | 'owner_conflict';
  readonly record?: TaskRoutingRecord;
}
export interface TaskRoutingStore {
  reserveTaskStart(record: TaskRoutingRecord): Promise<{ readonly status: 'created' | 'existing'; readonly record: TaskRoutingRecord }>;
  claimTaskStart(tenantId: string, taskId: string, lifecyclePath: TaskLifecyclePath, ownerToken: string, startIdempotencyKey: string): Promise<TaskStartClaim>;
  getTaskRouting(tenantId: string, taskId: string): Promise<TaskRoutingRecord | undefined>;
  markWorkflowStarted(tenantId: string, taskId: string, startedAt: string, ownerToken: string, startIdempotencyKey: string): Promise<void>;
  markTargetUnavailable(tenantId: string, taskId: string, failureCode: string, ownerToken: string, startIdempotencyKey: string): Promise<void>;
  recordRoutingRejection(decision: RouteDecision): Promise<void>;
}
export type TaskStorePort = TaskCommitStore & TaskProjectionStore & TaskRoutingStore & TaskPackageInputStore & TaskRunOutputStore & RunAgentSettingsStore & ProviderConnectionStore & { migrate(): Promise<void>; close(): Promise<void> };

export const isAgentTaskWorkflowInput = (value: unknown): value is AgentTaskWorkflowInput => Value.Check(AgentTaskWorkflowInputSchema, value);
export const isExecuteAgentSliceInput = (value: unknown): value is ExecuteAgentSliceInput => Value.Check(ExecuteAgentSliceInputSchema, value);
export const isAgentSliceResult = (value: unknown): value is AgentSliceResult => Value.Check(AgentSliceResultSchema, value);
export const isTaskProjection = (value: unknown): value is TaskProjection => Value.Check(TaskProjectionSchema, value);
export const isWorkflowTargetSnapshot = (value: unknown): value is WorkflowTargetSnapshot => Value.Check(WorkflowTargetSnapshotSchema, value);
export const isRouteDecision = (value: unknown): value is RouteDecision => Value.Check(RouteDecisionSchema, value);
export const isTaskRoutingRecord = (value: unknown): value is TaskRoutingRecord => Value.Check(TaskRoutingRecordSchema, value);


export const DEFAULT_PROJECTION_FRESHNESS_THRESHOLD_MS = 30_000;
export type TaskProjectionEventKind = 'task' | 'agent';
export interface TaskProjectionEvent {
  readonly schemaVersion: '1'; readonly eventId: string; readonly sourceEventId: string;
  readonly tenantId: string; readonly taskId: string; readonly workflowId: string; readonly targetId: string;
  readonly attempt: number; readonly sequence: number; readonly kind: TaskProjectionEventKind;
  readonly type: string; readonly occurredAt: string; readonly payload: Readonly<Record<string, unknown>>;
}
/** Internal package row vs deliverable file entry in task_artifact_reference. */
export type TaskArtifactRole = 'bundle' | 'file';

export interface TaskArtifactReference {
  readonly artifactId: string; readonly artifactRef: TaskArtifactRef; readonly taskId: string;
  readonly attempt: number; readonly name: string; readonly mediaType: string;
  readonly role: TaskArtifactRole;
  /** Resolved content, present only when the local run-output store holds the body. */
  readonly content?: string;
  readonly encoding?: 'utf-8' | 'base64';
}

export interface OutputFileManifestEntry {
  readonly name: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
}

/** 包运行输入的物化记录：entry prompt + references 清单 + 用户输入，含资产 digest 清单。 */
/** 包运行运行契约：准入时从 Release lock 的任务与 manifest 声明固化——输出契约（schema 文本与产物名清单）与模型路由（执行边界解析函数的输入）。 */
export interface PackageRunContract {
  readonly task?: string;
  readonly schema?: string;
  readonly files?: readonly string[];
  readonly capabilityRefs?: readonly string[];
  readonly modelRoute?: { readonly provider: string; readonly model: string; readonly fallbacks?: readonly string[] };
  readonly appId?: string;
  readonly appName?: string;
  readonly releaseVersion?: string;
  readonly triggerSource?: 'manual' | 'schedule';
  readonly scheduleId?: string;
}

export interface TaskPackageInputRecord {
  readonly tenantId: string;
  readonly taskId: string;
  readonly releaseId: string;
  readonly releaseDigest: string;
  readonly assembledInput: string;
  readonly assetDigests: Readonly<Record<string, string>>;
  readonly runContract?: PackageRunContract;
  readonly resolvedRuntimeEnv?: ResolvedRuntimeEnvSnapshot;
  readonly createdAt: string;
}


/** 包运行 provider 路由解析（准入与 worker 共享的纯函数）：manifest modelRoute 依序精确匹配（优先对齐 provider 名/id + model/fallbacks，其次仅按 model/fallbacks 匹配）优先，运行 agent 设置默认兜底；两来源皆不可用返回 undefined（fail-closed）。返回的 modelId 是本次运行实际使用的模型。 */
export function resolvePackageRunConnection(
  route: PackageRunContract['modelRoute'],
  registry: readonly ProviderConnectionRecord[],
  settingsConnectionId: string | undefined
): { readonly source: 'manifest' | 'settings'; readonly connectionId: string; readonly modelId: string } | undefined {
  if (route !== undefined) {
    const targetProvider = route.provider?.trim().toLowerCase();
    for (const model of [route.model, ...(route.fallbacks ?? [])]) {
      if (targetProvider) {
        const providerMatched = registry.find((item) =>
          item.enabled && item.credentialPresent &&
          (item.providerName?.toLowerCase() === targetProvider || item.id.toLowerCase() === targetProvider) &&
          connectionModels(item).includes(model));
        if (providerMatched !== undefined) return { source: 'manifest', connectionId: providerMatched.id, modelId: model };
      }
      const entry = registry.find((item) => item.enabled && item.credentialPresent && connectionModels(item).includes(model));
      if (entry !== undefined) return { source: 'manifest', connectionId: entry.id, modelId: model };
    }
  }
  if (settingsConnectionId === undefined) return undefined;
  const entry = registry.find((item) => item.id === settingsConnectionId && item.enabled && item.credentialPresent);
  return entry === undefined ? undefined : { source: 'settings', connectionId: entry.id, modelId: entry.modelId };
}

export interface TaskPackageInputStore {
  /** 创建型写入：同 (tenant, taskId) 已存在且内容一致则返回 existing，否则冲突。 */
  writePackageInput(record: TaskPackageInputRecord): Promise<{ readonly status: 'stored' | 'existing' }>;
  getPackageInput(tenantId: string, taskId: string): Promise<TaskPackageInputRecord | undefined>;
}

/** 只读运行清单查询：按 release 聚合 task_package_input，用于 App 运行历史。 */
export interface TaskPackageRunIndexFilter {
  readonly releaseIds: readonly string[];
  readonly limit: number;
  readonly taskName?: string;
  readonly scheduleId?: string;
  readonly source?: 'manual' | 'schedule';
}
export interface TaskPackageRunIndexEntry {
  readonly taskId: string;
  readonly releaseId: string;
  readonly releaseDigest: string;
  readonly createdAt: string;
  readonly taskName?: string;
  readonly scheduleId?: string;
  readonly triggerSource?: 'manual' | 'schedule';
}
export interface TaskPackageRunIndexStore {
  listPackageRuns(tenantId: string, filter: TaskPackageRunIndexFilter): Promise<readonly TaskPackageRunIndexEntry[]>;
}

/** 包运行输出的物化记录：slice 提交成功后由 worker 写入，按 (tenant, task) 取回。 */
export interface TaskRunOutputRecord {
  readonly tenantId: string;
  readonly taskId: string;
  readonly artifactRef: TaskArtifactRef;
  /** 存量文本行；新 run 以 packageBytes 为权威产物。 */
  readonly output?: string;
  readonly packageBytes?: Uint8Array;
  readonly fileManifest?: readonly OutputFileManifestEntry[];
  readonly mediaType: string;
  /** 任务声明的产物名清单（manifest output.files）：物化时按名登记为可取回引用。 */
  readonly files?: readonly string[];
  readonly createdAt: string;
}

export interface TaskRunOutputStore {
  /** 幂等写入：同 (tenant, taskId) 且内容一致返回 existing，内容不一致抛冲突错误。 */
  writeRunOutput(record: TaskRunOutputRecord): Promise<{ readonly status: 'stored' | 'existing' }>;
  getRunOutput(tenantId: string, taskId: string): Promise<TaskRunOutputRecord | undefined>;
}

/** 运行 agent 设置记录：per-tenant 单例、非密钥；providerConnectionId 与 harnixSettings 至少其一存在。无行 = unset。 */
export interface RunAgentSettingsRecord {
  readonly tenantId: string;
  readonly providerConnectionId?: string;
  readonly harnixSettings?: unknown;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

export interface RunAgentSettingsStore {
  getRunAgentSettings(tenantId: string): Promise<RunAgentSettingsRecord | undefined>;
  upsertRunAgentSettings(record: RunAgentSettingsRecord): Promise<{ readonly status: 'stored' | 'existing' }>;
}

/** 部署 env 引导条目的固定 id：SAGE_BOOTSTRAP_PROVIDER_API_KEY 非空时由 agent-api 启动幂等 upsert。 */
export const DEPLOYMENT_ENV_CONNECTION_ID = 'deployment-env-default';

/** 受信 provider 条目来源：user=经 API 创建，deployment-env=启动时从受信 env 幂等引导。 */
export type ProviderConnectionSource = 'user' | 'deployment-env';
export type ProviderConnectionAdapterKind = 'openai-compatible' | 'anthropic';

/** 受信 provider 条目：元数据 + 凭据在场派生布尔；密文只存在于 provider_credentials 表，永不进入本记录。 */
export interface ProviderConnectionRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly source: ProviderConnectionSource;
  readonly adapterKind: ProviderConnectionAdapterKind;
  readonly baseUrl: string;
  /** 默认模型：未显式选择模型时使用；恒属于 models。 */
  readonly modelId: string;
  /** 允许的模型 id 列表（含 modelId）；缺省（存量记录）按 [modelId] 解释，读取请用 connectionModels()。 */
  readonly models?: readonly string[];
  readonly providerName?: string;
  readonly modelName?: string;
  readonly enabled: boolean;
  readonly credentialPresent: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

/** 密封凭据：调用方（持 SecretBackend 的装配层）密封后提交，存储只见密文与 key version。 */
export interface ProviderCredentialSealed {
  readonly ciphertext: Buffer;
  readonly keyVersion: number;
  readonly updatedAt: string;
}

/** 条目创建/更新输入：credential 可选以支持只改元数据；轮换 key 即替换 credential。 */
export interface ProviderConnectionWrite {
  readonly name: string;
  readonly source: ProviderConnectionSource;
  readonly adapterKind: ProviderConnectionAdapterKind;
  readonly baseUrl: string;
  readonly modelId: string;
  /** 允许的模型 id 列表；缺省 = [modelId]。存储前经 normalizeConnectionModels 归一（去重、含默认模型）。 */
  readonly models?: readonly string[];
  readonly providerName?: string;
  readonly modelName?: string;
  readonly enabled: boolean;
  readonly updatedBy?: string;
  readonly credential?: ProviderCredentialSealed;
}

/** 单条目允许的模型数上限与模型 id 长度上限（API 与存储层共用）。 */
export const PROVIDER_CONNECTION_MAX_MODELS = 64;
export const PROVIDER_CONNECTION_MODEL_ID_MAX_LENGTH = 256;

const isModelId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= PROVIDER_CONNECTION_MODEL_ID_MAX_LENGTH;

/**
 * 归一条目模型列表：默认模型恒在首位，其余按输入顺序去重（trim 后比较）。
 * 输入非法（非字符串、空串、超长、超出上限）返回 undefined，由调用方拒绝。
 */
export function normalizeConnectionModels(modelId: string, models: readonly unknown[] | undefined): readonly string[] | undefined {
  if (!isModelId(modelId)) return undefined;
  const result: string[] = [modelId];
  for (const item of models ?? []) {
    if (!isModelId(item)) return undefined;
    const trimmed = item.trim();
    if (!result.includes(trimmed)) result.push(trimmed);
  }
  return result.length > PROVIDER_CONNECTION_MAX_MODELS ? undefined : result;
}

/** 条目的有效模型列表：存量记录（无 models）按 [modelId] 解释，且默认模型恒包含在内。 */
export function connectionModels(record: Pick<ProviderConnectionRecord, 'modelId' | 'models'>): readonly string[] {
  const result: string[] = [record.modelId];
  for (const item of record.models ?? []) if (typeof item === 'string' && item.length > 0 && !result.includes(item)) result.push(item);
  return result;
}

/** 解析一次运行使用的模型：未指定 → 默认模型；指定但不在允许列表 → undefined（调用方拒绝）。 */
export function resolveConnectionModel(record: Pick<ProviderConnectionRecord, 'modelId' | 'models'>, requested: string | undefined): string | undefined {
  if (requested === undefined) return record.modelId;
  return connectionModels(record).includes(requested) ? requested : undefined;
}

export interface ProviderConnectionStore {
  listProviderConnections(tenantId: string): Promise<readonly ProviderConnectionRecord[]>;
  getProviderConnection(tenantId: string, id: string): Promise<ProviderConnectionRecord | undefined>;
  createProviderConnection(tenantId: string, id: string, write: ProviderConnectionWrite, createdAt: string): Promise<ProviderConnectionRecord>;
  updateProviderConnection(tenantId: string, id: string, write: ProviderConnectionWrite, updatedAt: string): Promise<ProviderConnectionRecord | undefined>;
  /** 执行边界专用：取密封凭据（不校验 enabled，由调用方决定语义）；不存在返回 undefined。 */
  getProviderCredential(tenantId: string, id: string): Promise<ProviderCredentialSealed | undefined>;
  deleteProviderConnection(tenantId: string, id: string): Promise<boolean>;
}

export const SSH_TARGET_ALIAS_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SSH_CUSTOM_CHECK_NAME_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export interface SshCredentialSealed {
  readonly ciphertext: Buffer;
  readonly keyVersion: number;
  readonly updatedAt: string;
}

export interface SshTargetRecord {
  readonly tenantId: string;
  readonly alias: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly knownHostEntry?: string;
  readonly customChecks: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly credentialPresent: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface SshTargetWrite {
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly knownHostEntry?: string;
  readonly customChecks?: Readonly<Record<string, string>>;
  readonly enabled: boolean;
  readonly updatedBy?: string;
  readonly credential?: SshCredentialSealed;
}

export interface SshTargetStore {
  listSshTargets(tenantId: string): Promise<readonly SshTargetRecord[]>;
  getSshTarget(tenantId: string, alias: string): Promise<SshTargetRecord | undefined>;
  upsertSshTarget(tenantId: string, alias: string, write: SshTargetWrite, nowIso: string): Promise<SshTargetRecord>;
  getSshCredential(tenantId: string, alias: string): Promise<SshCredentialSealed | undefined>;
  deleteSshTarget(tenantId: string, alias: string): Promise<boolean>;
}

export const NET_PROBE_RULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface NetProbeRuleRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly pattern: string;
  readonly ports: readonly number[];
  readonly enabled: boolean;
  readonly description?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface NetProbeRuleWrite {
  readonly pattern: string;
  readonly ports: readonly number[];
  readonly enabled: boolean;
  readonly description?: string;
  readonly updatedBy?: string;
}

export interface NetProbeRuleStore {
  listNetProbeRules(tenantId: string): Promise<readonly NetProbeRuleRecord[]>;
  upsertNetProbeRule(tenantId: string, id: string, write: NetProbeRuleWrite, nowIso: string): Promise<NetProbeRuleRecord>;
  deleteNetProbeRule(tenantId: string, id: string): Promise<boolean>;
}
export type ProjectionStaleReason = 'age_threshold_exceeded' | 'history_ahead' | 'target_unavailable' | 'projection_unavailable';
export interface TaskProjectionView {
  readonly taskId: string; readonly taskType: TaskTypeId; readonly workflowId: string; readonly targetId: string;
  readonly attempt: number; readonly status: TaskStatus; readonly revision: number;
  readonly description?: string;
  readonly createdAt?: string; readonly startedAt?: string; readonly completedAt?: string; readonly durationMs?: number;
  readonly lifecyclePath?: TaskLifecyclePath; readonly requestedLifecycle?: TaskStatus; readonly effectiveLifecycle?: TaskStatus;
  readonly ownerRef?: `owner://${string}`;
  readonly projectionUpdatedAt?: string; readonly freshness: ProjectionFreshness; readonly staleReason?: ProjectionStaleReason;
  readonly targetSnapshot: WorkflowTargetSnapshot; readonly sessionId?:string; readonly runId?:string; readonly messageId?:string;
  readonly checkpointRef?: TaskCheckpointRef; readonly artifactRef?: TaskArtifactRef;
  readonly failureCode?: string; readonly failureDetail?: string;
}
export interface TaskListFilter { readonly status?: TaskStatus; readonly taskType?: TaskTypeId; readonly environment?: WorkflowTargetSnapshot['environment']; readonly limit?: number }
export interface ProjectionRepairAudit {
  readonly repairId: string; readonly tenantId: string; readonly taskId: string; readonly workflowId: string;
  readonly targetId: string; readonly snapshotId: string; readonly observedHistoryEventId: string;
  readonly outcome: 'repaired' | 'noop' | 'retryable_failure'; readonly retryable: boolean;
  readonly repairedEventCount: number; readonly previousRevision?: number; readonly repairedRevision?: number;
  readonly failureCode?: 'TARGET_CLUSTER_UNAVAILABLE' | 'HISTORY_READ_FAILED' | 'EVENT_APPEND_FAILED' | 'PROJECTION_WRITE_FAILED' | 'AUDIT_WRITE_FAILED'; readonly repairedAt: string;
}
export interface ReconciliationCandidate { readonly routing: TaskRoutingRecord; readonly projection?: TaskProjection }
export interface TaskProjectionQueryStore {
  listTaskViews(tenantId: string, filter: TaskListFilter, now: Date, freshnessThresholdMs: number): Promise<readonly TaskProjectionView[]>;
  getTaskView(tenantId: string, taskId: string, now: Date, freshnessThresholdMs: number): Promise<TaskProjectionView | undefined>;
  updateTaskDescription?(tenantId: string, taskId: string, description: string | null): Promise<boolean>;
  listTaskEvents(tenantId: string, taskId: string): Promise<readonly TaskProjectionEvent[]>;
  /** Deliverable file rows only (`role=file`); internal packages are excluded. */
  listTaskArtifacts(tenantId: string, taskId: string): Promise<readonly TaskArtifactReference[]>;
  getTaskArtifact(tenantId: string, taskId: string, artifactId: string): Promise<TaskArtifactReference | undefined>;
  getTaskArtifactBundle(tenantId: string, taskId: string): Promise<TaskArtifactReference | undefined>;
}
export interface TaskReconciliationStore extends TaskProjectionStore, TaskProjectionQueryStore {
  listReconciliationCandidates(tenantId: string, limit: number, now: Date, freshnessThresholdMs: number): Promise<readonly ReconciliationCandidate[]>;
  appendProjectionEvents(events: readonly TaskProjectionEvent[]): Promise<number>;
  /** Atomically advances the History-authoritative projection and records a durable audit outbox item. */
  writeProjectionWithRepairAudit(projection: TaskProjection, audit: ProjectionRepairAudit): Promise<ProjectionRepairAudit>;
  getPendingRepairAudit(tenantId: string, taskId: string): Promise<ProjectionRepairAudit | undefined>;
  completePendingRepairAudit(repairId: string): Promise<void>;
  appendRepairAudit(audit: ProjectionRepairAudit): Promise<void>;
  listRepairAudits(tenantId: string, taskId: string): Promise<readonly ProjectionRepairAudit[]>;
  /** 回收超过阈值的未结算认领；返回回收数量。 */
  expireStaleClaims?(olderThanMs: number): Promise<number>;
}

export interface TaskLifecycleAdmissionPolicy {
  readonly v2Enabled: boolean;
}
export interface TaskLifecycleAdmissionDecision {
  readonly lifecyclePath: TaskLifecyclePath;
  readonly reason: 'v2_enabled_new_task' | 'legacy_enabled_new_task' | 'existing_owner_preserved';
  readonly ownerState?: TaskOwnerState;
}
/**
 * Selects an owner only before a task has a persisted routing record. Any existing
 * record, including START_UNKNOWN, remains bound to its original lifecycle path.
 */
export function decideTaskLifecycleAdmission(
  policy: TaskLifecycleAdmissionPolicy,
  existing?: Pick<TaskRoutingRecord, 'lifecyclePath' | 'ownerState'>
): TaskLifecycleAdmissionDecision {
  if (existing !== undefined) return {
    lifecyclePath: existing.lifecyclePath ?? 'LEGACY_TEMPORAL_TASK',
    reason: 'existing_owner_preserved',
    ...(existing.ownerState === undefined ? {} : { ownerState: existing.ownerState })
  };
  return policy.v2Enabled
    ? { lifecyclePath: 'DURABLE_COORDINATOR_V2', reason: 'v2_enabled_new_task' }
    : { lifecyclePath: 'LEGACY_TEMPORAL_TASK', reason: 'legacy_enabled_new_task' };
}

export * from './runtime-env.js';
