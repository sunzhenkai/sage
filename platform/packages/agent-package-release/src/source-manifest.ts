import { Type, type Static } from 'typebox';
import { Value } from 'typebox/value';

/**
 * 源包域：ai app 源包的 manifest（app.yaml）契约。
 * 与编译后的 AgentPackageRelease.v1 不同，这里描述的是「目录即包」的声明式源格式。
 */

export const AgentSourcePackageIdSchema = Type.String({
  pattern: '^[a-z0-9][a-z0-9-]{1,127}$',
  description: '包 id：小写字母数字与连字符，以字母数字开头',
});
export type AgentSourcePackageId = Static<typeof AgentSourcePackageIdSchema>;

export const AgentSourcePackageVersionSchema = Type.String({
  pattern: '^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?$',
  description: '语义化版本',
});
export type AgentSourcePackageVersion = Static<typeof AgentSourcePackageVersionSchema>;

export const AgentSourceEntryRefSchema = Type.String({
  pattern: '^prompts/[a-zA-Z0-9._-]+\\.md$',
  description: 'entry prompt 的相对路径，必须位于 prompts/ 且以 .md 结尾',
});
export type AgentSourceEntryRef = Static<typeof AgentSourceEntryRefSchema>;

export const AgentSourceBudgetSchema = Type.Object(
  {
    maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
    maxToolCalls: Type.Optional(Type.Integer({ minimum: 0 })),
    maxTurns: Type.Optional(Type.Integer({ minimum: 1 })),
    maxDurationMs: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false }
);
export type AgentSourceBudget = Static<typeof AgentSourceBudgetSchema>;

export const AgentSourceModelRouteSchema = Type.Object(
  {
    provider: Type.String({ pattern: '^[a-z][a-z0-9-]{0,63}$' }),
    model: Type.String({ minLength: 1, maxLength: 256 }),
    fallbacks: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256 }), { uniqueItems: true })),
  },
  { additionalProperties: false }
);
export type AgentSourceModelRoute = Static<typeof AgentSourceModelRouteSchema>;

/** v2 声明块界限：与 spec「源包目录规范与 manifest 契约」增量一致。 */
export const MAX_SOURCE_INPUTS = 8;
export const MAX_SOURCE_DATA_SOURCES = 8;
export const MAX_SOURCE_TASKS = 16;
export const MAX_SOURCE_OUTPUT_FILES = 8;
export const MAX_SOURCE_DATA_SOURCE_BYTES = 512 * 1024;

export const AgentSourceParamNameSchema = Type.String({
  pattern: '^[a-z][a-z0-9-]{0,63}$',
  description: '参数/数据源/任务名：小写字母数字与连字符',
});
export type AgentSourceParamName = Static<typeof AgentSourceParamNameSchema>;

export const AgentSourceInputParamSchema = Type.Object(
  {
    name: AgentSourceParamNameSchema,
    type: Type.Union([Type.Literal('string'), Type.Literal('enum'), Type.Literal('number')]),
    enum: Type.Optional(
      Type.Array(Type.Union([Type.String({ maxLength: 256 }), Type.Number()]), { minItems: 1, maxItems: 32, uniqueItems: true })
    ),
    default: Type.Optional(Type.Union([Type.String({ maxLength: 2_048 }), Type.Number()])),
    required: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false }
);
export type AgentSourceInputParam = Static<typeof AgentSourceInputParamSchema>;

export const AgentSourceDataSourceSchema = Type.Object(
  {
    name: AgentSourceParamNameSchema,
    ref: Type.String({ pattern: '^capability://[a-z0-9-]+/v[0-9]+$' }),
    url: Type.String({ minLength: 8, maxLength: 2_048 }),
    maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_SOURCE_DATA_SOURCE_BYTES })),
    onFailure: Type.Optional(Type.Union([Type.Literal('fail'), Type.Literal('markMissing')])),
  },
  { additionalProperties: false }
);
export type AgentSourceDataSource = Static<typeof AgentSourceDataSourceSchema>;

export const AgentSourceTaskOutputSchema = Type.Object(
  {
    schema: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9._/-]+\\.json$' })),
    files: Type.Optional(
      Type.Array(Type.String({ pattern: '^[A-Za-z0-9._-]+$', minLength: 1, maxLength: 128 }), {
        minItems: 1,
        maxItems: MAX_SOURCE_OUTPUT_FILES,
        uniqueItems: true,
      })
    ),
  },
  { additionalProperties: false }
);
export type AgentSourceTaskOutput = Static<typeof AgentSourceTaskOutputSchema>;

