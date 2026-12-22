import { isMock, MockHttpError, mockDownload, mockSend } from './mock';
import { getSettings } from './settings';
import type { ChatModelSelection } from './connection-models';
import type {
  AdhocTaskCreate, ApiStatsErrorItem, ApiStatsKeyDetailResponse, ApiStatsKeysResponse, ApiStatsOverview, ApiStatsQuery, ApiStatsRouteItem, ApiStatsRouteSort,
  AppCreateResult, AppDetail, AppDraft, AppRelease, AppReleaseDetail, AppReleaseResult, AppRunDetail, AppRunList, AppScheduleList, AppScheduleSyncResult, AppSummary,
  CatalogModelPage, CatalogProviderPage, CatalogStatus, ChatRun, HarnixSettings, HarnessDescriptor, HarnessHealthCheckResult, HarnessKind,
  McpServerProbeResult, McpServerRecord, McpServerWrite, Message,
  NotificationChannelRecord, NotificationChannelWrite, NotificationDeliveryRecord,
  NetProbeRule, NetProbeRuleWrite,
  PackageRunResult, ProviderConnection,
  ProviderConnectionCheck, ProviderConnectionCheckResult, ProviderConnectionModelsQuery, ProviderConnectionModelsResult, ProviderConnectionWrite, RunAgentSettings,
  RunLogPage, RuntimeBindingRecord, RuntimeProfile, RuntimeProfilePreviewResult, RuntimeProfileWrite,
  RuntimeSkillImportInput, RuntimeSkillRecord, RuntimeSkillWrite,
  ScheduleDefinition, ScheduleSnapshot, ScheduleTriggerEvent, ScheduleTriggerResult, ScheduleUpdateInput, Session, SessionDetail, SessionList,
  SshTarget, SshTargetWrite,
  TaskArtifact, TaskArtifactList, TaskEvent, TaskRuntimeEnvInput,
  TaskStatus, TaskView, TimelineEvent,
  VaultSecret, VaultSecretWrite
} from './types';

/** Chat provider reference: `modelId` only when a specific model of the connection was picked. */
const providerBody = ({ connectionId, modelId }: ChatModelSelection): { connectionId: string; modelId?: string } =>
  modelId === undefined || modelId === '' ? { connectionId } : { connectionId, modelId };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable = false,
    /** Server error payload beyond code/message (e.g. `currentRevision` on draft conflicts). */
    readonly details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function apiUrl(path: string, query?: Record<string, string | number | boolean | undefined>): string {
  const base = getSettings().apiBaseUrl.replace(/\/+$/, '');
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined && value !== '') params.set(key, String(value));
  const qs = params.toString();
  return `${base}${path}${qs ? `?${qs}` : ''}`;
}

type Query = Record<string, string | number | boolean | undefined>;

function errorFrom(status: number, statusText: string, data: unknown): ApiError {
  const body = data as { error?: { code?: string; message?: string; retryable?: boolean; [key: string]: unknown }; code?: string; message?: string } | undefined;
  const code = body?.error?.code ?? body?.code ?? `HTTP_${status}`;
  const message = body?.error?.message ?? body?.message ?? statusText;
  return new ApiError(status, code, message, body?.error?.retryable ?? false, body?.error);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  try { return text ? JSON.parse(text) : undefined; } catch { return text; }
}

async function request<T>(method: string, path: string, options: { query?: Query; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  if (isMock()) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    let data: unknown;
    try { data = mockSend(method, path, options.body, options.query); } catch (error) {
      if (error instanceof MockHttpError) throw new ApiError(error.status, error.code, error.message, false, error.details);
      throw error;
    }
    if (data === undefined) {
      if (method !== 'GET') throw new ApiError(400, 'MOCK_READ_ONLY', 'Mock mode is read-only for this endpoint — nothing is sent to agent-api.');
      throw new ApiError(404, 'MOCK_NOT_FOUND', `No mock data for ${path}`);
    }
    return data as T;
  }
  const headers: Record<string, string> = { accept: 'application/json', ...(options.headers ?? {}) };
  const init: RequestInit = { method, headers };
  if (options.body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(options.body); }
  else if (method === 'POST') { headers['content-type'] = 'application/json'; init.body = '{}'; }
  const response = await fetch(apiUrl(path, options.query), init);
  if (response.status === 204) return undefined as T;
  const data = await readJson(response);
  if (!response.ok) throw errorFrom(response.status, response.statusText, data);
  return data as T;
}

