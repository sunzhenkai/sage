import { createHash } from 'node:crypto';
import { sha256Digest, type AgentExecutionEnvelope, type AgentTaskSpec, type ContentDigest } from '@sage/agent-contracts';
import type { AgentTaskSpecStorePort } from '@sage/platform-ports';
import {
  commitAdmissionSpec,
  issueAdmissionEnvelope,
  type AdmissionAuditOutboxPortV1,
  type AdmissionAuditRecordV1,
  type AdmissionIdempotencyRecordV1,
  type AdmissionIdempotencyStoreV1,
  type AdmissionSpecDraftV1,
} from './index.js';

/**
 * 包运行 admission：把已登记的 Release（含 manifest 摘要）映射为 canonical AgentTaskSpec，
 * 复用 create-only putSpec 与 envelope 签发，并以 (tenant, idempotencyKey) 幂等。
 * 本模块不依赖 agent-package-release / agent-release-registry，输入均为纯数据。
 */

/** v2 归一化声明（结构镜像 agent-package-release 的 compiler 归一化形；v1 包不出现这些键）。 */
export interface PackageRunInputDeclaration {
  readonly name: string;
  readonly type: 'string' | 'enum' | 'number';
  readonly enum?: readonly (string | number)[];
  readonly default?: string | number;
  readonly required: boolean;
}

export interface PackageRunDataSourceDeclaration {
  readonly name: string;
  readonly ref: string;
  readonly url: string;
  readonly maxBytes: number;
  readonly onFailure: 'fail' | 'markMissing';
}

export type PackageRunTaskParamBinding =
  | { readonly kind: 'input'; readonly input: string }
  | { readonly kind: 'literal'; readonly value: string | number };

export interface PackageRunSchedulePreflightDeclaration {
  readonly kind: 'http-json';
  readonly url: string;
  readonly method: 'GET' | 'HEAD';
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly jsonPath: string;
  readonly equals?: string | number | boolean;
  readonly in?: readonly (string | number | boolean)[];
  readonly onError: 'run' | 'skip' | 'fail';
}

export type PackageRunTaskDefaultScheduleTrigger =
  | { readonly kind: 'cron'; readonly expression: string; readonly timezone: string }
  | { readonly kind: 'interval'; readonly everyMs: number };

export interface PackageRunTaskDefaultScheduleDeclaration {
  readonly scheduleId: string;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly trigger: PackageRunTaskDefaultScheduleTrigger;
  readonly overlapPolicy: 'SKIP' | 'ALLOW' | 'BUFFER_ONE';
  readonly misfirePolicy: 'SKIP' | 'CATCH_UP_ONE';
  readonly budgetRunsPerDay: number;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly preflight?: PackageRunSchedulePreflightDeclaration;
}

export interface PackageRunTaskDeclaration {
  readonly name: string;
  readonly description?: string;
  readonly entry: string;
  readonly references?: readonly string[];
  readonly inputs?: readonly PackageRunInputDeclaration[];
  readonly params: readonly { readonly name: string; readonly from: PackageRunTaskParamBinding }[];
  readonly budgets?: { readonly maxTokens?: number; readonly maxToolCalls?: number; readonly maxTurns?: number; readonly maxDurationMs?: number };
  readonly modelRoute?: { readonly provider: string; readonly model: string; readonly fallbacks?: readonly string[] };
  readonly capabilityRefs?: readonly string[];
  readonly dataSources?: readonly PackageRunDataSourceDeclaration[];
  readonly defaultSchedule?: PackageRunTaskDefaultScheduleDeclaration;
  readonly output: { readonly schema?: string; readonly files?: readonly string[] };
}

export interface EffectiveTaskConfig {
  readonly entry: string;
  readonly references?: readonly string[];
  readonly inputs: readonly PackageRunInputDeclaration[];
  readonly budgets?: PackageRunManifestSummary['budgets'];
  readonly modelRoute: PackageRunManifestSummary['modelRoute'];
  readonly capabilityRefs: readonly string[];
  readonly dataSources: readonly PackageRunDataSourceDeclaration[];
}

/** 合并顶层与子任务 inputs：同名参数子任务覆盖顶层，其余保持声明顺序。 */
export function mergeEffectiveTaskInputs(
  manifestInputs?: readonly PackageRunInputDeclaration[],
  taskInputs?: readonly PackageRunInputDeclaration[]
): readonly PackageRunInputDeclaration[] {
  const top = manifestInputs ?? [];
  const sub = taskInputs ?? [];
  if (sub.length === 0) return top;
  if (top.length === 0) return sub;
  const byName = new Map<string, PackageRunInputDeclaration>();
  for (const decl of top) byName.set(decl.name, decl);
  for (const decl of sub) byName.set(decl.name, decl);
  return [...byName.values()];
}