export const AgentSourceReferenceRefSchema = Type.String({
  pattern: '^references/[a-zA-Z0-9._/-]+\\.md$',
  description: '子任务精选参考资料相对路径，必须位于 references/ 且以 .md 结尾',
});
export type AgentSourceReferenceRef = Static<typeof AgentSourceReferenceRefSchema>;

export const AgentSourceSchedulePreflightSchema = Type.Object(
  {
    kind: Type.Literal('http-json'),
    url: Type.String({ minLength: 8, maxLength: 2_048 }),
    method: Type.Optional(Type.Union([Type.Literal('GET'), Type.Literal('HEAD')])),
    headers: Type.Optional(
      Type.Record(Type.String({ minLength: 1, maxLength: 128 }), Type.String({ maxLength: 2_048 }), { maxProperties: 16 })
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 15_000 })),
    jsonPath: Type.String({
      maxLength: 256,
      pattern: '^[A-Za-z0-9_-]+(?:\\[[A-Za-z0-9_-]+=[A-Za-z0-9_-]+\\])?(?:\\.[A-Za-z0-9_-]+(?:\\[[A-Za-z0-9_-]+=[A-Za-z0-9_-]+\\])?)*$',
    }),
    equals: Type.Optional(Type.Union([Type.String({ maxLength: 512 }), Type.Number(), Type.Boolean()])),
    in: Type.Optional(
      Type.Array(Type.Union([Type.String({ maxLength: 512 }), Type.Number(), Type.Boolean()]), {
        minItems: 1,
        maxItems: 32,
      })
    ),
    onError: Type.Optional(Type.Union([Type.Literal('run'), Type.Literal('skip'), Type.Literal('fail')])),
  },
  { additionalProperties: false }
);
export type AgentSourceSchedulePreflight = Static<typeof AgentSourceSchedulePreflightSchema>;

export const AgentSourceTaskDefaultScheduleTriggerSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('cron'),
      expression: Type.String({ minLength: 5, maxLength: 128 }),
      timezone: Type.String({ minLength: 1, maxLength: 64 }),
    },
    { additionalProperties: false }
  ),
  Type.Object(
    {
      kind: Type.Literal('interval'),
      everyMs: Type.Integer({ minimum: 60_000, maximum: 2_147_483_647 }),
    },
    { additionalProperties: false }
  ),
]);
export type AgentSourceTaskDefaultScheduleTrigger = Static<typeof AgentSourceTaskDefaultScheduleTriggerSchema>;

export const AgentSourceTaskDefaultScheduleSchema = Type.Object(
  {
    scheduleId: Type.String({ pattern: '^[a-z0-9][a-z0-9._-]{2,127}$' }),
    displayName: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    enabled: Type.Optional(Type.Boolean()),
    trigger: AgentSourceTaskDefaultScheduleTriggerSchema,
    overlapPolicy: Type.Optional(Type.Union([Type.Literal('SKIP'), Type.Literal('ALLOW'), Type.Literal('BUFFER_ONE')])),
    misfirePolicy: Type.Optional(Type.Union([Type.Literal('SKIP'), Type.Literal('CATCH_UP_ONE')])),
    budgetRunsPerDay: Type.Optional(Type.Integer({ minimum: 1, maximum: 10_000 })),
    params: Type.Optional(
      Type.Record(AgentSourceParamNameSchema, Type.Union([Type.String({ maxLength: 2_048 }), Type.Number()]))
    ),
    preflight: Type.Optional(AgentSourceSchedulePreflightSchema),
  },
  { additionalProperties: false }
);
export type AgentSourceTaskDefaultSchedule = Static<typeof AgentSourceTaskDefaultScheduleSchema>;

export const AgentSourceTaskSchema = Type.Object(
  {
    name: AgentSourceParamNameSchema,
    description: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
    entry: Type.Optional(AgentSourceEntryRefSchema),
    references: Type.Optional(Type.Array(AgentSourceReferenceRefSchema, { maxItems: 64, uniqueItems: true })),
    inputs: Type.Optional(Type.Array(AgentSourceInputParamSchema, { maxItems: MAX_SOURCE_INPUTS })),
    params: Type.Optional(
      Type.Record(AgentSourceParamNameSchema, Type.Union([Type.String({ maxLength: 2_048 }), Type.Number()]))
    ),
    budgets: Type.Optional(AgentSourceBudgetSchema),
    modelRoute: Type.Optional(AgentSourceModelRouteSchema),
    capabilityRefs: Type.Optional(Type.Array(Type.String({ pattern: '^capability://[a-z0-9-]+/v[0-9]+$' }), { uniqueItems: true })),
    dataSources: Type.Optional(Type.Array(AgentSourceDataSourceSchema, { maxItems: MAX_SOURCE_DATA_SOURCES })),
    defaultSchedule: Type.Optional(AgentSourceTaskDefaultScheduleSchema),
    output: Type.Optional(AgentSourceTaskOutputSchema),
  },
  { additionalProperties: false }
);
export type AgentSourceTask = Static<typeof AgentSourceTaskSchema>;

