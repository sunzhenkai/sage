/**
 * Wire types mirrored from agent-api routes and @sage/app-contracts / @sage/task-domain schemas.
 * Kept local so the browser bundle does not depend on server-side packages (typebox, node APIs).
 */
export interface ApiErrorBody { error: { code: string; message?: string; retryable?: boolean } }

// ---- chat (apps/agent-api/src/index.ts) ----
export interface ArtifactReference { artifactId: string; name: string; mediaType: string; sizeBytes: number; [key: string]: unknown }
export type MessagePart = { kind: 'text'; text: string } | { kind: 'artifact'; artifact: ArtifactReference };
export interface ChatError { code: string; message: string; retryable: boolean }
export type ChatRunStatus = 'active' | 'paused' | 'succeeded' | 'failed';
export type HarnessKind = 'native' | 'pi' | 'acp';
export type HarnessPermissionMode = 'allow_all' | 'readonly' | 'deny_all';

export interface NativeHarnessSettings {
  providerInstanceId?: string;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: 'low' | 'medium' | 'high';
  thinkingBudgetTokens?: number;
  maxTurns: number;
  maxToolCalls: number;
  maxToolCallsPerTurn: number;
  timeoutMs: number;
  includeUsage: boolean;
  permissionMode: HarnessPermissionMode;
}

export interface PiHarnessSettings {
  providerInstanceId?: string;
  model?: string;
  reasoning: boolean;
  reasoningEffort?: 'low' | 'medium' | 'high';
  thinkingBudgetTokens?: number;
  contextWindow: number;
  maxTokens: number;
  maxTurns: number;
  maxToolCalls: number;
  maxToolCallsPerTurn: number;
  timeoutMs: number;
  permissionMode: HarnessPermissionMode;
}

export interface AcpAgentPermissionSettings {
  mode: 'auto' | 'ask';
  allowRead: boolean;
  allowSearch: boolean;
  allowFetch: boolean;
  allowWrite: boolean;
  allowExecute: boolean;
}

export interface AcpAgentEntry {
  id: string;
  name: string;
  enabled: boolean;
  command: string;
  args: string[];
  envPassthrough: string[];
  envOverrides?: Record<string, string>;
  cwdPolicy: 'workspace' | 'session';
  initTimeoutMs: number;
  promptTimeoutMs: number;
  idleTimeoutMs: number;
  permission: AcpAgentPermissionSettings;
}

export interface AcpHarnessSettings {
  defaultAgentId: string;
  maxConcurrentSessions: number;
  defaults: {
    readonlyOnly: boolean;
    onUnavailable: 'error';
  };
  agents: Record<string, AcpAgentEntry>;
}

export interface HarnixSettings {
  version: 1;
  defaultKind: HarnessKind;
  native: NativeHarnessSettings;
  pi: PiHarnessSettings;
  acp: AcpHarnessSettings;
}

export interface RedactedEnvVar {
  name: string;
  present: boolean;
}

export interface RedactedAcpAgentEntry extends Omit<AcpAgentEntry, 'envPassthrough'> {
  envPassthrough: RedactedEnvVar[];
}

export interface HarnessDescriptor {
  id: HarnessKind;
  name: string;
  summary: string;
  requiresProvider: boolean;
  capabilities: string[];
}

export interface HarnessHealthCheckDetail {
  id: string;
  name: string;
  status: 'ok' | 'error' | 'disabled';
  code?: string;
  message: string;
  agentName?: string;
  agentVersion?: string;
  protocolVersion?: number;
}

export interface HarnessHealthCheckResult {
  kind: HarnessKind;
  ok: boolean;
  status: 'ok' | 'error' | 'disabled';
  message: string;
  details?: HarnessHealthCheckDetail[];
}