/** 计算某个子任务的生效配置（缺省字段回落顶层 manifest，预算按字段合并）。 */
export function resolveEffectiveTaskConfig(
  manifest: PackageRunManifestSummary,
  selectedTask?: PackageRunTaskDeclaration
): EffectiveTaskConfig {
  const budgets = selectedTask?.budgets === undefined
    ? manifest.budgets
    : { ...(manifest.budgets ?? {}), ...selectedTask.budgets };
  return {
    entry: selectedTask?.entry ?? manifest.entry,
    ...(selectedTask?.references === undefined ? {} : { references: selectedTask.references }),
    inputs: mergeEffectiveTaskInputs(manifest.inputs, selectedTask?.inputs),
    ...(budgets === undefined ? {} : { budgets }),
    modelRoute: selectedTask?.modelRoute ?? manifest.modelRoute,
    capabilityRefs: selectedTask?.capabilityRefs ?? manifest.capabilityRefs,
    dataSources: selectedTask?.dataSources ?? manifest.dataSources ?? [],
  };
}

/** 校验并解析目标子任务的调用入参（支持顶层 + 子任务合并后的 inputs）。 */
export function validateAndResolveTaskParams(
  effectiveInputs: readonly PackageRunInputDeclaration[],
  providedParams: Readonly<Record<string, string | number>>,
  selectedTask?: PackageRunTaskDeclaration
): {
  readonly violations: readonly string[];
  readonly resolvedParams: readonly { readonly name: string; readonly value: string | number }[];
} {
  const violations: string[] = [];
  for (const key of Object.keys(providedParams)) {
    if (!effectiveInputs.some((declaration) => declaration.name === key)) {
      violations.push(
        `Unknown param '${key}'; declared inputs: ${effectiveInputs.length === 0 ? '(none)' : effectiveInputs.map((d) => d.name).join(', ')}`
      );
    }
  }
  const resolvedInputValues = new Map<string, string | number>();
  for (const declaration of effectiveInputs) {
    const raw = providedParams[declaration.name];
    if (raw === undefined) {
      if (declaration.default !== undefined) {
        resolvedInputValues.set(declaration.name, declaration.default);
      } else if (declaration.required) {
        violations.push(`Param '${declaration.name}' is required and has no default`);
      }
      continue;
    }
    if (declaration.type === 'number' && typeof raw !== 'number') {
      violations.push(`Param '${declaration.name}' must be a number`);
      continue;
    }
    if (declaration.type === 'string' && typeof raw !== 'string') {
      violations.push(`Param '${declaration.name}' must be a string`);
      continue;
    }
    if (declaration.type === 'enum' && !(declaration.enum ?? []).includes(raw)) {
      violations.push(`Param '${declaration.name}' must be one of: ${(declaration.enum ?? []).map((v) => String(v)).join(', ')}`);
      continue;
    }
    resolvedInputValues.set(declaration.name, raw);
  }
  const resolvedParams = (selectedTask?.params ?? [])
    .map((binding) =>
      binding.from.kind === 'input'
        ? { name: binding.name, value: resolvedInputValues.get(binding.from.input) }
        : { name: binding.name, value: binding.from.value }
    )
    .filter((param): param is { readonly name: string; readonly value: string | number } => param.value !== undefined);
  return { violations, resolvedParams };
}

export interface PackageRunManifestSummary {
  readonly id: string;
  readonly version: string;
  readonly entry: string;
  readonly modelRoute: { readonly provider: string; readonly model: string; readonly fallbacks?: readonly string[] };
  readonly skillRefs: readonly string[];
  readonly capabilityRefs: readonly string[];
  readonly budgets?: { readonly maxTokens?: number; readonly maxToolCalls?: number; readonly maxTurns?: number; readonly maxDurationMs?: number };
  readonly inputs?: readonly PackageRunInputDeclaration[];
  readonly dataSources?: readonly PackageRunDataSourceDeclaration[];
  readonly tasks?: readonly PackageRunTaskDeclaration[];
}

export interface PackageRunReleaseIdentity {
  readonly releaseRef: string;
  readonly releaseId: string;
  readonly releaseDigest: string;
  readonly packageId: string;
  readonly packageVersion: string;
  readonly ownerRef: string;
  readonly engineIds: readonly string[];
  readonly kernelContractMajor: number;
}

