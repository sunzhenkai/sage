import { loadSourcePackage, type LoadedSourcePackage } from '@sage/agent-package-release';
import type { StoredRelease } from '@sage/agent-release-registry';

export interface AppManifestInputSummary {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly enum?: readonly (string | number)[];
  readonly default?: string | number;
}

export interface AppManifestDataSourceSummary {
  readonly name: string;
  readonly url: string;
}

export interface AppManifestBudgetSummary {
  readonly maxTokens?: number;
  readonly maxToolCalls?: number;
  readonly maxTurns?: number;
  readonly maxDurationMs?: number;
}

export interface AppManifestModelRouteSummary {
  readonly provider: string;
  readonly model: string;
  readonly fallbacks?: readonly string[];
}

export interface AppManifestPreflightSummary {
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

export interface AppManifestDefaultScheduleSummary {
  readonly scheduleId: string;
  readonly displayName?: string;
  readonly enabled: boolean;
  readonly trigger:
    | { readonly kind: 'cron'; readonly expression: string; readonly timezone: string }
    | { readonly kind: 'interval'; readonly everyMs: number };
  readonly overlapPolicy: 'SKIP' | 'ALLOW' | 'BUFFER_ONE';
  readonly misfirePolicy: 'SKIP' | 'CATCH_UP_ONE';
  readonly budgetRunsPerDay: number;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly preflight?: AppManifestPreflightSummary;
}

export interface AppManifestTaskSummary {
  readonly name: string;
  readonly description?: string;
  readonly entry: string;
  readonly references?: readonly string[];
  readonly inputs?: readonly AppManifestInputSummary[];
  readonly budgets?: AppManifestBudgetSummary;
  readonly modelRoute?: AppManifestModelRouteSummary;
  readonly capabilityRefs?: readonly string[];
  readonly dataSources?: readonly AppManifestDataSourceSummary[];
  readonly defaultSchedule?: AppManifestDefaultScheduleSummary;
}

export interface AppManifestSummary {
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly entry: string;
  readonly modelRoute: AppManifestModelRouteSummary;
  readonly budgets?: AppManifestBudgetSummary;
  readonly skillRefs: readonly string[];
  readonly capabilityRefs: readonly string[];
  readonly inputs?: readonly AppManifestInputSummary[];
  readonly dataSources?: readonly AppManifestDataSourceSummary[];
  readonly tasks?: readonly AppManifestTaskSummary[];
}

export interface AppAssetPreview {
  readonly relativePath: string;
  readonly kind: string;
  readonly digest: string;
  readonly bytes: number;
  readonly preview?: string;
}

/** 将内存中的文件结构物化为临时源包目录并加载（走同一套安全边界校验）。 */
export async function loadSourcePackageFromFiles(files: Record<string, string>): Promise<LoadedSourcePackage> {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'sage-app-'));
  try {
    for (const [relative, content] of Object.entries(files)) {
      const full = join(dir, relative);
      await mkdir(join(dir, relative.split('/').slice(0, -1).join('/')), { recursive: true });
      await writeFile(full, content);
    }
    return await loadSourcePackage(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface LockManifestShape {
  readonly id?: unknown;
  readonly version?: unknown;
  readonly description?: unknown;
  readonly entry?: unknown;
  readonly budgets?: unknown;
  readonly inputs?: unknown;
  readonly dataSources?: unknown;
  readonly tasks?: unknown;
  readonly modelRoute?: { readonly provider?: unknown; readonly model?: unknown; readonly fallbacks?: unknown };
  readonly skillRefs?: readonly unknown[];
  readonly capabilityRefs?: readonly unknown[];
}

interface LockAssetShape {
  readonly relativePath?: unknown;
  readonly kind?: unknown;
  readonly sha256?: unknown;
  readonly bytes?: unknown;
  readonly content?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function extractBudgets(raw: unknown): AppManifestBudgetSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const maxTokens = typeof raw.maxTokens === 'number' ? raw.maxTokens : undefined;
  const maxToolCalls = typeof raw.maxToolCalls === 'number' ? raw.maxToolCalls : undefined;
  const maxTurns = typeof raw.maxTurns === 'number' ? raw.maxTurns : undefined;
  const maxDurationMs = typeof raw.maxDurationMs === 'number' ? raw.maxDurationMs : undefined;
  if (maxTokens === undefined && maxToolCalls === undefined && maxTurns === undefined && maxDurationMs === undefined) {
    return undefined;
  }
  return {
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(maxDurationMs === undefined ? {} : { maxDurationMs }),
  };
}

function extractModelRoute(raw: unknown): AppManifestModelRouteSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const provider = str(raw.provider);
  const model = str(raw.model);
  if (provider === undefined || model === undefined) return undefined;
  const fallbacks = Array.isArray(raw.fallbacks)
    ? raw.fallbacks.filter((v): v is string => typeof v === 'string')
    : undefined;
  return {
    provider,
    model,
    ...(fallbacks && fallbacks.length > 0 ? { fallbacks } : {}),
  };
}

function extractInputs(raw: unknown): readonly AppManifestInputSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(isRecord)
    .map((input) => ({
      name: str(input.name) ?? '',
      type: str(input.type) ?? 'string',
      required: input.required === true,
      ...(Array.isArray(input.enum)
        ? { enum: input.enum.filter((value): value is string | number => typeof value === 'string' || typeof value === 'number') }
        : {}),
      ...(typeof input.default === 'string' || typeof input.default === 'number' ? { default: input.default } : {}),
    }))
    .filter((input) => input.name !== '');
}

