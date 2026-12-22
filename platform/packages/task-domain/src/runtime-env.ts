import { createHash } from 'node:crypto';

export const VAULT_SECRET_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
export const RUNTIME_PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const SKILL_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const MCP_SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const NOTIFY_CHANNEL_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const SENSITIVE_ENV_KEY_PATTERN =
  /(^|_)(API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|CREDENTIAL|PRIVATE_KEY)($|_)/i;
const CREDENTIAL_VALUE_PREFIXES = ['sk-', 'ghp_', 'github_pat_', 'xoxb-', 'xoxp-', 'AKIA'] as const;
const VAULT_TEMPLATE_PATTERN = /\{\{vault:([a-zA-Z][a-zA-Z0-9_.-]{0,63})\}\}/g;

export type RuntimeHarnessKind = 'native' | 'pi' | 'acp';
export type RuntimePermissionMode = 'readonly' | 'allow_all' | 'deny_all';
export type RuntimeNotifyLifecycleEvent = 'succeeded' | 'failed' | 'timeout' | 'effect_unknown';

export interface VaultSecretSealed {
  readonly ciphertext: Buffer;
  readonly keyVersion: number;
  readonly updatedAt: string;
}

/** Vault 凭据元数据视图：密文仅存于 vault_secret_values 表，永不进入列表/快照。 */
export interface VaultSecretRecord {
  readonly tenantId: string;
  readonly name: string;
  readonly description?: string;
  readonly tags: readonly string[];
  readonly secretPresent: boolean;
  readonly keyVersion?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface VaultSecretWrite {
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly updatedBy?: string;
  readonly secret?: VaultSecretSealed;
}

export interface VaultSecretStore {
  listVaultSecrets(tenantId: string): Promise<readonly VaultSecretRecord[]>;
  getVaultSecret(tenantId: string, name: string): Promise<VaultSecretRecord | undefined>;
  upsertVaultSecret(tenantId: string, name: string, write: VaultSecretWrite, nowIso: string): Promise<VaultSecretRecord>;
  getVaultSecretValue(tenantId: string, name: string): Promise<VaultSecretSealed | undefined>;
  deleteVaultSecret(tenantId: string, name: string): Promise<boolean>;
}

export interface RuntimeEnvHarnessConfig {
  readonly kind?: RuntimeHarnessKind;
  readonly acpAgentId?: string;
}

export interface RuntimeEnvProviderConfig {
  readonly connectionId?: string;
  readonly modelId?: string;
}

export interface RuntimeEnvNotifyConfig {
  readonly channelIds?: readonly string[];
  readonly onEvents?: readonly RuntimeNotifyLifecycleEvent[];
  readonly enableAgentTool?: boolean;
  readonly maxAgentAlerts?: number;
}

export interface RuntimeEnvExecutionPolicy {
  readonly permissionMode?: RuntimePermissionMode;
  readonly maxTurns?: number;
  readonly maxToolCalls?: number;
  readonly maxTokens?: number;
  readonly timeoutMs?: number;
}

/** 各层（Profile / App 绑定 / Schedule 绑定 / 单次 Run）通用的运行时环境配置输入。 */
export interface TaskRuntimeEnvInput {
  readonly profileId?: string;
  readonly harness?: RuntimeEnvHarnessConfig;
  readonly provider?: RuntimeEnvProviderConfig;
  readonly skillSlugs?: readonly string[];
  readonly mcpServerIds?: readonly string[];
  readonly vaultSecretNames?: readonly string[];
  readonly notify?: RuntimeEnvNotifyConfig;
  readonly capabilities?: readonly string[];
  readonly envVars?: Readonly<Record<string, string>>;
  readonly executionPolicy?: RuntimeEnvExecutionPolicy;
}

/** 准入期冻结的不可变运行时环境快照：仅包含引用 ID 与策略，严禁包含任何明文凭据。 */
export interface ResolvedRuntimeEnvSnapshot {
  readonly schemaVersion: 'RuntimeEnvSnapshot.v1';
  readonly profileId?: string;
  readonly harness: {
    readonly kind: RuntimeHarnessKind;
    readonly acpAgentId?: string;
  };
  readonly provider: {
    readonly connectionId?: string;
    readonly modelId?: string;
  };
  readonly skillSlugs: readonly string[];
  readonly skillDigests?: Readonly<Record<string, string>>;
  readonly mcpServerIds: readonly string[];
  readonly vaultSecretNames: readonly string[];
  readonly notify: {
    readonly channelIds: readonly string[];
    readonly onEvents: readonly RuntimeNotifyLifecycleEvent[];
    readonly enableAgentTool: boolean;
    readonly maxAgentAlerts: number;
  };
  readonly capabilities: readonly string[];
  readonly envVars: Readonly<Record<string, string>>;
  readonly executionPolicy: {
    readonly permissionMode?: RuntimePermissionMode;
    readonly maxTurns?: number;
    readonly maxToolCalls?: number;
    readonly maxTokens?: number;
    readonly timeoutMs?: number;
  };
}

export interface RuntimeProfileRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly config: TaskRuntimeEnvInput;
  readonly isDefault: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface RuntimeProfileWrite {
  readonly name: string;
  readonly description?: string;
  readonly config: TaskRuntimeEnvInput;
  readonly isDefault?: boolean;
  readonly updatedBy?: string;
}

export interface RuntimeProfileStore {
  listRuntimeProfiles(tenantId: string): Promise<readonly RuntimeProfileRecord[]>;
  getRuntimeProfile(tenantId: string, id: string): Promise<RuntimeProfileRecord | undefined>;
  getDefaultRuntimeProfile(tenantId: string): Promise<RuntimeProfileRecord | undefined>;
  createRuntimeProfile(tenantId: string, id: string, write: RuntimeProfileWrite, nowIso: string): Promise<RuntimeProfileRecord>;
  updateRuntimeProfile(tenantId: string, id: string, write: RuntimeProfileWrite, nowIso: string): Promise<RuntimeProfileRecord | undefined>;
  deleteRuntimeProfile(tenantId: string, id: string): Promise<boolean>;
}

export interface AppRuntimeBindingRecord {
  readonly tenantId: string;
  readonly appId: string;
  readonly profileId?: string;
  readonly override: TaskRuntimeEnvInput;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface AppRuntimeBindingWrite {
  readonly profileId?: string;
  readonly override: TaskRuntimeEnvInput;
  readonly updatedBy?: string;
}

export interface AppRuntimeBindingStore {
  getAppRuntimeBinding(tenantId: string, appId: string): Promise<AppRuntimeBindingRecord | undefined>;
  upsertAppRuntimeBinding(tenantId: string, appId: string, write: AppRuntimeBindingWrite, nowIso: string): Promise<AppRuntimeBindingRecord>;
  deleteAppRuntimeBinding(tenantId: string, appId: string): Promise<boolean>;
}

export interface ScheduleRuntimeBindingRecord {
  readonly tenantId: string;
  readonly scheduleId: string;
  readonly profileId?: string;
  readonly override: TaskRuntimeEnvInput;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface ScheduleRuntimeBindingWrite {
  readonly profileId?: string;
  readonly override: TaskRuntimeEnvInput;
  readonly updatedBy?: string;
}

export interface ScheduleRuntimeBindingStore {
  getScheduleRuntimeBinding(tenantId: string, scheduleId: string): Promise<ScheduleRuntimeBindingRecord | undefined>;
  upsertScheduleRuntimeBinding(tenantId: string, scheduleId: string, write: ScheduleRuntimeBindingWrite, nowIso: string): Promise<ScheduleRuntimeBindingRecord>;
  deleteScheduleRuntimeBinding(tenantId: string, scheduleId: string): Promise<boolean>;
}

export interface StandaloneTaskInputRecord {
  readonly tenantId: string;
  readonly taskId: string;
  readonly title: string;
  readonly prompt: string;
  readonly runtimeEnv?: TaskRuntimeEnvInput;
  readonly resolvedSnapshot: ResolvedRuntimeEnvSnapshot;
  readonly createdAt: string;
  readonly createdBy?: string;
}

export interface StandaloneTaskInputStore {
  writeStandaloneTaskInput(record: StandaloneTaskInputRecord): Promise<{ readonly status: 'stored' | 'existing' }>;
  getStandaloneTaskInput(tenantId: string, taskId: string): Promise<StandaloneTaskInputRecord | undefined>;
}

export class RuntimeEnvValidationError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RuntimeEnvValidationError';
    this.code = code;
  }
}

export function validateNonSensitiveEnvVars(envVars: Readonly<Record<string, string>> | undefined): void {
  if (envVars === undefined) return;
  for (const [key, value] of Object.entries(envVars)) {
    if (!ENV_VAR_NAME_PATTERN.test(key)) {
      throw new RuntimeEnvValidationError('RUNTIME_ENV_INVALID_VAR_NAME', `Invalid environment variable name '${key}'`);
    }
    if (SENSITIVE_ENV_KEY_PATTERN.test(key)) {
      throw new RuntimeEnvValidationError(
        'RUNTIME_ENV_SENSITIVE_VAR_FORBIDDEN',
        `Sensitive env var '${key}' must be stored in Vault and referenced via vaultSecretNames`
      );
    }
    if (CREDENTIAL_VALUE_PREFIXES.some((prefix) => value.startsWith(prefix))) {
      throw new RuntimeEnvValidationError(
        'RUNTIME_ENV_CREDENTIAL_VALUE_FORBIDDEN',
        `Env var '${key}' appears to contain a raw credential; use Vault instead`
      );
    }
  }
}

export interface GlobalRuntimeDefaults {
  readonly harnessKind?: RuntimeHarnessKind;
  readonly acpAgentId?: string;
  readonly providerConnectionId?: string;
  readonly modelId?: string;
}

export interface ResolveRuntimeEnvInput {
  readonly globalDefaults?: GlobalRuntimeDefaults;
  readonly profile?: Pick<RuntimeProfileRecord, 'id' | 'config'>;
  readonly bindingOverride?: TaskRuntimeEnvInput;
  /** 有序多层覆写（例如 [appBinding?.override, scheduleBinding?.override]），按序无损叠加。 */
  readonly overrideLayers?: readonly (TaskRuntimeEnvInput | undefined)[];
  readonly runOverride?: TaskRuntimeEnvInput;
}

const dedupeStrings = (items: readonly string[] | undefined): readonly string[] => {
  if (!items || items.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
};

/**
 * 多层确定性合并：全局默认 → RuntimeProfile → App 绑定 → Schedule 绑定（或 overrideLayers）→ 单次 Run 覆写。
 * 标量与对象字段逐层无损覆盖；列表字段若高优先级显式提供则整组替换，否则沿用下层；envVars 浅合并。
 */
export function resolveRuntimeEnv(input: ResolveRuntimeEnvInput): ResolvedRuntimeEnvSnapshot {
  const middleLayers =
    input.overrideLayers !== undefined ? input.overrideLayers : [input.bindingOverride];
  const layers: readonly (TaskRuntimeEnvInput | undefined)[] = [
    input.profile?.config,
    ...middleLayers,
    input.runOverride,
  ];

  for (const layer of layers) {
    validateNonSensitiveEnvVars(layer?.envVars);
  }

  let kind: RuntimeHarnessKind = input.globalDefaults?.harnessKind ?? 'native';
  let acpAgentId: string | undefined = input.globalDefaults?.acpAgentId;
  let connectionId: string | undefined = input.globalDefaults?.providerConnectionId;
  let modelId: string | undefined = input.globalDefaults?.modelId;

  let skillSlugs: readonly string[] = [];
  let mcpServerIds: readonly string[] = [];
  let vaultSecretNames: readonly string[] = [];
  let capabilities: readonly string[] = [];

  let notifyChannelIds: readonly string[] = [];
  let notifyOnEvents: readonly RuntimeNotifyLifecycleEvent[] = [];
  let enableAgentTool = false;
  let maxAgentAlerts = 5;

  const envVars: Record<string, string> = {};
  let permissionMode: RuntimePermissionMode | undefined;
  let maxTurns: number | undefined;
  let maxToolCalls: number | undefined;
  let maxTokens: number | undefined;
  let timeoutMs: number | undefined;

  let effectiveProfileId = input.profile?.id;

  for (const layer of layers) {
    if (!layer) continue;
    if (layer.profileId !== undefined) effectiveProfileId = layer.profileId;

    if (layer.harness?.kind !== undefined) kind = layer.harness.kind;
    if (layer.harness?.acpAgentId !== undefined) acpAgentId = layer.harness.acpAgentId;

    if (layer.provider?.connectionId !== undefined) {
      connectionId = layer.provider.connectionId;
      // 切换连接而未同时显式指定 modelId 时清空下层模型，避免跨连接模型错配。
      if (layer.provider.modelId === undefined) {
        modelId = undefined;
      }
    }
    if (layer.provider?.modelId !== undefined) modelId = layer.provider.modelId;

    if (layer.skillSlugs !== undefined) skillSlugs = dedupeStrings(layer.skillSlugs);
    if (layer.mcpServerIds !== undefined) mcpServerIds = dedupeStrings(layer.mcpServerIds);
    if (layer.vaultSecretNames !== undefined) vaultSecretNames = dedupeStrings(layer.vaultSecretNames);
    if (layer.capabilities !== undefined) capabilities = dedupeStrings(layer.capabilities);

    if (layer.notify !== undefined) {
      if (layer.notify.channelIds !== undefined) notifyChannelIds = dedupeStrings(layer.notify.channelIds);
      if (layer.notify.onEvents !== undefined) notifyOnEvents = [...new Set(layer.notify.onEvents)];
      if (layer.notify.enableAgentTool !== undefined) enableAgentTool = layer.notify.enableAgentTool;
      if (layer.notify.maxAgentAlerts !== undefined) maxAgentAlerts = layer.notify.maxAgentAlerts;
    }

    if (layer.envVars !== undefined) {
      for (const [k, v] of Object.entries(layer.envVars)) envVars[k] = v;
    }

    if (layer.executionPolicy !== undefined) {
      if (layer.executionPolicy.permissionMode !== undefined) permissionMode = layer.executionPolicy.permissionMode;
      if (layer.executionPolicy.maxTurns !== undefined) maxTurns = layer.executionPolicy.maxTurns;
      if (layer.executionPolicy.maxToolCalls !== undefined) maxToolCalls = layer.executionPolicy.maxToolCalls;
      if (layer.executionPolicy.maxTokens !== undefined) maxTokens = layer.executionPolicy.maxTokens;
      if (layer.executionPolicy.timeoutMs !== undefined) timeoutMs = layer.executionPolicy.timeoutMs;
    }
  }

  return {
    schemaVersion: 'RuntimeEnvSnapshot.v1',
    ...(effectiveProfileId === undefined ? {} : { profileId: effectiveProfileId }),
    harness: {
      kind,
      ...(acpAgentId === undefined ? {} : { acpAgentId }),
    },
    provider: {
      ...(connectionId === undefined ? {} : { connectionId }),
      ...(modelId === undefined ? {} : { modelId }),
    },
    skillSlugs,
    mcpServerIds,
    vaultSecretNames,
    notify: {
      channelIds: notifyChannelIds,
      onEvents: notifyOnEvents,
      enableAgentTool,
      maxAgentAlerts,
    },
    capabilities,
    envVars,
    executionPolicy: {
      ...(permissionMode === undefined ? {} : { permissionMode }),
      ...(maxTurns === undefined ? {} : { maxTurns }),
      ...(maxToolCalls === undefined ? {} : { maxToolCalls }),
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
  };
}

/** 递归提取字符串/对象/数组中的所有 {{vault:<name>}} 引用名（去重排序）。 */
export function parseVaultTemplateRefs(input: unknown): readonly string[] {
  const refs = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      VAULT_TEMPLATE_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = VAULT_TEMPLATE_PATTERN.exec(value)) !== null) {
        if (match[1]) refs.add(match[1]);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item);
    }
  };
  walk(input);
  return [...refs].sort();
}