export interface Session { schemaVersion: '1'; sessionId: string; status: 'open' | 'closed'; title?: string; harnessKind?: HarnessKind; acpAgentId?: string; archivedAt?: string; createdAt: string; updatedAt: string }
export interface SessionListItem extends Session { preview?: string; lastMessageRole?: 'user' | 'assistant'; lastMessageAt?: string; retentionEligibleAt?: string }
export interface SessionList { schemaVersion: '1'; items: SessionListItem[]; nextCursor?: string | null }
export interface Message { schemaVersion: '1'; messageId: string; sessionId: string; turn: number; role: 'user' | 'assistant'; parts: MessagePart[]; createdAt: string }
export interface ChatRun { schemaVersion: '1'; runId: string; sessionId: string; userMessageId: string; attempt: number; status: ChatRunStatus; retryOfRunId?: string; error?: ChatError; startedAt: string; completedAt?: string }
export interface Summary { summaryId: string; throughTurn: number; content: string; createdAt: string }
export interface SessionDetail { session: Session; messages: Message[]; runs: ChatRun[]; summaries: Summary[] }
export type TimelinePayload =
  | { kind: 'text'; text: string; messageId?: string; promotionEligibility?: 'explicit' | 'none'; role?: 'user' | 'assistant' }
  | { kind: 'tool'; toolName: string; status: 'started' | 'completed'; artifact?: ArtifactReference }
  | { kind: 'artifact'; artifact: ArtifactReference }
  | { kind: 'error'; error: ChatError }
  | { kind: 'task'; taskId?: string; messageId?: string; title: string; status: string; promotionMode?: string; ruleId?: string; reason?: string }
  | { kind: 'run'; status: ChatRunStatus; attempt: number };
export interface TimelineEvent { schemaVersion: '1'; sessionId: string; runId: string; sequence: number; occurredAt: string; payload: TimelinePayload }

// ---- tasks (apps/agent-api/src/task-api.ts) ----
export type TaskStatus = 'running' | 'paused' | 'effect_unknown' | 'succeeded' | 'failed' | 'cancelled';
export interface TaskView {
  taskId: string; taskType?: string; workflowId?: string; targetId?: string; attempt?: number; status: TaskStatus; revision?: number;
  sessionId?: string; runId?: string; messageId?: string; projectionFreshness?: string; freshnessReason?: string;
  createdAt?: string; startedAt?: string; completedAt?: string; durationMs?: number;
  projectionUpdatedAt?: string; historyObservedAt?: string; lifecyclePath?: string;
  title?: string; description?: string; runtimeEnv?: ResolvedRuntimeEnvSnapshot;
  [key: string]: unknown;
}
export interface TaskEvent { [key: string]: unknown }
export interface TaskArtifact {
  artifactId: string; name?: string; mediaType?: string; sizeBytes?: number;
  role?: 'bundle' | 'file'; [key: string]: unknown
}
export interface TaskArtifactList {
  artifacts: TaskArtifact[];
  bundle: TaskArtifact | null;
}
export interface RunLogAttempt {
  runId: string; attemptId: string;
  eventCount?: number; firstSequence?: number; lastSequence?: number; lastWrittenAt?: string;
  [key: string]: unknown
}
export interface RunLogEvent { eventId: string; runId: string; attemptId: string; sequence: number; type: string; payload: Record<string, unknown>; [key: string]: unknown }
export interface RunLogPage { attempts: RunLogAttempt[]; selected?: { runId: string; attemptId: string }; events: RunLogEvent[]; nextFromSequence?: number }