async function download(path: string, query?: Query): Promise<Blob> {
  if (isMock()) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    const blob = await mockDownload(path);
    if (blob === undefined) throw new ApiError(404, 'MOCK_NOT_FOUND', `No mock download for ${path}`);
    return blob;
  }
  const response = await fetch(apiUrl(path, query), { method: 'GET', headers: { accept: 'application/gzip' } });
  if (!response.ok) throw errorFrom(response.status, response.statusText, await readJson(response));
  return response.blob();
}

async function uploadArchive(path: string, file: Blob, fileName: string, ifMatch?: string): Promise<unknown> {
  if (isMock()) {
    await new Promise((resolve) => setTimeout(resolve, 120));
    throw new ApiError(400, 'MOCK_IMPORT_UNSUPPORTED', 'Mock mode cannot parse archives — upload against agent-api.');
  }
  const form = new FormData();
  form.append('file', file, fileName);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (ifMatch !== undefined) headers['if-match'] = ifMatch;
  const response = await fetch(apiUrl(path), { method: 'POST', headers, body: form });
  const data = await readJson(response);
  if (!response.ok) throw errorFrom(response.status, response.statusText, data);
  return data;
}

const enc = encodeURIComponent;
const etag = (revision: number): string => `"r${revision}"`;

export const api = {
  health: () => request<{ status: string }>('GET', '/livez'),
  ready: () => request<Record<string, unknown>>('GET', '/readyz'),

  chat: {
    listSessions: (query: { limit?: number | undefined; q?: string | undefined; archived?: boolean | undefined; cursor?: string | undefined; locale?: string | undefined } = {}) => request<SessionList>('GET', '/v1/chat/sessions', { query }),
    createSession: (title?: string, harness?: { harnessKind?: HarnessKind | undefined; acpAgentId?: string | undefined }) => request<Session>('POST', '/v1/chat/sessions', {
      body: {
        ...(title ? { title } : {}),
        ...(harness?.harnessKind ? { harnessKind: harness.harnessKind } : {}),
        ...(harness?.acpAgentId ? { acpAgentId: harness.acpAgentId } : {}),
      }
    }),
    updateSessionHarness: (id: string, body: { harnessKind: HarnessKind; acpAgentId?: string | null }) =>
      request<Session>('PATCH', `/v1/chat/sessions/${enc(id)}`, { body }),
    getSession: (id: string) => request<SessionDetail>('GET', `/v1/chat/sessions/${enc(id)}`),
    archive: (id: string) => request<Session>('POST', `/v1/chat/sessions/${enc(id)}/archive`),
    unarchive: (id: string) => request<Session>('POST', `/v1/chat/sessions/${enc(id)}/unarchive`),
    remove: (id: string) => request<void>('DELETE', `/v1/chat/sessions/${enc(id)}`),
    submit: (id: string, text: string, provider?: ChatModelSelection, harness?: { harnessKind?: HarnessKind | undefined; acpAgentId?: string | undefined }) =>
      request<{ message: Message; run: ChatRun }>('POST', `/v1/chat/sessions/${enc(id)}/messages`, {
        body: {
          parts: [{ kind: 'text', text }],
          ...(provider ? { provider: providerBody(provider) } : {}),
          ...(harness?.harnessKind ? { harnessKind: harness.harnessKind } : {}),
          ...(harness?.acpAgentId ? { acpAgentId: harness.acpAgentId } : {}),
        }
      }),
    retryRun: (runId: string, provider?: ChatModelSelection, harness?: { harnessKind?: HarnessKind | undefined; acpAgentId?: string | undefined }) =>
      request<{ run: ChatRun }>('POST', `/v1/chat/runs/${enc(runId)}/retry`, {
        body: {
          ...(provider ? { provider: providerBody(provider) } : {}),
          ...(harness?.harnessKind ? { harnessKind: harness.harnessKind } : {}),
          ...(harness?.acpAgentId ? { acpAgentId: harness.acpAgentId } : {}),
        }
      }),
    events: (id: string, afterSequence = 0) => request<{ events: TimelineEvent[] }>('GET', `/v1/chat/sessions/${enc(id)}/events`, { query: { afterSequence } }),
    timelineUrl: (id: string, afterSequence = 0) => apiUrl(`/v1/chat/sessions/${enc(id)}/timeline`, { afterSequence })
  },

  tasks: {
    list: (query: { status?: TaskStatus | undefined; taskType?: string | undefined; environment?: string | undefined; limit?: number | undefined } = {}) => request<{ tasks: TaskView[] }>('GET', '/v1/tasks', { query }),
    get: (id: string) => request<TaskView>('GET', `/v1/tasks/${enc(id)}`),
    update: (id: string, body: { description: string | null }) => request<TaskView>('PATCH', `/v1/tasks/${enc(id)}`, { body }),
    events: (id: string) => request<{ events: TaskEvent[] }>('GET', `/v1/tasks/${enc(id)}/events`),
    artifacts: (id: string) => request<TaskArtifactList>('GET', `/v1/tasks/${enc(id)}/artifacts`),
    artifact: (id: string, artifactId: string) => request<TaskArtifact & { content?: string; encoding?: string }>('GET', `/v1/tasks/${enc(id)}/artifacts/${enc(artifactId)}`),
    runLogs: (id: string, query: { runId?: string; attemptId?: string; fromSequence?: number; limit?: number } = {}) => request<RunLogPage>('GET', `/v1/tasks/${enc(id)}/run-logs`, { query }),
    signal: (id: string, kind: 'pause' | 'resume') => request<unknown>('POST', `/v1/tasks/${enc(id)}/signals`, { body: { kind } }),
    cancel: (id: string) => request<unknown>('POST', `/v1/tasks/${enc(id)}/cancel`, { body: {} }),
    retry: (id: string) => request<unknown>('POST', `/v1/tasks/${enc(id)}/retry`, { body: {} }),
    createAdhoc: (body: AdhocTaskCreate) => request<TaskView & { inputRef: string }>('POST', '/v1/tasks/adhoc', { body })
  },

  apps: {
    list: () => request<{ apps: AppSummary[] }>('GET', '/v1/apps'),
    get: (id: string) => request<AppDetail>('GET', `/v1/apps/${enc(id)}`),
    create: (body: { appId: string; name?: string; description?: string }) => request<AppCreateResult>('POST', '/v1/apps', { body }),
    update: (id: string, body: { name?: string; description?: string }, revision?: number) => request<AppSummary>('PATCH', `/v1/apps/${enc(id)}`, {
      body, ...(revision === undefined ? {} : { headers: { 'if-match': etag(revision) } })
    }),
    remove: (id: string, options?: { cascadeSchedules?: boolean }) =>
      request<unknown>('DELETE', `/v1/apps/${enc(id)}`, options?.cascadeSchedules ? { query: { cascadeSchedules: true } } : {}),
    getDraft: (id: string) => request<AppDraft>('GET', `/v1/apps/${enc(id)}/draft`),
    putDraft: (id: string, files: Record<string, string>, revision?: number) => request<AppDraft>('PUT', `/v1/apps/${enc(id)}/draft`, {
      body: { files }, ...(revision === undefined ? {} : { headers: { 'if-match': etag(revision) } })
    }),
    importDraft: async (id: string, file: Blob, fileName: string, revision?: number) =>
      await uploadArchive(`/v1/apps/${enc(id)}/draft/import`, file, fileName, revision === undefined ? undefined : etag(revision)) as AppDraft,
    exportDraft: (id: string) => download(`/v1/apps/${enc(id)}/draft/export`),
    publish: (id: string, baseRevision: number, options?: { allowBreakingSchedules?: boolean }) =>
      request<AppReleaseResult>('POST', `/v1/apps/${enc(id)}/releases`, {
        body: { baseRevision, ...(options?.allowBreakingSchedules ? { allowBreakingSchedules: true } : {}) }
      }),
    listReleases: (id: string) => request<{ schemaVersion: string; appId: string; releases: AppRelease[] }>('GET', `/v1/apps/${enc(id)}/releases`),
    getRelease: (id: string, releaseId: string) => request<AppReleaseDetail>('GET', `/v1/apps/${enc(id)}/releases/${enc(releaseId)}`),
    exportRelease: (id: string, releaseId: string, format: 'source' | 'bundle') =>
      download(`/v1/apps/${enc(id)}/releases/${enc(releaseId)}/export`, { format }),
    runs: (id: string, query: { releaseId?: string | undefined; task?: string | undefined; scheduleId?: string | undefined; source?: 'manual' | 'schedule' | undefined; limit?: number | undefined } = {}) =>
      request<AppRunList>('GET', `/v1/apps/${enc(id)}/runs`, { query }),
    run: (id: string, taskId: string) => request<AppRunDetail>('GET', `/v1/apps/${enc(id)}/runs/${enc(taskId)}`),
    schedules: (id: string) => request<AppScheduleList>('GET', `/v1/apps/${enc(id)}/schedules`),
    syncSchedules: (id: string, body: { dryRun?: boolean; releaseId?: string; allowedEnvironments?: ('local' | 'development' | 'staging' | 'production')[] } = {}) =>
      request<AppScheduleSyncResult>('POST', `/v1/apps/${enc(id)}/schedules/sync`, { body }),
    getRuntimeEnv: (id: string) => request<RuntimeBindingRecord>('GET', `/v1/apps/${enc(id)}/runtime-env`),
    putRuntimeEnv: (id: string, body: { profileId?: string; override: TaskRuntimeEnvInput }) =>
      request<RuntimeBindingRecord>('PUT', `/v1/apps/${enc(id)}/runtime-env`, { body }),
    deleteRuntimeEnv: (id: string) => request<{ deleted: boolean; appId: string }>('DELETE', `/v1/apps/${enc(id)}/runtime-env`),
  },
  releases: {
    run: (releaseId: string, body: { task?: string; params?: Record<string, string | number>; description?: string; runtimeEnv?: TaskRuntimeEnvInput } = {}) =>
      request<PackageRunResult>('POST', `/v1/releases/${enc(releaseId)}/runs`, { body })
  },

  schedules: {
    list: (query: { appId?: string | undefined; task?: string | undefined; state?: 'ACTIVE' | 'PAUSED' | undefined } = {}) =>
      request<{ schedules: ScheduleSnapshot[] }>('GET', '/v1/schedules', { query }),
    get: (id: string) => request<ScheduleSnapshot>('GET', `/v1/schedules/${enc(id)}`),
    triggers: (id: string, limit = 50) => request<{ events: ScheduleTriggerEvent[] }>('GET', `/v1/schedules/${enc(id)}/triggers`, { query: { limit } }),
    create: (definition: ScheduleDefinition, releaseId: string, runtimeEnv?: TaskRuntimeEnvInput) =>
      request<ScheduleSnapshot>('POST', '/v1/schedules', { body: { definition, releaseId, ...(runtimeEnv ? { runtimeEnv } : {}) } }),
    getRuntimeEnv: (id: string) => request<RuntimeBindingRecord>('GET', `/v1/schedules/${enc(id)}/runtime-env`),
    putRuntimeEnv: (id: string, body: { profileId?: string; override: TaskRuntimeEnvInput }) =>
      request<RuntimeBindingRecord>('PUT', `/v1/schedules/${enc(id)}/runtime-env`, { body }),
    deleteRuntimeEnv: (id: string) => request<{ deleted: boolean; scheduleId: string }>('DELETE', `/v1/schedules/${enc(id)}/runtime-env`),
    update: (id: string, body: ScheduleUpdateInput) =>
      request<ScheduleSnapshot>('PUT', `/v1/schedules/${enc(id)}`, { body }),
    trigger: (id: string) => request<ScheduleTriggerResult>('POST', `/v1/schedules/${enc(id)}/trigger`),
    action: (id: string, action: 'pause' | 'resume') => request<ScheduleSnapshot>('POST', `/v1/schedules/${enc(id)}/${action}`),
    remove: (id: string) => request<unknown>('DELETE', `/v1/schedules/${enc(id)}`)
  },

  providers: {
    list: () => request<{ connections: ProviderConnection[] }>('GET', '/v1/provider-connections'),
    create: (body: ProviderConnectionWrite) => request<{ connection: ProviderConnection }>('POST', '/v1/provider-connections', { body }),
    update: (id: string, body: Partial<ProviderConnectionWrite>) => request<{ connection: ProviderConnection }>('PUT', `/v1/provider-connections/${enc(id)}`, { body }),
    remove: (id: string) => request<unknown>('DELETE', `/v1/provider-connections/${enc(id)}`),
    settings: () => request<RunAgentSettings>('GET', '/v1/run-agent/settings'),
    updateSettings: (providerConnectionId: string) => request<RunAgentSettings>('PUT', '/v1/run-agent/settings', { body: { providerConnectionId } }),
    updateHarnixSettings: (body: { providerConnectionId?: string; harnixSettings?: HarnixSettings }) =>
      request<RunAgentSettings>('PUT', '/v1/run-agent/settings', { body }),
    harnessDescriptors: () => request<{ descriptors: HarnessDescriptor[] }>('GET', '/v1/harness/descriptors'),
    checkHarness: (body: { kind: HarnessKind; harnixSettings?: HarnixSettings; providerConnectionId?: string; modelId?: string; acpAgentId?: string }) =>
      request<HarnessHealthCheckResult>('POST', '/v1/harness/check', { body }),
    catalogStatus: () => request<CatalogStatus>('GET', '/v1/provider-catalog/status'),
    catalogProviders: (query: { q?: string; limit?: number; cursor?: string } = {}) => request<CatalogProviderPage>('GET', '/v1/provider-catalog/providers', { query }),
    catalogModels: (query: { providerId?: string; q?: string; status?: string; limit?: number; cursor?: string } = {}) => request<CatalogModelPage>('GET', '/v1/provider-catalog/models', { query }),
    syncCatalog: () => request<{ syncedAt?: string; status?: string }>('POST', '/v1/provider-catalog/sync'),
    checkConnection: (body: ProviderConnectionCheck) => request<ProviderConnectionCheckResult>('POST', '/v1/provider-catalog/check-connection', { body }),
    connectionModels: (body: ProviderConnectionModelsQuery) => request<ProviderConnectionModelsResult>('POST', '/v1/provider-connections/models', { body })
  },

  capabilities: {
    listNetProbeRules: () => request<{ items: NetProbeRule[] }>('GET', '/v1/net-probe-rules'),
    upsertNetProbeRule: (id: string, body: NetProbeRuleWrite) => request<NetProbeRule>('PUT', `/v1/net-probe-rules/${enc(id)}`, { body }),
    deleteNetProbeRule: (id: string) => request<{ deleted: boolean; id: string }>('DELETE', `/v1/net-probe-rules/${enc(id)}`),
    listSshTargets: () => request<{ items: SshTarget[] }>('GET', '/v1/ssh-targets'),
    upsertSshTarget: (alias: string, body: SshTargetWrite) => request<SshTarget>('PUT', `/v1/ssh-targets/${enc(alias)}`, { body }),
    deleteSshTarget: (alias: string) => request<{ deleted: boolean; alias: string }>('DELETE', `/v1/ssh-targets/${enc(alias)}`)
  },

  apiStats: {
    overview: (query: ApiStatsQuery = {}) => request<ApiStatsOverview>('GET', '/v1/api-stats/overview', { query: query as Query }),
    routes: (query: ApiStatsQuery & { sort?: ApiStatsRouteSort; limit?: number } = {}) =>
      request<{ items: ApiStatsRouteItem[] }>('GET', '/v1/api-stats/routes', { query: query as Query }),
    errors: (query: ApiStatsQuery & { limit?: number } = {}) =>
      request<{ items: ApiStatsErrorItem[] }>('GET', '/v1/api-stats/errors', { query: query as Query }),
    apiKeys: (query: ApiStatsQuery = {}) => request<ApiStatsKeysResponse>('GET', '/v1/api-stats/api-keys', { query: query as Query }),
    apiKeyDetail: (keyId: string, query: ApiStatsQuery = {}) =>
      request<ApiStatsKeyDetailResponse>('GET', `/v1/api-stats/api-keys/${enc(keyId)}`, { query: query as Query })
  },

  vault: {
    list: () => request<{ items: VaultSecret[] }>('GET', '/v1/vault/secrets'),
    upsert: (name: string, body: VaultSecretWrite) => request<VaultSecret>('PUT', `/v1/vault/secrets/${enc(name)}`, { body }),
    remove: (name: string) => request<{ deleted: boolean; name: string }>('DELETE', `/v1/vault/secrets/${enc(name)}`)
  },

  runtimeProfiles: {
    list: () => request<{ items: RuntimeProfile[] }>('GET', '/v1/runtime-profiles'),
    create: (body: RuntimeProfileWrite & { id: string }) => request<RuntimeProfile>('POST', '/v1/runtime-profiles', { body }),
    update: (id: string, body: RuntimeProfileWrite) => request<RuntimeProfile>('PUT', `/v1/runtime-profiles/${enc(id)}`, { body }),
    remove: (id: string) => request<{ deleted: boolean; id: string }>('DELETE', `/v1/runtime-profiles/${enc(id)}`),
    preview: (id: string, override?: Record<string, unknown>) =>
      request<RuntimeProfilePreviewResult>('POST', `/v1/runtime-profiles/${enc(id)}/resolve-preview`, { body: override ? { override } : {} })
  },

  skills: {
    list: () => request<{ items: RuntimeSkillRecord[] }>('GET', '/v1/skills'),
    get: (slug: string) => request<{ skill: RuntimeSkillRecord }>('GET', `/v1/skills/${enc(slug)}`),
    create: (body: RuntimeSkillWrite & { slug: string }) => request<{ skill: RuntimeSkillRecord }>('POST', '/v1/skills', { body }),
    update: (slug: string, body: Partial<RuntimeSkillWrite>) => request<{ skill: RuntimeSkillRecord }>('PUT', `/v1/skills/${enc(slug)}`, { body }),
    remove: (slug: string) => request<{ deleted: boolean; slug: string }>('DELETE', `/v1/skills/${enc(slug)}`),
    import: (body: RuntimeSkillImportInput) => request<{ skill: RuntimeSkillRecord }>('POST', '/v1/skills/import', { body })
  },

  mcpServers: {
    list: () => request<{ items: McpServerRecord[] }>('GET', '/v1/mcp-servers'),
    get: (id: string) => request<{ server: McpServerRecord }>('GET', `/v1/mcp-servers/${enc(id)}`),
    create: (body: McpServerWrite & { id: string }) => request<{ server: McpServerRecord }>('POST', '/v1/mcp-servers', { body }),
    update: (id: string, body: Partial<McpServerWrite>) => request<{ server: McpServerRecord }>('PUT', `/v1/mcp-servers/${enc(id)}`, { body }),
    remove: (id: string) => request<{ deleted: boolean; id: string }>('DELETE', `/v1/mcp-servers/${enc(id)}`),
    probe: (id: string) => request<McpServerProbeResult>('POST', `/v1/mcp-servers/${enc(id)}/probe`, { body: {} })
  },

  notify: {
    listChannels: () => request<{ items: NotificationChannelRecord[] }>('GET', '/v1/notify-channels'),
    createChannel: (body: NotificationChannelWrite & { id: string }) => request<{ channel: NotificationChannelRecord }>('POST', '/v1/notify-channels', { body }),
    updateChannel: (id: string, body: Partial<NotificationChannelWrite>) => request<{ channel: NotificationChannelRecord }>('PUT', `/v1/notify-channels/${enc(id)}`, { body }),
    removeChannel: (id: string) => request<{ deleted: boolean; id: string }>('DELETE', `/v1/notify-channels/${enc(id)}`),
    testChannel: (id: string, body?: { title?: string; message?: string }) => request<{ ok: boolean; delivery: NotificationDeliveryRecord }>('POST', `/v1/notify-channels/${enc(id)}/test`, { body: body ?? {} }),
    listDeliveries: (query?: { taskId?: string; channelId?: string; limit?: number }) =>
      request<{ items: NotificationDeliveryRecord[] }>('GET', '/v1/notify-deliveries', { ...(query ? { query: query as Query } : {}) })
  }
};