export interface ResolvedVaultTemplateResult<T> {
  readonly value: T;
  readonly usedSecrets: ReadonlyArray<{ readonly name: string; readonly plaintext: string }>;
}

/** 在内存解析 {{vault:<name>}} 模板；任一引用缺失即 fail-closed 抛出错误，并返回使用的明文以便注册脱敏器。 */
export async function resolveVaultTemplates<T>(
  input: T,
  lookup: (name: string) => Promise<string | undefined> | string | undefined
): Promise<ResolvedVaultTemplateResult<T>> {
  const refs = parseVaultTemplateRefs(input);
  const resolvedMap = new Map<string, string>();
  const usedSecrets: Array<{ readonly name: string; readonly plaintext: string }> = [];

  for (const name of refs) {
    const plaintext = await lookup(name);
    if (plaintext === undefined) {
      throw new RuntimeEnvValidationError('VAULT_SECRET_MISSING', `Vault secret '${name}' is not present`);
    }
    resolvedMap.set(name, plaintext);
    usedSecrets.push({ name, plaintext });
  }

  const replaceInValue = (value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.replace(VAULT_TEMPLATE_PATTERN, (_full, name: string) => resolvedMap.get(name) ?? '');
    }
    if (Array.isArray(value)) {
      return value.map(replaceInValue);
    }
    if (value !== null && typeof value === 'object') {
      const next: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        next[k] = replaceInValue(v);
      }
      return next;
    }
    return value;
  };

  return {
    value: replaceInValue(input) as T,
    usedSecrets,
  };
}