// ---- apps ----
export interface AppSummary {
  appId: string; name?: string; description?: string; status: string;
  draftRevision: number; draftDigest: string;
  releaseCount: number; latestVersion?: string; hasUnpublishedChanges: boolean;
  createdAt: string; updatedAt: string;
}
export interface AppManifestInput {
  name: string; type: string; required: boolean; enum?: (string | number)[]; default?: string | number;
}
export interface AppManifestBudget {
  maxTokens?: number; maxToolCalls?: number; maxTurns?: number; maxDurationMs?: number;
}
export interface AppManifestModelRoute {
  provider: string; model: string; fallbacks?: string[];
}
export interface SchedulePreflightCondition {
  kind: 'http-json';
  url: string;
  method?: 'GET' | 'HEAD';
  headers?: Record<string, string>;
  timeoutMs?: number;
  jsonPath: string;
  equals?: string | number | boolean;
  in?: (string | number | boolean)[];
  onError?: 'run' | 'skip' | 'fail';
}
export interface AppManifestDefaultSchedule {
  scheduleId: string;
  displayName?: string;
  enabled: boolean;
  trigger: ScheduleTrigger;
  overlapPolicy: 'SKIP' | 'ALLOW' | 'BUFFER_ONE';
  misfirePolicy: 'SKIP' | 'CATCH_UP_ONE';
  budgetRunsPerDay: number;
  params?: Record<string, string | number>;
  preflight?: SchedulePreflightCondition;
}
export interface AppManifestTask {
  name: string;
  description?: string;
  entry: string;
  references?: string[];
  inputs?: AppManifestInput[];
  budgets?: AppManifestBudget;
  modelRoute?: AppManifestModelRoute;
  capabilityRefs?: string[];
  dataSources?: { name: string; url: string }[];
  defaultSchedule?: AppManifestDefaultSchedule;
}
export interface AppManifest {
  id: string; version: string; description: string; entry: string;
  modelRoute: AppManifestModelRoute;
  budgets?: AppManifestBudget;
  skillRefs: string[]; capabilityRefs: string[];
  inputs?: AppManifestInput[]; dataSources?: { name: string; url: string }[]; tasks?: AppManifestTask[];
}
export interface AppAsset { relativePath: string; kind: string; digest: string; bytes: number; preview?: string }
export interface AppRelease {
  packageVersion: string; releaseRef: string; releaseId: string; contentDigest: string; lockDigest: string; compilerBuild: string; createdAt: string;
  sourceFilesDigest?: string;
  manifest?: AppManifest;
}
export interface AppCreateResult {
  schemaVersion?: 'App.v1'; appId: string; name?: string; description?: string; status: string;
  draftRevision: number; draftDigest: string; createdAt: string;
}

export interface AppDetail extends AppSummary {
  manifest?: AppManifest; assets?: AppAsset[]; releases: AppRelease[];
}
export interface AppDraft {
  schemaVersion: 'AppDraft.v1'; appId: string; revision: number; digest: string;
  files: Record<string, string>; updatedAt: string;
}
export interface AppReleaseProvenance {
  compilerRef: string; compilerDigest: string; compilerBuild: string; sourceDigest: string; lockDigest: string;
  sbomDigest: string; provenanceDigest: string; policyDigest: string; signatureDigest: string;
}
export interface AppReleaseDetail extends AppRelease {
  schemaVersion: 'AppReleaseDetail.v1'; appId: string; provenance: AppReleaseProvenance; assets?: AppAsset[];
}
export interface AppReleaseResult {
  schemaVersion: 'AppReleaseResult.v1'; status: 'stored' | 'existing'; appId: string; packageVersion: string;
  releaseRef: string; releaseId: string; contentDigest: string; lockDigest: string; compilerBuild: string;
  sourceFilesDigest: string; createdAt: string;
}
export type AppRunStatus = TaskStatus | 'pending';
export interface AppRun {
  taskId: string; releaseId: string; releaseVersion?: string; taskName?: string; scheduleId?: string; description?: string; source: 'manual' | 'schedule'; status: AppRunStatus;
  freshness?: string; failureCode?: string; failureDetail?: string; createdAt: string; updatedAt?: string;
}
export interface AppRunList { schemaVersion: 'AppRunList.v1'; appId: string; runs: AppRun[] }
export interface AppRunDetail { schemaVersion: 'AppRunDetail.v1'; appId: string; run: AppRun }
export interface PackageRunResult {
  schemaVersion: 'PackageRunResult.v1'; status: 'admitted' | 'existing'; taskId: string; runId: string; attemptId: string;
  releaseRef: string; releaseId: string; specRef: string; specDigest: string; inputRef: string;
}