export interface PackageRunAdmissionInput {
  readonly tenantId: string;
  readonly principalRef: string;
  readonly taskId: string;
  readonly runId: string;
  readonly attemptId: string;
  readonly release: PackageRunReleaseIdentity;
  readonly manifest: PackageRunManifestSummary;
  readonly inputDigest: ContentDigest;
  /** 显式请求幂等键（HTTP Idempotency-Key）：提供时以 (tenant, key) 定界重试，同键跨输入即冲突；
   *  缺省保持 (tenant, releaseId, inputDigest) 确定性派生（schedule 触发依赖该性质保证同 occurrence 幂等）。 */
  readonly requestIdempotencyKey?: string;
  readonly admittedAt: string;
  readonly specStore: AgentTaskSpecStorePort;
  readonly auditOutbox: AdmissionAuditOutboxPortV1;
  readonly idempotencyStore: AdmissionIdempotencyStoreV1;
  readonly correlationIds?: Readonly<Record<string, string>>;
  readonly environment?: 'local' | 'development' | 'staging' | 'production';
}

export interface PackageRunAdmissionResult {
  readonly status: 'admitted' | 'existing';
  readonly admissionId: string;
  readonly spec: AgentTaskSpec;
  readonly envelope: AgentExecutionEnvelope;
  readonly inputDigest: ContentDigest;
}

export interface PackageRunInputDigestExtras {
  readonly task?: string;
  readonly params?: readonly { readonly name: string; readonly value: string | number }[];
  readonly snapshots?: readonly { readonly name: string; readonly url: string; readonly content: string; readonly unavailableReason?: string }[];
}

export function packageRunInputDigest(
  userInput: string,
  releaseDigest: string,
  assetDigests: Readonly<Record<string, string>>,
  extras?: PackageRunInputDigestExtras
): ContentDigest {
  // v1 调用（无 extras）的 digest 输入保持逐字节不变；extras 仅在出现时参与哈希。
  if (extras === undefined) {
    return sha256Digest({ releaseDigest, userInput, assetDigests: Object.keys(assetDigests).sort().map((key) => [key, assetDigests[key]]) });
  }
  return sha256Digest({
    releaseDigest, userInput,
    assetDigests: Object.keys(assetDigests).sort().map((key) => [key, assetDigests[key]]),
    ...(extras.task === undefined ? {} : { task: extras.task }),
    ...(extras.params === undefined || extras.params.length === 0 ? {} : { params: extras.params.map((param) => [param.name, String(param.value)]) }),
    ...(extras.snapshots === undefined || extras.snapshots.length === 0 ? {} : { snapshots: extras.snapshots.map((snapshot) => [snapshot.name, snapshot.url, sha256Digest(snapshot.content)]) })
  });
}

/** 幂等键：显式请求键（Idempotency-Key）按 (tenant, key) 全局定界——同键重试命中同一准入；
 *  未提供时按 (tenant, releaseId, inputDigest) 确定性派生（schedule 触发依赖此性质）。
 *  手动运行「每次请求即新任务」由调用方为无头请求传一次性请求键表达，输入摘要仅入 requestDigest 供审计/冲突校验。 */
export function packageRunIdempotencyKey(tenantId: string, releaseId: string, inputDigest: string, requestKey?: string): string {
  if (requestKey !== undefined) {
    return createHash('sha256').update(`${tenantId}\u0000release-run:request\u0000${requestKey}`).digest('hex');
  }
  return createHash('sha256').update(`${tenantId}\u0000${releaseId}\u0000${inputDigest}`).digest('hex');
}

export const DEFAULT_PACKAGE_MAX_TOKENS = 1_000_000;
export const MAX_PACKAGE_MAX_TOKENS = 10_000_000;

function buildSpecDraft(input: PackageRunAdmissionInput): AdmissionSpecDraftV1 {
  const goalRef = `goal://package/${input.release.packageId}/${input.release.packageVersion}/${input.manifest.entry}`;
  const skillRefs = [...input.manifest.skillRefs];
  const budget = input.manifest.budgets;
  const maxTokens = budget?.maxTokens ?? DEFAULT_PACKAGE_MAX_TOKENS;
  const maxToolCalls = budget?.maxToolCalls ?? 32;
  return {
    schemaVersion: '1',
    specRef: `spec://package/${input.taskId}/${input.attemptId}`,
    taskId: input.taskId,
    runId: input.runId,
    attemptId: input.attemptId,
    releaseRef: input.release.releaseRef,
    releaseDigest: input.release.releaseDigest,
    principalRef: input.principalRef,
    tenantId: input.tenantId,
    goalRef,
    engineId: input.release.engineIds[0] ?? 'engine-local',
    skillRefs,
    modelRouteRef: `model://${input.manifest.modelRoute.provider}/${input.manifest.modelRoute.model}`,
    contextPlanRef: 'context://package/empty',
    capabilityGrantRef: input.manifest.capabilityRefs[0] ?? 'grant://package/events',
    executionPolicyRef: 'policy://package/bounded',
    boundsRef: `bounds://package/${input.release.packageId}/${maxTokens}/${maxToolCalls}`,
    governanceRef: 'governance://package/default',
    admittedAt: input.admittedAt,
  };
}