export type RuntimeSkillSourceKind = 'manual' | 'zip' | 'directory';

export interface RuntimeSkillAsset {
  readonly path: string;
  readonly content: string;
}

export interface RuntimeSkillRecord {
  readonly tenantId: string;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly version: string;
  readonly skillMd: string;
  readonly assets: readonly RuntimeSkillAsset[];
  readonly tags: readonly string[];
  readonly sourceKind: RuntimeSkillSourceKind;
  readonly enabled: boolean;
  readonly digest: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface RuntimeSkillWrite {
  readonly name: string;
  readonly description?: string;
  readonly version?: string;
  readonly skillMd: string;
  readonly assets?: readonly RuntimeSkillAsset[];
  readonly tags?: readonly string[];
  readonly sourceKind?: RuntimeSkillSourceKind;
  readonly enabled?: boolean;
  readonly digest: string;
  readonly updatedBy?: string;
}

export interface RuntimeSkillStore {
  listRuntimeSkills(tenantId: string): Promise<readonly RuntimeSkillRecord[]>;
  getRuntimeSkill(tenantId: string, slug: string): Promise<RuntimeSkillRecord | undefined>;
  upsertRuntimeSkill(tenantId: string, slug: string, write: RuntimeSkillWrite, nowIso: string): Promise<RuntimeSkillRecord>;
  deleteRuntimeSkill(tenantId: string, slug: string): Promise<boolean>;
}

/** 校验 Skill 附属资产相对路径：禁止绝对路径、`..`、`.`、`\` 与控制字符。 */
export function validateSkillAssetPath(assetPath: string): string | undefined {
  if (typeof assetPath !== 'string' || assetPath.length === 0 || assetPath.length > 256) {
    return 'Asset path must be 1..256 characters';
  }
  if (assetPath.startsWith('/') || assetPath.includes('\\')) {
    return 'Asset path must be a relative POSIX path';
  }
  for (let i = 0; i < assetPath.length; i += 1) {
    const code = assetPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return 'Asset path contains control characters';
    }
  }
  const segments = assetPath.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg === '.' || seg === '..') {
      return `Invalid path segment in '${assetPath}'`;
    }
  }
  return undefined;
}