// ---- schedules (apps/agent-api/src/schedules-api.ts) ----
export type ScheduleTrigger = { kind: 'cron'; expression: string; timezone: string } | { kind: 'interval'; everyMs: number };
export interface ScheduleDefinition {
  schemaVersion: '1'; scheduleId: string; tenantId: string; displayName?: string; trigger: ScheduleTrigger;
  overlapPolicy: 'SKIP' | 'ALLOW' | 'BUFFER_ONE'; misfirePolicy: 'SKIP' | 'CATCH_UP_ONE';
  releaseBinding: { strategy: 'FIXED'; releaseId: string; contentDigest: string } | { strategy: 'FOLLOW' };
  targetConstraints: { allowedEnvironments: ('local' | 'development' | 'staging' | 'production')[]; isolationLevel?: string; dataResidency?: string };
  budget: { limits: { dimension: 'runs' | 'tokens' | 'tool_calls' | 'cost_minor_units'; limit: number }[]; windowMs?: number };
  invocation: { task: string; params?: Record<string, string | number> };
  preflight?: SchedulePreflightCondition;
}
export interface ScheduleSnapshot {
  schemaVersion: '1'; definition: ScheduleDefinition; revision: number; state: 'ACTIVE' | 'PAUSED' | 'DELETED';
  contentDigest: string; createdAtMs: number; updatedAtMs: number; nextFireAtMs?: number;
  appId?: string; managedByApp?: boolean; latestTrigger?: ScheduleTriggerEvent;
}
export interface ScheduleTriggerEvent { scheduleId: string; occurrenceId: string; kind: 'SUCCEEDED' | 'FAILED' | 'SKIPPED' | 'MISSED'; occurredAtMs: number; taskId?: string; errorCode?: string; detail?: string }
export interface ScheduleTriggerResult { schemaVersion: 'ScheduleTriggerResult.v1'; scheduleId: string; status: 'triggered'; triggeredAt: string }
export interface ScheduleUpdateInput {
  displayName?: string | null;
  trigger?: ScheduleTrigger;
  invocation?: { task?: string; params?: Record<string, string | number> };
  params?: Record<string, string | number> | null;
  overlapPolicy?: ScheduleDefinition['overlapPolicy'];
  misfirePolicy?: ScheduleDefinition['misfirePolicy'];
  releaseBinding?: ScheduleDefinition['releaseBinding'];
  releaseId?: string;
  targetConstraints?: ScheduleDefinition['targetConstraints'];
  budget?: ScheduleDefinition['budget'];
  preflight?: SchedulePreflightCondition | null;
  runtimeEnv?: TaskRuntimeEnvInput | null;
}
export interface AppScheduleList {
  schemaVersion: 'AppScheduleListResult.v1';
  appId: string;
  schedules: ScheduleSnapshot[];
}
export interface AppScheduleSyncResult {
  schemaVersion: 'AppScheduleSyncResult.v1';
  appId: string;
  releaseId: string;
  dryRun: boolean;
  create: { scheduleId: string; task: string; initialState: 'ACTIVE' | 'PAUSED'; definition?: ScheduleDefinition }[];
  update: { scheduleId: string; task: string; changedFields: string[]; definition?: ScheduleDefinition }[];
  unchanged: { scheduleId: string; task: string }[];
  unmanaged: { scheduleId: string; task: string; reason: string }[];
  conflicts: { scheduleId: string; task: string; reason: string }[];
  applied?: { created: string[]; updated: string[] };
}