export const AgentSourceManifestSchema = Type.Object(
  {
    schemaVersion: Type.Optional(Type.Union([Type.Literal('1'), Type.Literal('2')])),
    id: AgentSourcePackageIdSchema,
    version: AgentSourcePackageVersionSchema,
    description: Type.String({ minLength: 1, maxLength: 2_048 }),
    entry: AgentSourceEntryRefSchema,
    modelRoute: AgentSourceModelRouteSchema,
    budgets: Type.Optional(AgentSourceBudgetSchema),
    skillRefs: Type.Optional(Type.Array(Type.String({ pattern: '^skill://[a-z0-9-]+/v[0-9]+$' }), { uniqueItems: true })),
    capabilityRefs: Type.Optional(Type.Array(Type.String({ pattern: '^capability://[a-z0-9-]+/v[0-9]+$' }), { uniqueItems: true })),
    inputs: Type.Optional(Type.Array(AgentSourceInputParamSchema, { maxItems: MAX_SOURCE_INPUTS })),
    dataSources: Type.Optional(Type.Array(AgentSourceDataSourceSchema, { maxItems: MAX_SOURCE_DATA_SOURCES })),
    tasks: Type.Optional(Type.Array(AgentSourceTaskSchema, { maxItems: MAX_SOURCE_TASKS })),
  },
  { additionalProperties: false, $id: 'AgentSourceManifest.v1' }
);
export type AgentSourceManifest = Static<typeof AgentSourceManifestSchema>;

export type AgentSourceManifestValidationError = {
  readonly code: string;
  readonly path: string;
};