export function computeSkillDigest(skillMd: string, assets: readonly RuntimeSkillAsset[]): string {
  const hash = createHash('sha256');
  hash.update('skill_md\0');
  hash.update(skillMd, 'utf8');
  const sorted = [...assets].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const asset of sorted) {
    hash.update('\0asset\0');
    hash.update(asset.path, 'utf8');
    hash.update('\0');
    hash.update(asset.content, 'utf8');
  }
  return `sha256:${hash.digest('hex')}`;
}

export function parseSkillFrontmatter(skillMd: string): {
  readonly name?: string;
  readonly description?: string;
  readonly version?: string;
  readonly tags?: readonly string[];
} {
  const normalized = skillMd.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return {};
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx < 0) return {};
  const block = normalized.slice(4, endIdx);
  let name: string | undefined;
  let description: string | undefined;
  let version: string | undefined;
  const tags: string[] = [];
  let inTagsList = false;

  const stripQuotes = (raw: string): string => {
    const trimmed = raw.trim();
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    return trimmed;
  };

  for (const line of block.split('\n')) {
    if (inTagsList) {
      const itemMatch = /^\s*-\s+(.+)$/.exec(line);
      if (itemMatch?.[1]) {
        const tag = stripQuotes(itemMatch[1]);
        if (tag) tags.push(tag);
        continue;
      }
      if (/^\s*$/.test(line)) continue;
      inTagsList = false;
    }
    const kv = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim();
    if (key === 'name' && val) name = stripQuotes(val);
    else if (key === 'description' && val) description = stripQuotes(val);
    else if (key === 'version' && val) version = stripQuotes(val);
    else if (key === 'tags') {
      if (val.startsWith('[') && val.endsWith(']')) {
        for (const part of val.slice(1, -1).split(',')) {
          const tag = stripQuotes(part);
          if (tag) tags.push(tag);
        }
      } else if (!val) {
        inTagsList = true;
      } else {
        for (const part of val.split(',')) {
          const tag = stripQuotes(part);
          if (tag) tags.push(tag);
        }
      }
    }
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
    ...(version ? { version } : {}),
    ...(tags.length > 0 ? { tags } : {}),
  };
}