// ---- providers ----
export interface ProviderConnection { id: string; name: string; source: 'user' | 'deployment-env'; adapterKind: 'openai-compatible' | 'anthropic'; baseUrl: string; modelId: string; /** Allowed model ids, default model first; older APIs may omit it (treat as [modelId]). */ models?: string[]; providerName?: string; modelName?: string; enabled: boolean; credentialPresent: boolean; createdAt: string; updatedAt: string; updatedBy?: string }
export interface ProviderConnectionWrite { name: string; adapterKind: 'openai-compatible' | 'anthropic'; baseUrl: string; modelId: string; models?: string[]; providerName?: string; modelName?: string; apiKey?: string; enabled?: boolean }
export interface ProviderConnectionCheck { adapterKind: 'openai-compatible' | 'anthropic'; baseUrl: string; modelId: string; apiKey?: string }
export type ProviderConnectionCheckStatus = 'connected' | 'unauthorized' | 'unavailable';
export interface ProviderConnectionCheckResult { status: ProviderConnectionCheckStatus; checkedAt: string; message: string }
/** Live `/models` listing: an existing connection (stored credential) or an unsaved draft (baseUrl + apiKey). */
export interface ProviderConnectionModelsQuery { connectionId?: string; adapterKind?: 'openai-compatible' | 'anthropic'; baseUrl?: string; apiKey?: string }
export interface ProviderConnectionModelsResult { schemaVersion: 'ProviderConnectionModels.v1'; models: string[]; fetchedAt: string }

// ---- provider catalog (models.dev snapshot, apps/agent-api/src/catalog-api.ts) ----
export interface CatalogProviderItem { providerId: string; name: string; api?: string; npm?: string }
export interface CatalogProviderPage { schemaVersion: '1'; snapshotId: string; activeSince: string; stale: boolean; items: CatalogProviderItem[]; nextCursor?: string }
export interface CatalogModelItem { modelId: string; providerId: string; name: string; status: 'active' | 'deprecated' | 'legacy'; capabilities: string[]; releaseDate?: string; providerApi?: string; modelApi?: string; effectiveBaseUrl?: string }
export interface CatalogModelPage { schemaVersion: '1'; snapshotId: string; activeSince: string; stale: boolean; items: CatalogModelItem[]; nextCursor?: string }
export interface RunAgentSettings { schemaVersion: string; unset: boolean; providerConnectionId?: string; harnixSettings?: HarnixSettings; acpAgentsStatus?: RedactedAcpAgentEntry[]; updatedAt?: string; updatedBy?: string; providers: { id: string; name: string; available: boolean; modelId?: string; models?: string[] }[] }
export interface CatalogStatus { source: string; availability: string; snapshotId?: string; activeSince?: string; providerCount?: number; modelCount?: number; lastCheckedAt?: string; lastSuccessAt?: string; nextSyncAt?: string; projection?: string; [key: string]: unknown }
export interface NetProbeRule { id: string; pattern: string; ports: number[]; enabled: boolean; description?: string; createdAt: string; updatedAt: string; updatedBy?: string }
export interface NetProbeRuleWrite { pattern: string; ports?: number[]; enabled?: boolean; description?: string }
export interface SshTarget { alias: string; host: string; port: number; username: string; hasKnownHostEntry: boolean; customCheckNames: string[]; enabled: boolean; credentialPresent: boolean; createdAt: string; updatedAt: string; updatedBy?: string }
export interface SshTargetWrite { host: string; port?: number; username: string; knownHostEntry?: string; customChecks?: Record<string, string>; enabled?: boolean; privateKey?: string }

// ---- api stats (apps/agent-api/src/api-stats/routes.ts) ----
export type ApiStatsRange = '1h' | '24h' | '7d' | '30d';
export type ApiStatsStatusClass = '2xx' | '3xx' | '4xx' | '5xx';
export type ApiStatsAuthType = 'session' | 'api_key' | 'anonymous' | 'invalid_key';
export type ApiStatsRouteSort = 'count' | 'error_rate' | 'p95';

export interface ApiStatsQuery {
  range?: ApiStatsRange;
  method?: string;
  route?: string;
  status_class?: ApiStatsStatusClass;
  auth_type?: ApiStatsAuthType;
  api_key_id?: string;
}

export interface ApiStatsOverview {
  capabilities: { has_api_keys: boolean; scope: 'global' | 'user' };
  summary: {
    total_requests: number; rps: number; success_rate: number; error_4xx_rate: number; error_5xx_rate: number;
    avg_duration_ms: number; p50_ms: number; p95_ms: number; p99_ms: number; active_routes: number;
  };
  series: { bucket: string; total: number; error_4xx: number; error_5xx: number; p95_ms: number }[];
  status_distribution: { status_class: ApiStatsStatusClass; count: number }[];
  auth_sources: { auth_type: ApiStatsAuthType; count: number }[];
}