function isPackageRunSpec(spec: AgentTaskSpec): boolean {
  return spec !== null && typeof spec === 'object' && typeof spec.specRef === 'string' && spec.specRef.startsWith('spec://package/');
}

function existingResponse(
  record: Extract<AdmissionIdempotencyRecordV1, { readonly status: 'admitted' }>,
  inputDigest: ContentDigest
): PackageRunAdmissionResult {
  return { status: 'existing', admissionId: record.admissionId, spec: record.spec, envelope: record.envelope, inputDigest };
}

export async function admitPackageRun(input: PackageRunAdmissionInput): Promise<PackageRunAdmissionResult> {
  const idempotencyKey = packageRunIdempotencyKey(input.tenantId, input.release.releaseId, input.inputDigest, input.requestIdempotencyKey);
  const admissionId = `admission-${input.taskId}-${input.attemptId}`;
  // 显式请求键跨输入复用即冲突（同键必须绑定同一解析输入）；确定性键本身已含 digest，不会出现该分叉。
  const keyedDigestMismatch = (record: AdmissionIdempotencyRecordV1): boolean =>
    input.requestIdempotencyKey !== undefined && record.requestDigest !== input.inputDigest;

  const existing = await input.idempotencyStore.get({ tenantId: input.tenantId, idempotencyKey });
  if (existing !== undefined) {
    if (keyedDigestMismatch(existing)) throw new Error('PACKAGE_RUN_ADMISSION_IDEMPOTENCY_CONFLICT');
    if (existing.status === 'admitted' && isPackageRunSpec(existing.spec)) return existingResponse(existing, input.inputDigest);
    throw new Error('PACKAGE_RUN_ADMISSION_IDEMPOTENCY_CONFLICT');
  }

  const processing: AdmissionIdempotencyRecordV1 = {
    schemaVersion: '1', tenantId: input.tenantId, idempotencyKey, requestDigest: input.inputDigest,
    admissionId, status: 'processing',
  };
  const claimed = await input.idempotencyStore.putIfAbsent({ record: processing });
  if (claimed.status === 'existing') {
    if (keyedDigestMismatch(claimed.record)) throw new Error('PACKAGE_RUN_ADMISSION_IDEMPOTENCY_CONFLICT');
    if (claimed.record.status === 'admitted' && isPackageRunSpec(claimed.record.spec)) return existingResponse(claimed.record, input.inputDigest);
    throw new Error('PACKAGE_RUN_ADMISSION_IDEMPOTENCY_CONFLICT');
  }

  const draft = buildSpecDraft(input);
  const committed = await commitAdmissionSpec({ tenantId: input.tenantId, draft, specStore: input.specStore });

  const auditRecord: AdmissionAuditRecordV1 = {
    schemaVersion: '1',
    auditRef: `audit://${input.tenantId}/${input.taskId}/${input.attemptId}`,
    tenantId: input.tenantId,
    admissionId,
    attemptId: input.attemptId,
    stage: 'SPEC',
    outcome: 'accepted',
    subjectDigest: committed.spec.specDigest as ContentDigest,
    occurredAt: input.admittedAt,
  };
  await input.auditOutbox.append({ tenantId: input.tenantId, record: auditRecord });

  const admitted = await issueAdmissionEnvelope({
    tenantId: input.tenantId,
    admissionId,
    invocationId: input.taskId,
    spec: committed.spec,
    specStore: input.specStore,
    auditRecords: [auditRecord],
    outbox: input.auditOutbox,
    ...(input.correlationIds === undefined ? {} : { correlationIds: input.correlationIds }),
  });

  const terminal: Extract<AdmissionIdempotencyRecordV1, { readonly status: 'admitted' }> = {
    schemaVersion: '1', tenantId: input.tenantId, idempotencyKey, requestDigest: input.inputDigest,
    admissionId, status: 'admitted', spec: committed.spec, envelope: admitted.envelope,
  };
  await input.idempotencyStore.putTerminal({ record: terminal });

  return { status: 'admitted', admissionId, spec: committed.spec, envelope: admitted.envelope, inputDigest: input.inputDigest };
}