function extractDataSources(raw: unknown): readonly AppManifestDataSourceSummary[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter(isRecord)
    .map((source) => ({
      name: str(source.name) ?? '',
      url: str(source.url) ?? '',
    }))
    .filter((source) => source.name !== '');
}

function extractDefaultSchedule(raw: unknown): AppManifestDefaultScheduleSummary | undefined {
  if (!isRecord(raw)) return undefined;
  const scheduleId = str(raw.scheduleId);
  if (!scheduleId || !isRecord(raw.trigger)) return undefined;
  const triggerKind = str(raw.trigger.kind);
  let trigger: AppManifestDefaultScheduleSummary['trigger'] | undefined;
  if (triggerKind === 'cron' && typeof raw.trigger.expression === 'string' && typeof raw.trigger.timezone === 'string') {
    trigger = { kind: 'cron', expression: raw.trigger.expression, timezone: raw.trigger.timezone };
  } else if (triggerKind === 'interval' && typeof raw.trigger.everyMs === 'number') {
    trigger = { kind: 'interval', everyMs: raw.trigger.everyMs };
  }
  if (!trigger) return undefined;
  const displayName = str(raw.displayName);
  const overlapPolicy =
    raw.overlapPolicy === 'ALLOW' || raw.overlapPolicy === 'BUFFER_ONE' || raw.overlapPolicy === 'SKIP'
      ? raw.overlapPolicy
      : 'SKIP';
  const misfirePolicy =
    raw.misfirePolicy === 'CATCH_UP_ONE' || raw.misfirePolicy === 'SKIP'
      ? raw.misfirePolicy
      : 'SKIP';
  const budgetRunsPerDay = typeof raw.budgetRunsPerDay === 'number' ? raw.budgetRunsPerDay : 24;
  let params: Record<string, string | number> | undefined;
  if (isRecord(raw.params)) {
    const entries = Object.entries(raw.params).filter(
      (entry): entry is [string, string | number] => typeof entry[1] === 'string' || typeof entry[1] === 'number'
    );
    if (entries.length > 0) params = Object.fromEntries(entries);
  }
  let preflight: AppManifestPreflightSummary | undefined;
  if (isRecord(raw.preflight) && raw.preflight.kind === 'http-json' && typeof raw.preflight.url === 'string' && typeof raw.preflight.jsonPath === 'string') {
    const pf = raw.preflight;
    const headers = isRecord(pf.headers)
      ? Object.fromEntries(Object.entries(pf.headers).filter((e): e is [string, string] => typeof e[1] === 'string'))
      : undefined;
    const inList = Array.isArray(pf.in)
      ? pf.in.filter((v): v is string | number | boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
      : undefined;
    preflight = {
      kind: 'http-json',
      url: pf.url as string,
      method: pf.method === 'HEAD' ? 'HEAD' : 'GET',
      ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      timeoutMs: typeof pf.timeoutMs === 'number' ? pf.timeoutMs : 5_000,
      jsonPath: pf.jsonPath as string,
      ...(typeof pf.equals === 'string' || typeof pf.equals === 'number' || typeof pf.equals === 'boolean' ? { equals: pf.equals } : {}),
      ...(inList && inList.length > 0 ? { in: inList } : {}),
      onError: pf.onError === 'skip' || pf.onError === 'fail' ? pf.onError : 'run',
    };
  }
  return {
    scheduleId,
    ...(displayName === undefined ? {} : { displayName }),
    enabled: raw.enabled !== false,
    trigger,
    overlapPolicy,
    misfirePolicy,
    budgetRunsPerDay,
    ...(params === undefined ? {} : { params }),
    ...(preflight === undefined ? {} : { preflight }),
  };
}

export function extractManifestSummary(lock: Readonly<Record<string, unknown>> | undefined): AppManifestSummary | undefined {
  const manifest = lock?.manifest;
  if (!isRecord(manifest)) return undefined;
  const typed = manifest as LockManifestShape;
  const modelRoute = extractModelRoute(typed.modelRoute);
  if (str(typed.id) === undefined || str(typed.entry) === undefined || modelRoute === undefined) {
    return undefined;
  }
  const topBudgets = extractBudgets(typed.budgets);
  const declaredInputs = extractInputs(typed.inputs);
  const declaredDataSources = extractDataSources(typed.dataSources);
  const declaredTasks = Array.isArray(typed.tasks)
    ? typed.tasks.filter(isRecord).map((task): AppManifestTaskSummary => {
        const description = str(task.description);
        const references = Array.isArray(task.references)
          ? task.references.filter((v): v is string => typeof v === 'string')
          : undefined;
        const taskInputs = extractInputs(task.inputs);
        const taskBudgets = extractBudgets(task.budgets);
        const taskModelRoute = extractModelRoute(task.modelRoute);
        const taskCaps = Array.isArray(task.capabilityRefs)
          ? task.capabilityRefs.filter((v): v is string => typeof v === 'string')
          : undefined;
        const taskDataSources = extractDataSources(task.dataSources);
        const defaultSchedule = extractDefaultSchedule(task.defaultSchedule);
        return {
          name: str(task.name) ?? '',
          ...(description === undefined ? {} : { description }),
          entry: str(task.entry) ?? '',
          ...(references === undefined ? {} : { references }),
          ...(taskInputs === undefined ? {} : { inputs: taskInputs }),
          ...(taskBudgets === undefined ? {} : { budgets: taskBudgets }),
          ...(taskModelRoute === undefined ? {} : { modelRoute: taskModelRoute }),
          ...(taskCaps === undefined ? {} : { capabilityRefs: taskCaps }),
          ...(taskDataSources === undefined ? {} : { dataSources: taskDataSources }),
          ...(defaultSchedule === undefined ? {} : { defaultSchedule }),
        };
      }).filter((task) => task.name !== '')
    : undefined;
  return {
    id: str(typed.id) as string,
    version: str(typed.version) ?? '',
    description: str(typed.description) ?? '',
    entry: str(typed.entry) as string,
    modelRoute,
    ...(topBudgets === undefined ? {} : { budgets: topBudgets }),
    skillRefs: Array.isArray(typed.skillRefs) ? typed.skillRefs.filter(str).map(str) as string[] : [],
    capabilityRefs: Array.isArray(typed.capabilityRefs) ? typed.capabilityRefs.filter(str).map(str) as string[] : [],
    ...(declaredInputs === undefined ? {} : { inputs: declaredInputs }),
    ...(declaredDataSources === undefined ? {} : { dataSources: declaredDataSources }),
    ...(declaredTasks === undefined ? {} : { tasks: declaredTasks })
  };
}

export function extractAssetPreviews(lock: Readonly<Record<string, unknown>> | undefined): readonly AppAssetPreview[] | undefined {
  const raw = lock?.assets;
  if (!Array.isArray(raw)) return undefined;
  const assets: AppAssetPreview[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const typed = entry as LockAssetShape;
    const relativePath = str(typed.relativePath);
    const kind = str(typed.kind);
    if (relativePath === undefined || kind === undefined) continue;
    const digest = str(typed.sha256) === undefined ? undefined : `sha256:${str(typed.sha256)}`;
    const preview = typeof typed.content === 'string' ? typed.content.slice(0, 4_096) : undefined;
    assets.push({
      relativePath,
      kind,
      digest: digest ?? '',
      bytes: typeof typed.bytes === 'number' && Number.isInteger(typed.bytes) ? typed.bytes : 0,
      ...(preview === undefined ? {} : { preview })
    });
  }
  return assets.length === 0 ? undefined : assets;
}

/** 旧 Release 无 sourceFiles 时，用 lock 中的资产内容降级还原源文件。 */
export function extractAssetContents(lock: Readonly<Record<string, unknown>> | undefined): Record<string, string> {
  const raw = lock?.assets;
  if (!Array.isArray(raw)) return {};
  const files: Record<string, string> = {};
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const relativePath = str((entry as LockAssetShape).relativePath);
    const content = str((entry as LockAssetShape).content);
    if (relativePath !== undefined && content !== undefined) files[relativePath] = content;
  }
  return files;
}

export interface AppReleaseSummary {
  readonly packageVersion: string;
  readonly releaseRef: string;
  readonly releaseId: string;
  readonly contentDigest: string;
  readonly lockDigest: string;
  readonly compilerBuild: string;
  readonly createdAt: string;
  readonly sourceFilesDigest?: string;
  readonly manifest?: AppManifestSummary;
}

export function releaseSummary(record: StoredRelease): AppReleaseSummary {
  const manifest = extractManifestSummary(record.lockPayload as Readonly<Record<string, unknown>>);
  return {
    packageVersion: record.packageVersion,
    releaseRef: record.release.releaseRef,
    releaseId: record.release.releaseId,
    contentDigest: record.release.contentDigest,
    lockDigest: record.release.lockDigest,
    compilerBuild: record.release.provenance.compilerBuild,
    createdAt: record.createdAt,
    ...(record.sourceFilesDigest === undefined ? {} : { sourceFilesDigest: record.sourceFilesDigest }),
    ...(manifest === undefined ? {} : { manifest })
  };
}