export interface ApiStatsRouteItem {
  method: string; route_template: string; count: number; error_4xx: number; error_5xx: number;
  error_rate: number; avg_ms: number; p95_ms: number; p99_ms: number;
}

export interface ApiStatsErrorItem {
  id: number; occurred_at: string; method: string; route_template: string; status_code: number; duration_ms: number;
  auth_type: ApiStatsAuthType; api_key_id: string | null; api_key_prefix: string | null; auth_outcome: string;
  client_ip: string | null; error_code: string | null;
}

export interface ApiStatsKeyItem {
  api_key_id: string; api_key_prefix: string; api_key_name: string; user_id: string | null;
  status: 'active' | 'revoked'; total_requests: number; share_rate: number;
  error_4xx: number; error_5xx: number; p95_ms: number; last_seen_at: string;
}

export interface ApiStatsKeysResponse {
  summary: { total_key_requests: number; active_key_count: number; unauthorized_401_count: number; forbidden_403_count: number };
  items: ApiStatsKeyItem[];
}

export interface ApiStatsKeyDetailResponse {
  key: {
    api_key_id: string; api_key_prefix: string; api_key_name: string; status: 'active' | 'revoked' | 'invalid';
    total_requests: number; error_4xx: number; error_5xx: number; p95_ms: number; last_seen_at: string | null;
  };
  series: { bucket: string; total: number; error_4xx: number; error_5xx: number; p95_ms: number }[];
  top_routes: { method: string; route_template: string; count: number; error_rate: number; p95_ms: number }[];
  error_routes: { method: string; route_template: string; count: number; error_4xx: number; error_5xx: number }[];
  recent_errors: ApiStatsErrorItem[];
}