const PARAM_BINDING_PATTERN = /^\$\{inputs\.([a-z][a-z0-9-]{0,63})\}$/;
const PREFLIGHT_ENV_URL_PREFIX = /^\{\{env:[A-Za-z_][A-Za-z0-9_]{0,127}\}\}(?:\/[^\s#]*)?$/;
const PREFLIGHT_SECRET_VALUE_PATTERNS = [
  /(?:-----BEGIN[ A-Z]*PRIVATE KEY-----)/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bghp_[0-9A-Za-z]{36}\b/,
  /\bgithub_pat_[0-9A-Za-z_]{20,}\b/,
  /\bsk-[0-9A-Za-z]{20,}\b/,
];

function invalid(path: string): never {
  throw new TypeError(`SOURCE_MANIFEST_INVALID:${path}`);
}

function validateInputList(
  inputs: readonly AgentSourceInputParam[],
  basePath: string
): Map<string, AgentSourceInputParam> {
  const declaredInputs = new Map<string, AgentSourceInputParam>();
  for (const [index, input] of inputs.entries()) {
    if (declaredInputs.has(input.name)) invalid(`${basePath}/${index}/name`);
    if (input.type === 'enum') {
      if (input.enum === undefined || input.enum.length === 0) invalid(`${basePath}/${index}/enum`);
      if (input.default !== undefined && !input.enum.includes(input.default)) invalid(`${basePath}/${index}/default`);
    } else if (input.default !== undefined) {
      if (typeof input.default !== input.type) invalid(`${basePath}/${index}/default`);
    }
    declaredInputs.set(input.name, input);
  }
  return declaredInputs;
}

function validateDataSourceList(sources: readonly AgentSourceDataSource[], basePath: string): void {
  const dataSourceNames = new Set<string>();
  for (const [index, source] of sources.entries()) {
    if (dataSourceNames.has(source.name)) invalid(`${basePath}/${index}/name`);
    dataSourceNames.add(source.name);
    let url: URL;
    try {
      url = new URL(source.url);
    } catch {
      invalid(`${basePath}/${index}/url`);
    }
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.hash !== '') {
      invalid(`${basePath}/${index}/url`);
    }
  }
}

function validatePreflightSpec(preflight: AgentSourceSchedulePreflight, basePath: string): void {
  if (PREFLIGHT_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(preflight.url))) {
    invalid(`${basePath}/url`);
  }
  if (!PREFLIGHT_ENV_URL_PREFIX.test(preflight.url)) {
    let url: URL;
    try {
      url = new URL(preflight.url);
    } catch {
      invalid(`${basePath}/url`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '' || url.hash !== '') {
      invalid(`${basePath}/url`);
    }
  }
  for (const [key, value] of Object.entries(preflight.headers ?? {})) {
    if (PREFLIGHT_SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) {
      invalid(`${basePath}/headers/${key}`);
    }
  }
  const segments = preflight.jsonPath.split('.');
  if (segments.some((segment) => segment.length === 0)) {
    invalid(`${basePath}/jsonPath`);
  }
  const hasEquals = preflight.equals !== undefined;
  const hasIn = preflight.in !== undefined && preflight.in.length > 0;
  if (hasEquals === hasIn) {
    invalid(`${basePath}/equals`);
  }
}

/** v2/v2.1 声明块的语义校验（结构校验之后）：唯一性、URL 安全形、绑定引用、字面量类型与默认定时蓝图。 */
function validateManifestSemantics(manifest: AgentSourceManifest): void {
  const topLevelInputs = validateInputList(manifest.inputs ?? [], '/inputs');
  validateDataSourceList(manifest.dataSources ?? [], '/dataSources');

  const taskNames = new Set<string>();
  const scheduleIds = new Set<string>();
  for (const [index, task] of (manifest.tasks ?? []).entries()) {
    if (taskNames.has(task.name)) invalid(`/tasks/${index}/name`);
    taskNames.add(task.name);

    for (const [refIdx, refPath] of (task.references ?? []).entries()) {
      const segments = refPath.split('/');
      if (segments.some((seg) => seg === '' || seg === '.' || seg === '..' || seg.includes('\\'))) {
        invalid(`/tasks/${index}/references/${refIdx}`);
      }
    }

    const taskInputs = validateInputList(task.inputs ?? [], `/tasks/${index}/inputs`);
    const effectiveInputs = new Map<string, AgentSourceInputParam>(topLevelInputs);
    for (const [name, decl] of taskInputs.entries()) {
      effectiveInputs.set(name, decl);
    }

    validateDataSourceList(task.dataSources ?? [], `/tasks/${index}/dataSources`);

    for (const [paramName, value] of Object.entries(task.params ?? {})) {
      const input = effectiveInputs.get(paramName);
      if (input === undefined) invalid(`/tasks/${index}/params/${paramName}`);
      const path = `/tasks/${index}/params/${paramName}`;
      const binding = typeof value === 'string' ? value.match(PARAM_BINDING_PATTERN) : null;
      if (binding !== null) {
        if (!effectiveInputs.has(binding[1] ?? '')) invalid(`${path}:binding`);
      } else if (input.type === 'enum') {
        if (!input.enum?.includes(value)) invalid(path);
      } else if (typeof value !== input.type) {
        invalid(path);
      }
    }

    if (task.defaultSchedule !== undefined) {
      const ds = task.defaultSchedule;
      if (scheduleIds.has(ds.scheduleId)) invalid(`/tasks/${index}/defaultSchedule/scheduleId`);
      scheduleIds.add(ds.scheduleId);
      if (ds.trigger.kind === 'cron' && ds.trigger.expression.trim().split(/\s+/).length < 5) {
        invalid(`/tasks/${index}/defaultSchedule/trigger/expression`);
      }
      for (const [paramName, value] of Object.entries(ds.params ?? {})) {
        const input = effectiveInputs.get(paramName);
        const path = `/tasks/${index}/defaultSchedule/params/${paramName}`;
        if (input === undefined) invalid(path);
        if (input.type === 'enum') {
          if (!input.enum?.includes(value)) invalid(path);
        } else if (typeof value !== input.type) {
          invalid(path);
        }
      }
      if (ds.preflight !== undefined) {
        validatePreflightSpec(ds.preflight, `/tasks/${index}/defaultSchedule/preflight`);
      }
    }
  }
}

export function validateAgentSourceManifest(value: unknown): AgentSourceManifest {
  const result = Value.Check(AgentSourceManifestSchema, value);
  if (!result) {
    const details = Value.Errors(AgentSourceManifestSchema, value)[0];
    if (details !== undefined) {
      throw new TypeError(`SOURCE_MANIFEST_INVALID:${details.instancePath || '/'}`);
    }
    throw new TypeError('SOURCE_MANIFEST_INVALID:/');
  }
  const manifest = value as AgentSourceManifest;
  validateManifestSemantics(manifest);
  return manifest;
}

export const isAgentSourceManifest = (value: unknown): value is AgentSourceManifest =>
  Value.Check(AgentSourceManifestSchema, value);