export type McpServerTransport = 'streamable-http' | 'sse' | 'stdio';

export interface McpServerToolSummary {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export interface McpServerRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly transport: McpServerTransport;
  readonly endpointUrl?: string;
  readonly command?: string;
  readonly args: readonly string[];
  readonly headersTemplate: Readonly<Record<string, string>>;
  readonly envTemplate: Readonly<Record<string, string>>;
  readonly toolAllowlist: readonly string[];
  readonly toolDenylist: readonly string[];
  readonly timeoutMs: number;
  readonly enabled: boolean;
  readonly cachedTools: readonly McpServerToolSummary[];
  readonly lastProbedAt?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface McpServerWrite {
  readonly name: string;
  readonly transport: McpServerTransport;
  readonly endpointUrl?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly headersTemplate?: Readonly<Record<string, string>>;
  readonly envTemplate?: Readonly<Record<string, string>>;
  readonly toolAllowlist?: readonly string[];
  readonly toolDenylist?: readonly string[];
  readonly timeoutMs?: number;
  readonly enabled?: boolean;
  readonly updatedBy?: string;
}

export interface McpServerStore {
  listMcpServers(tenantId: string): Promise<readonly McpServerRecord[]>;
  getMcpServer(tenantId: string, id: string): Promise<McpServerRecord | undefined>;
  upsertMcpServer(tenantId: string, id: string, write: McpServerWrite, nowIso: string): Promise<McpServerRecord>;
  updateMcpServerProbe(
    tenantId: string,
    id: string,
    cachedTools: readonly McpServerToolSummary[],
    probedAtIso: string
  ): Promise<McpServerRecord | undefined>;
  deleteMcpServer(tenantId: string, id: string): Promise<boolean>;
}

export type NotificationChannelKind = 'webhook' | 'hela' | 'feishu' | 'dingtalk';
export type NotificationTriggerKind = 'test' | 'lifecycle' | 'agent_alert';
export type NotificationSeverity = 'info' | 'warning' | 'critical';
export type NotificationDeliveryStatus = 'sent' | 'failed' | 'rate_limited';

export interface NotificationChannelRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly name: string;
  readonly kind: NotificationChannelKind;
  readonly config: Readonly<Record<string, unknown>>;
  readonly enabled: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy?: string;
}