// ---- runtime env: vault & profiles ----
export interface VaultSecret {
  name: string;
  description?: string;
  tags: string[];
  secretPresent: boolean;
  keyVersion?: number;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface VaultSecretWrite {
  value?: string;
  description?: string;
  tags?: string[];
}

export type RuntimeHarnessKind = 'native' | 'pi' | 'acp';
export type RuntimePermissionMode = 'readonly' | 'allow_all' | 'deny_all';
export type RuntimeNotifyLifecycleEvent = 'succeeded' | 'failed' | 'timeout' | 'effect_unknown';

export interface TaskRuntimeEnvInput {
  profileId?: string;
  harness?: { kind?: RuntimeHarnessKind; acpAgentId?: string };
  provider?: { connectionId?: string; modelId?: string };
  skillSlugs?: string[];
  mcpServerIds?: string[];
  vaultSecretNames?: string[];
  notify?: {
    channelIds?: string[];
    onEvents?: RuntimeNotifyLifecycleEvent[];
    enableAgentTool?: boolean;
    maxAgentAlerts?: number;
  };
  capabilities?: string[];
  envVars?: Record<string, string>;
  executionPolicy?: {
    permissionMode?: RuntimePermissionMode;
    maxTurns?: number;
    maxToolCalls?: number;
    maxTokens?: number;
    timeoutMs?: number;
  };
}

export interface ResolvedRuntimeEnvSnapshot {
  schemaVersion: 'RuntimeEnvSnapshot.v1';
  profileId?: string;
  harness: { kind: RuntimeHarnessKind; acpAgentId?: string };
  provider: { connectionId?: string; modelId?: string };
  skillSlugs: string[];
  mcpServerIds: string[];
  vaultSecretNames: string[];
  notify: {
    channelIds: string[];
    onEvents: RuntimeNotifyLifecycleEvent[];
    enableAgentTool: boolean;
    maxAgentAlerts: number;
  };
  capabilities: string[];
  envVars: Record<string, string>;
  executionPolicy: {
    permissionMode?: RuntimePermissionMode;
    maxTurns?: number;
    maxToolCalls?: number;
    maxTokens?: number;
    timeoutMs?: number;
  };
}

export interface RuntimeProfile {
  id: string;
  name: string;
  description?: string;
  config: TaskRuntimeEnvInput;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface RuntimeProfileWrite {
  id?: string;
  name: string;
  description?: string;
  config: TaskRuntimeEnvInput;
  isDefault?: boolean;
}

export interface RuntimeProfilePreviewResult {
  snapshot: ResolvedRuntimeEnvSnapshot;
  availability: {
    providerAvailable: boolean;
    missingVaultSecrets: string[];
  };
}

export interface RuntimeBindingRecord {
  tenantId: string;
  appId?: string;
  scheduleId?: string;
  profileId?: string;
  override: TaskRuntimeEnvInput;
  inherited?: ResolvedRuntimeEnvSnapshot;
  effective?: ResolvedRuntimeEnvSnapshot;
  updatedAt: string | null;
  updatedBy?: string;
}

export interface AdhocTaskCreate {
  title: string;
  prompt: string;
  description?: string;
  taskId?: string;
  runtimeEnv?: TaskRuntimeEnvInput;
}

export interface RuntimeSkillAsset {
  path: string;
  content: string;
}

export interface RuntimeSkillRecord {
  tenantId: string;
  slug: string;
  name: string;
  description: string;
  version: string;
  skillMd: string;
  assets: RuntimeSkillAsset[];
  tags: string[];
  sourceKind: 'manual' | 'zip' | 'directory';
  enabled: boolean;
  digest: string;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface RuntimeSkillWrite {
  slug?: string;
  name?: string;
  description?: string;
  version?: string;
  skillMd: string;
  assets?: RuntimeSkillAsset[];
  tags?: string[];
  enabled?: boolean;
}

export interface RuntimeSkillImportInput {
  slug?: string;
  skillMd?: string;
  archiveBase64?: string;
  assets?: RuntimeSkillAsset[];
  overwrite?: boolean;
}

export type McpServerTransport = 'streamable-http' | 'sse' | 'stdio';

export interface McpServerToolSummary {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpServerRecord {
  tenantId: string;
  id: string;
  name: string;
  transport: McpServerTransport;
  endpointUrl?: string;
  command?: string;
  args: string[];
  headersTemplate: Record<string, string>;
  envTemplate: Record<string, string>;
  toolAllowlist: string[];
  toolDenylist: string[];
  timeoutMs: number;
  enabled: boolean;
  cachedTools: McpServerToolSummary[];
  lastProbedAt?: string;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface McpServerWrite {
  id?: string;
  name: string;
  transport: McpServerTransport;
  endpointUrl?: string;
  command?: string;
  args?: string[];
  headersTemplate?: Record<string, string>;
  envTemplate?: Record<string, string>;
  toolAllowlist?: string[];
  toolDenylist?: string[];
  timeoutMs?: number;
  enabled?: boolean;
}

export interface McpServerProbeResult {
  ok: true;
  latencyMs: number;
  tools: McpServerToolSummary[];
  server: McpServerRecord;
}

export type NotificationChannelKind = 'webhook' | 'hela' | 'feishu' | 'dingtalk';

export interface NotificationChannelRecord {
  tenantId: string;
  id: string;
  name: string;
  kind: NotificationChannelKind;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  updatedBy?: string;
}

export interface NotificationChannelWrite {
  id?: string;
  name: string;
  kind: NotificationChannelKind;
  config: Record<string, unknown>;
  enabled?: boolean;
}

export interface NotificationDeliveryRecord {
  tenantId: string;
  id: string;
  channelId: string;
  taskId?: string;
  triggerKind: 'test' | 'lifecycle' | 'agent_alert';
  severity: 'info' | 'warning' | 'critical';
  status: 'sent' | 'failed' | 'rate_limited';
  httpStatus?: number;
  errorMessage?: string;
  payloadPreview?: string;
  createdAt: string;
}
