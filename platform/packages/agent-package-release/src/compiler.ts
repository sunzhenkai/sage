import {
  buildAgentPackageLockV1,
  buildAgentPackageReleaseV1,
  buildAgentPackageSupplyChainEvidenceV1,
  hashAgentPackageV1,
  type AgentPackageLockV1,
  type AgentPackageV1,
} from './index.js';
import { canonicalJson, sha256Digest } from '@sage/agent-contracts';
import type { LoadedSourcePackage } from './source-loader.js';
import { MAX_SOURCE_DATA_SOURCE_BYTES, type AgentSourceManifest } from './source-manifest.js';

/**
 * 源包域：本地编译器。消费源包校验结果，产出 canonical 的 AgentPackageRelease.v1。
 * provenance 必填字段使用确定性本地占位（compilerBuild='local-dev'），语义保留，值可复现。
 */

export const LOCAL_COMPILER_BUILD = 'local-dev' as const;
export const LOCAL_COMPILER_REF = 'compiler://local/agent-package-release' as const;
export const LOCAL_COMPILER_DIGEST = sha256Digest({ compilerRef: LOCAL_COMPILER_REF, build: LOCAL_COMPILER_BUILD });
export const LOCAL_PACKAGE_REF = (tenantId: string, packageId: string): string =>
  `package://${tenantId}/${packageId}`;

export interface AssetLockEntryV1 {
  readonly relativePath: string;
  readonly kind: 'prompt' | 'reference' | 'output-schema';
  readonly bytes: number;
  readonly sha256: string;
  /** 文本内容：随 lock 持久化，供运行期物化包输入（entry/references 正文）。 */
  readonly content: string;
}

export interface AssetLockManifestSummaryV1 {
  readonly id: string;
  readonly version: string;
  readonly entry: string;
  readonly modelRoute: { readonly provider: string; readonly model: string; readonly fallbacks?: readonly string[] };
  readonly skillRefs: readonly string[];
  readonly capabilityRefs: readonly string[];
  readonly budgets?: { readonly maxTokens?: number; readonly maxToolCalls?: number; readonly maxTurns?: number; readonly maxDurationMs?: number };
  /** v2 声明（归一化形）。v1 包不出现这些键，lock 逐字节不变。 */
  readonly inputs?: readonly NormalizedSourceInput[];
  readonly dataSources?: readonly NormalizedSourceDataSource[];
  readonly tasks?: readonly NormalizedSourceTask[];
}

/** 归一化后的 v2 声明形：运行时（准入/worker/前端）只消费此形，不重复实现缺省分支。 */
export interface NormalizedSourceInput {
  readonly name: string;
  readonly type: 'string' | 'enum' | 'number';
  readonly enum?: readonly (string | number)[];
  readonly default?: string | number;
  readonly required: boolean;
}

export interface NormalizedSourceDataSource {
  readonly name: string;
  readonly ref: string;
  readonly url: string;
  readonly maxBytes: number;
  readonly onFailure: 'fail' | 'markMissing';
}

export type NormalizedTaskParamBinding =
  | { readonly kind: 'input'; readonly input: string }
  | { readonly kind: 'literal'; readonly value: string | number };