export interface NotificationChannelWrite {
  readonly name: string;
  readonly kind: NotificationChannelKind;
  readonly config: Readonly<Record<string, unknown>>;
  readonly enabled?: boolean;
  readonly updatedBy?: string;
}

export interface NotificationDeliveryRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly channelId: string;
  readonly taskId?: string;
  readonly triggerKind: NotificationTriggerKind;
  readonly severity: NotificationSeverity;
  readonly status: NotificationDeliveryStatus;
  readonly httpStatus?: number;
  readonly errorMessage?: string;
  readonly payloadPreview?: string;
  readonly createdAt: string;
}

export interface NotificationDeliveryWrite {
  readonly id: string;
  readonly channelId: string;
  readonly taskId?: string;
  readonly triggerKind: NotificationTriggerKind;
  readonly severity: NotificationSeverity;
  readonly status: NotificationDeliveryStatus;
  readonly httpStatus?: number;
  readonly errorMessage?: string;
  readonly payloadPreview?: string;
  readonly createdAt: string;
}

export interface NotificationDeliveryFilter {
  readonly taskId?: string;
  readonly channelId?: string;
  readonly limit?: number;
}

export interface NotificationStore {
  listNotificationChannels(tenantId: string): Promise<readonly NotificationChannelRecord[]>;
  getNotificationChannel(tenantId: string, id: string): Promise<NotificationChannelRecord | undefined>;
  upsertNotificationChannel(tenantId: string, id: string, write: NotificationChannelWrite, nowIso: string): Promise<NotificationChannelRecord>;
  deleteNotificationChannel(tenantId: string, id: string): Promise<boolean>;
  appendNotificationDelivery(tenantId: string, write: NotificationDeliveryWrite): Promise<NotificationDeliveryRecord>;
  listNotificationDeliveries(tenantId: string, filter?: NotificationDeliveryFilter): Promise<readonly NotificationDeliveryRecord[]>;
}