export interface NormalizedSourceSchedulePreflight {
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

export type NormalizedSourceTaskDefaultScheduleTrigger =
  | { readonly kind: 'cron'; readonly expression: string; readonly timezone: string }
  | { readonly kind: 'interval'; readonly everyMs: number };

export interface NormalizedSourceTaskDefaultSchedule {
  readonly scheduleId: string;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly trigger: NormalizedSourceTaskDefaultScheduleTrigger;
  readonly overlapPolicy: 'SKIP' | 'ALLOW' | 'BUFFER_ONE';
  readonly misfirePolicy: 'SKIP' | 'CATCH_UP_ONE';
  readonly budgetRunsPerDay: number;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly preflight?: NormalizedSourceSchedulePreflight;
}

export interface NormalizedSourceTask {
  readonly name: string;
  readonly description?: string;
  readonly entry: string;
  readonly references?: readonly string[];
  readonly inputs?: readonly NormalizedSourceInput[];
  readonly params: readonly { readonly name: string; readonly from: NormalizedTaskParamBinding }[];
  readonly budgets?: { readonly maxTokens?: number; readonly maxToolCalls?: number; readonly maxTurns?: number; readonly maxDurationMs?: number };
  readonly modelRoute?: { readonly provider: string; readonly model: string; readonly fallbacks?: readonly string[] };
  readonly capabilityRefs?: readonly string[];
  readonly dataSources?: readonly NormalizedSourceDataSource[];
  readonly defaultSchedule?: NormalizedSourceTaskDefaultSchedule;
  readonly output: { readonly schema?: string; readonly files?: readonly string[] };
}

export interface NormalizedSourceManifest {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly entry: string;
  readonly modelRoute: AgentSourceManifest['modelRoute'];
  readonly budgets?: AgentSourceManifest['budgets'];
  readonly skillRefs: readonly string[];
  readonly capabilityRefs: readonly string[];
  readonly inputs: readonly NormalizedSourceInput[];
  readonly dataSources: readonly NormalizedSourceDataSource[];
  readonly tasks: readonly NormalizedSourceTask[];
}

/** 无 tasks 声明的包归一化后的隐式单任务名。 */
export const DEFAULT_TASK_NAME = 'default';

const PARAM_BINDING_PATTERN = /^\$\{inputs\.([a-z][a-z0-9-]{0,63})\}$/;

const normalizeInputList = (
  items: NonNullable<AgentSourceManifest['inputs']>
): NormalizedSourceInput[] =>
  items.map((input) => ({
    name: input.name,
    type: input.type,
    ...(input.enum === undefined ? {} : { enum: [...input.enum] }),
    ...(input.default === undefined ? {} : { default: input.default }),
    required: input.required ?? false,
  }));

const normalizeDataSourceList = (
  items: NonNullable<AgentSourceManifest['dataSources']>
): NormalizedSourceDataSource[] =>
  items.map((source) => ({
    name: source.name,
    ref: source.ref,
    url: source.url,
    maxBytes: source.maxBytes ?? MAX_SOURCE_DATA_SOURCE_BYTES,
    onFailure: source.onFailure ?? 'fail',
  }));

export function normalizeSourceManifest(manifest: AgentSourceManifest): NormalizedSourceManifest {
  const inputs: NormalizedSourceInput[] = normalizeInputList(manifest.inputs ?? []);
  const dataSources: NormalizedSourceDataSource[] = normalizeDataSourceList(manifest.dataSources ?? []);
  const declaredTasks = manifest.tasks ?? [];
  const tasks: NormalizedSourceTask[] = (declaredTasks.length === 0
    ? [{ name: DEFAULT_TASK_NAME }]
    : declaredTasks.map((task) => ({ name: task.name, ...(task.entry === undefined ? {} : { entry: task.entry }) }))
  ).map((task) => {
    const raw = declaredTasks.find((candidate) => candidate.name === task.name);
    const taskInputs = raw?.inputs === undefined ? undefined : normalizeInputList(raw.inputs);
    const effectiveInputs = (() => {
      if (taskInputs === undefined || taskInputs.length === 0) return inputs;
      const byName = new Map<string, NormalizedSourceInput>(inputs.map((item) => [item.name, item]));
      for (const item of taskInputs) byName.set(item.name, item);
      return [...byName.values()];
    })();
    const params = raw?.params;
    const resolvedParams = params === undefined
      // 缺省绑定：每个有效 input 按同名绑定。
      ? effectiveInputs.map((input) => ({ name: input.name, from: { kind: 'input' as const, input: input.name } }))
      : Object.entries(params).map(([name, value]) => {
        const binding = typeof value === 'string' ? value.match(PARAM_BINDING_PATTERN) : null;
        return {
          name,
          from: binding !== null
            ? { kind: 'input' as const, input: binding[1] as string }
            : { kind: 'literal' as const, value }
        };
      });
    const output = raw?.output;
    const taskBudgets = raw?.budgets === undefined
      ? undefined
      : { ...(manifest.budgets ?? {}), ...raw.budgets };
    const taskModelRoute = raw?.modelRoute === undefined
      ? undefined
      : {
          provider: raw.modelRoute.provider,
          model: raw.modelRoute.model,
          ...(raw.modelRoute.fallbacks === undefined ? {} : { fallbacks: [...raw.modelRoute.fallbacks] }),
        };
    const taskDataSources = raw?.dataSources === undefined ? undefined : normalizeDataSourceList(raw.dataSources);
    const ds = raw?.defaultSchedule;
    const defaultSchedule: NormalizedSourceTaskDefaultSchedule | undefined = ds === undefined
      ? undefined
      : {
          scheduleId: ds.scheduleId,
          ...(ds.displayName === undefined ? {} : { displayName: ds.displayName }),
          enabled: ds.enabled ?? true,
          trigger: ds.trigger.kind === 'cron'
            ? { kind: 'cron', expression: ds.trigger.expression, timezone: ds.trigger.timezone }
            : { kind: 'interval', everyMs: ds.trigger.everyMs },
          overlapPolicy: ds.overlapPolicy ?? 'SKIP',
          misfirePolicy: ds.misfirePolicy ?? 'SKIP',
          budgetRunsPerDay: ds.budgetRunsPerDay ?? 24,
          ...(ds.params === undefined ? {} : { params: { ...ds.params } }),
          ...(ds.preflight === undefined
            ? {}
            : {
                preflight: {
                  kind: 'http-json',
                  url: ds.preflight.url,
                  method: ds.preflight.method ?? 'GET',
                  ...(ds.preflight.headers === undefined ? {} : { headers: { ...ds.preflight.headers } }),
                  timeoutMs: ds.preflight.timeoutMs ?? 5_000,
                  jsonPath: ds.preflight.jsonPath,
                  ...(ds.preflight.equals === undefined ? {} : { equals: ds.preflight.equals }),
                  ...(ds.preflight.in === undefined ? {} : { in: [...ds.preflight.in] }),
                  onError: ds.preflight.onError ?? 'run',
                },
              }),
        };
    return {
      name: task.name,
      ...(raw?.description === undefined ? {} : { description: raw.description }),
      entry: task.entry ?? manifest.entry,
      ...(raw?.references === undefined ? {} : { references: [...raw.references] }),
      ...(taskInputs === undefined ? {} : { inputs: taskInputs }),
      params: resolvedParams,
      ...(taskBudgets === undefined ? {} : { budgets: taskBudgets }),
      ...(taskModelRoute === undefined ? {} : { modelRoute: taskModelRoute }),
      ...(raw?.capabilityRefs === undefined ? {} : { capabilityRefs: [...raw.capabilityRefs] }),
      ...(taskDataSources === undefined ? {} : { dataSources: taskDataSources }),
      ...(defaultSchedule === undefined ? {} : { defaultSchedule }),
      output: {
        ...(output?.schema === undefined ? {} : { schema: output.schema }),
        ...(output?.files === undefined ? {} : { files: [...output.files] }),
      },
    };
  });
  return {
    id: manifest.id,
    version: manifest.version,
    description: manifest.description,
    entry: manifest.entry,
    modelRoute: manifest.modelRoute,
    ...(manifest.budgets === undefined ? {} : { budgets: manifest.budgets }),
    skillRefs: [...(manifest.skillRefs ?? [])],
    capabilityRefs: [...(manifest.capabilityRefs ?? [])],
    inputs,
    dataSources,
    tasks,
  };
}

export interface AssetLockV1 {
  readonly schemaVersion: '1';
  readonly packageId: string;
  readonly packageVersion: string;
  readonly manifestSha256: string;
  readonly manifest: AssetLockManifestSummaryV1;
  readonly assets: readonly AssetLockEntryV1[];
}

export function buildAssetLock(loaded: LoadedSourcePackage): AssetLockV1 {
  const assets: AssetLockEntryV1[] = loaded.assets
    .map((asset) => ({
      relativePath: asset.relativePath,
      kind: asset.kind,
      bytes: asset.bytes,
      sha256: asset.digest.replace(/^sha256:/, ''),
      content: asset.content,
    }))
    .sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  // v2 声明只在出现时进入 lock 摘要（归一化形）；v1 包不新增任何键，digest 保持逐字节稳定。
  const normalized = normalizeSourceManifest(loaded.manifest);
  const declaresV2 = loaded.manifest.schemaVersion === '2'
    || (loaded.manifest.inputs?.length ?? 0) > 0
    || (loaded.manifest.dataSources?.length ?? 0) > 0
    || (loaded.manifest.tasks?.length ?? 0) > 0;
  return {
    schemaVersion: '1',
    packageId: loaded.manifest.id,
    packageVersion: loaded.manifest.version,
    manifestSha256: loaded.digest.replace(/^sha256:/, ''),
    manifest: {
      id: loaded.manifest.id,
      version: loaded.manifest.version,
      entry: loaded.manifest.entry,
      modelRoute: {
        provider: loaded.manifest.modelRoute.provider,
        model: loaded.manifest.modelRoute.model,
        ...(loaded.manifest.modelRoute.fallbacks === undefined ? {} : { fallbacks: [...loaded.manifest.modelRoute.fallbacks] }),
      },
      skillRefs: [...(loaded.manifest.skillRefs ?? [])],
      capabilityRefs: [...(loaded.manifest.capabilityRefs ?? [])],
      ...(loaded.manifest.budgets === undefined ? {} : { budgets: { ...loaded.manifest.budgets } }),
      ...(declaresV2 ? { inputs: normalized.inputs, dataSources: normalized.dataSources, tasks: normalized.tasks } : {}),
    },
    assets,
  };
}

export function hashAssetLockV1(lock: AssetLockV1): string {
  return sha256Digest(lock);
}

/**
 * 组装可被本包严格解析器接受的 AgentPackageV1。
 * 注意：parseAgentPackageV1 对每个 section 有字段白名单，context.sources / model.requirements
 * 内部元素也按 section 白名单校验，因此这里不嵌套额外键；源清单的模型路由/技能引用
 * 已由 manifest 哈希进入 lock 与 contentDigest，可审计重建。
 */
function toAgentPackageV1(manifest: AgentSourceManifest): AgentPackageV1 {
  return {
    schemaVersion: '1',
    packageId: manifest.id,
    version: manifest.version,
    metadata: {
      name: manifest.id,
      title: manifest.id,
      description: manifest.description,
    },
    agent: {
      name: manifest.id,
      instructions: manifest.entry,
    },
    skills: (manifest.skillRefs ?? []).map((ref) => ({ ref })),
    capabilities: (manifest.capabilityRefs ?? []).map((ref) => ({ ref })),
    context: { sources: [] },
    model: { requirements: [] },
    schemas: { input: 'v1' },
    policies: { retention: 'bounded' },
    budgets: (() => {
      const budgets: Record<string, number> = {};
      if (manifest.budgets?.maxTokens !== undefined) budgets.maxTokens = manifest.budgets.maxTokens;
      if (manifest.budgets?.maxToolCalls !== undefined) budgets.maxToolCalls = manifest.budgets.maxToolCalls;
      if (manifest.budgets?.maxDurationMs !== undefined) budgets.maxDurationMs = manifest.budgets.maxDurationMs;
      return budgets;
    })(),
  };
}

export interface CompileSourcePackageInput {
  readonly loaded: LoadedSourcePackage;
  readonly tenantId: string;
  readonly ownerRef: string;
  readonly engineIds: readonly string[];
  readonly kernelContractMajor?: number;
}

export interface CompileResult {
  readonly release: ReturnType<typeof buildAgentPackageReleaseV1>;
  readonly lock: AgentPackageLockV1;
  readonly assetLock: AssetLockV1;
  readonly assetLockDigest: string;
  readonly packageJson: string;
}

export function compileSourcePackage(input: CompileSourcePackageInput): CompileResult {
  const { loaded, tenantId, ownerRef, engineIds } = input;
  const kernelContractMajor = input.kernelContractMajor ?? 1;

  const assetLock = buildAssetLock(loaded);
  const assetLockDigest = hashAssetLockV1(assetLock);

  const packageValue = toAgentPackageV1(loaded.manifest);
  const packageJson = canonicalJson(packageValue);
  const sourceDigest = hashAgentPackageV1(packageValue);

  const engineCompatibilityDependencies = [...engineIds].sort().map((engineId, index) => ({
    dependencyKind: 'engine-compatibility' as const,
    artifactRef: `artifact://engine/${engineId}/1.0.0`,
    version: '1.0.0',
    // 本地确定性占位：由 engineId 与编译内容派生，不依赖外部目录。
    digest: sha256Digest({ engineId, contentDigest: assetLockDigest, index }),
    catalogRevision: 'local-catalog-1',
    trustStatus: 'trusted' as const,
    revocationStatus: 'active' as const,
  }));

  const lock = buildAgentPackageLockV1({
    packageId: loaded.manifest.id,
    packageVersion: loaded.manifest.version,
    sourceDigest,
    compilerBuild: LOCAL_COMPILER_BUILD,
    resolverBuild: 'local-dev-resolver',
    catalogRevisions: ['local-catalog-1'],
    dependencies: engineCompatibilityDependencies,
  });

  const evidence = buildAgentPackageSupplyChainEvidenceV1(packageValue, lock);

  const release = buildAgentPackageReleaseV1({
    packageValue,
    packageRef: LOCAL_PACKAGE_REF(tenantId, loaded.manifest.id),
    ownerRef,
    kernelContractMajor,
    engineIds: [...engineIds].sort(),
    lock,
    evidence,
    compilerRef: LOCAL_COMPILER_REF,
    compilerDigest: LOCAL_COMPILER_DIGEST,
    signatureRefs: ['signature://release/local-dev'],
    attestationRefs: ['sbom://release/local-dev', 'provenance://release/local-dev', 'signature://release/local-dev'],
  });

  return {
    release,
    lock,
    assetLock,
    assetLockDigest,
    packageJson,
  };
}
