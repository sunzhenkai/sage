import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type, type Static } from 'typebox';
import {
  HarnixError,
  defaultHarnixSettings,
  listHarnessDescriptors,
  normalizeHarnixSettings,
  probeHarness,
  redactAcpAgents,
  type HarnixAcpPool,
  type HarnixSettings,
  type HarnessDescriptor,
  type HarnessHealthCheckResult,
  type HarnessKind,
  type HarnessProviderCredentials,
  type RedactedAcpAgentEntry,
} from '@sage/local-runtime';
import type { SecretBackend } from '@sage/secret-vault';
import { connectionModels, resolveConnectionModel, type ProviderConnectionStore, type RunAgentSettingsStore } from '@sage/task-domain';
import { probeProviderConnection, type ProviderConnectionProbe } from './provider-connection.js';

export interface RunAgentSettingsPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterRunAgentSettingsRoutesOptions {
  readonly tenantId: string;
  /** 缺省时 GET/PUT 仍可用（内存降级，便于测试）。 */
  readonly settingsStore?: RunAgentSettingsStore;
  /** 可用性来源：注册表条目。 */
  readonly providerConnections?: ProviderConnectionStore;
  readonly secretBackend?: SecretBackend;
  readonly acpPool?: HarnixAcpPool;
  readonly probeProvider?: ProviderConnectionProbe;
  readonly workspaceCwd?: string;
  readonly authenticator: RunAgentSettingsPrincipalAuthenticator;
  readonly now?: () => Date;
}

export const UpdateRunAgentSettingsRequestSchema = Type.Object({
  providerConnectionId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  harnixSettings: Type.Optional(Type.Unknown()),
}, { additionalProperties: false });
export type UpdateRunAgentSettingsRequest = Static<typeof UpdateRunAgentSettingsRequestSchema>;

export interface RunAgentProviderStatus {
  readonly id: string;
  readonly name?: string;
  /** 条目默认模型与允许的模型列表：供 Chat 模型选择器按条目分组展示。 */
  readonly modelId?: string;
  readonly models?: readonly string[];
  readonly available: boolean;
  readonly reason?: string;
}

export interface RunAgentSettingsResponse {
  readonly schemaVersion: 'RunAgentSettings.v2';
  /** true = 无默认 provider（无设置行或 legacy 归一），包运行准入将以 PROVIDER_DEPENDENCY_MISSING 拒绝。 */
  readonly unset: boolean;
  readonly providerConnectionId?: string;
  readonly harnixSettings: HarnixSettings;
  readonly acpAgentsStatus: readonly RedactedAcpAgentEntry[];
  readonly updatedAt?: string;
  readonly updatedBy?: string;
  readonly providers: readonly RunAgentProviderStatus[];
}

export interface HarnessCheckRequest {
  readonly kind: HarnessKind;
  readonly harnixSettings?: unknown;
  readonly providerConnectionId?: string;
  readonly modelId?: string;
  readonly acpAgentId?: string;
}

const sendError = (reply: FastifyReply, status: number, code: string, message: string, retryable = false): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable } });

/** 可用性解析：注册表 enabled 且凭据在场的条目列为 available；不含基于进程 env 的检测条目。 */
export const providerStatuses = async (
  connections?: ProviderConnectionStore,
  tenantId?: string
): Promise<readonly RunAgentProviderStatus[]> => {
  const statuses: RunAgentProviderStatus[] = [];
  if (connections !== undefined && tenantId !== undefined) {
    const entries = await connections.listProviderConnections(tenantId);
    for (const entry of entries) {
      statuses.push({
        id: entry.id,
        name: entry.name,
        modelId: entry.modelId,
        models: connectionModels(entry),
        available: entry.enabled && entry.credentialPresent,
        ...(entry.enabled && entry.credentialPresent ? {} : { reason: entry.credentialPresent ? 'Connection is disabled' : 'Connection has no stored credential' })
      });
    }
  }
  return statuses;
};

export function resolveStoredHarnixSettings(
  rawHarnixSettings: unknown,
  fallbackConnectionId?: string
): HarnixSettings {
  if (rawHarnixSettings !== undefined && rawHarnixSettings !== null) {
    try {
      return normalizeHarnixSettings(rawHarnixSettings);
    } catch {
      // Fallback safely if persisted data was corrupted.
    }
  }
  const base = defaultHarnixSettings();
  if (fallbackConnectionId !== undefined && fallbackConnectionId.length > 0) {
    return normalizeHarnixSettings({
      ...base,
      native: { ...base.native, providerInstanceId: fallbackConnectionId },
    });
  }
  return base;
}

export function registerRunAgentSettingsRoutes(app: FastifyInstance, options: RegisterRunAgentSettingsRoutesOptions): void {
  const now = options.now ?? (() => new Date());
  const settingsStore = options.settingsStore;
  const probeProviderFn = options.probeProvider ?? ((input) => probeProviderConnection(input));

  const principalFor = (request: FastifyRequest): { readonly principalId: string } | undefined => {
    if (options.authenticator.authenticateRequest) return options.authenticator.authenticateRequest(request);
    const auth = request.headers['x-authentication-id'];
    return typeof auth === 'string' && auth.length > 0 ? { principalId: auth } : undefined;
  };

  const settingsView = async (): Promise<RunAgentSettingsResponse> => {
    const record = settingsStore === undefined ? undefined : await settingsStore.getRunAgentSettings(options.tenantId);
    const harnixSettings = resolveStoredHarnixSettings(record?.harnixSettings, record?.providerConnectionId);
    const hasProvider = record?.providerConnectionId !== undefined && record.providerConnectionId.length > 0;
    return {
      schemaVersion: 'RunAgentSettings.v2',
      unset: !hasProvider,
      ...(hasProvider ? { providerConnectionId: record.providerConnectionId } : {}),
      harnixSettings,
      acpAgentsStatus: redactAcpAgents(harnixSettings.acp),
      ...(record?.updatedAt === undefined ? {} : { updatedAt: record.updatedAt }),
      ...(record?.updatedBy === undefined ? {} : { updatedBy: record.updatedBy }),
      providers: await providerStatuses(options.providerConnections, options.tenantId),
    };
  };

  const validateConnection = async (connectionId: string): Promise<boolean> => {
    if (options.providerConnections === undefined) return false;
    const connection = await options.providerConnections.getProviderConnection(options.tenantId, connectionId);
    return connection !== undefined && connection.enabled && connection.credentialPresent;
  };

  const resolveProviderCreds = async (
    connectionId: string | undefined,
    requestedModelId?: string
  ): Promise<HarnessProviderCredentials | undefined> => {
    if (connectionId === undefined || connectionId.length === 0) return undefined;
    if (options.providerConnections === undefined || options.secretBackend === undefined) return undefined;
    const connection = await options.providerConnections.getProviderConnection(options.tenantId, connectionId);
    if (connection === undefined || !connection.enabled) return undefined;
    const model = resolveConnectionModel(connection, requestedModelId);
    if (model === undefined) return undefined;
    const sealed = await options.providerConnections.getProviderCredential(options.tenantId, connectionId);
    if (sealed === undefined) return undefined;
    let apiKey: string;
    try {
      apiKey = options.secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
    } catch {
      return undefined;
    }
    return {
      kind: connection.adapterKind,
      baseUrl: connection.baseUrl,
      apiKey,
      model,
    };
  };

  app.get('/v1/run-agent/settings', async (request, reply) => {
    const principal = principalFor(request);
    if (!principal) return sendError(reply, 401, 'RUN_AGENT_SETTINGS_AUTHENTICATION_REQUIRED', 'Run agent settings API requires authentication');
    try {
      return await settingsView();
    } catch {
      return sendError(reply, 503, 'RUN_AGENT_SETTINGS_UNAVAILABLE', 'Run agent settings store is unavailable', true);
    }
  });

  app.put<{ Body: UpdateRunAgentSettingsRequest }>('/v1/run-agent/settings', {
    preValidation: async (request, reply) => {
      const rejected = rejectedSettingsFields(request.body);
      if (rejected.length > 0) return sendError(reply, 400, 'RUN_AGENT_SETTINGS_UNTRUSTED_FIELD', `Untrusted fields rejected: ${rejected.join(',')}`);
    }
  }, async (request, reply) => {
    const principal = principalFor(request);
    if (!principal) return sendError(reply, 401, 'RUN_AGENT_SETTINGS_AUTHENTICATION_REQUIRED', 'Run agent settings API requires authentication');
    const body = request.body as Partial<UpdateRunAgentSettingsRequest> | undefined;
    if (body === null || typeof body !== 'object') {
      return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_PROVIDER', 'Request body must be an object');
    }

    const hasConnectionField = 'providerConnectionId' in body && body.providerConnectionId !== undefined;
    const hasHarnixField = 'harnixSettings' in body && body.harnixSettings !== undefined;
    if (!hasConnectionField && !hasHarnixField) {
      return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_PROVIDER', 'providerConnectionId or harnixSettings is required');
    }

    if (hasConnectionField) {
      if (typeof body.providerConnectionId !== 'string' || body.providerConnectionId.length === 0) {
        return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_PROVIDER', 'providerConnectionId must be a non-empty string');
      }
      if (!(await validateConnection(body.providerConnectionId))) {
        return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_PROVIDER', 'providerConnectionId must reference an existing enabled provider connection with a stored credential');
      }
    }

    if (settingsStore === undefined) return sendError(reply, 503, 'RUN_AGENT_SETTINGS_UNAVAILABLE', 'Run agent settings store is unavailable', true);

    const existing = await settingsStore.getRunAgentSettings(options.tenantId).catch(() => undefined);
    let nextHarnix: HarnixSettings;
    if (hasHarnixField) {
      try {
        nextHarnix = normalizeHarnixSettings(body.harnixSettings);
      } catch (err) {
        const message = err instanceof HarnixError || err instanceof Error ? err.message : 'Invalid harnixSettings';
        return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_HARNIX', message);
      }
    } else {
      nextHarnix = resolveStoredHarnixSettings(existing?.harnixSettings, existing?.providerConnectionId);
      if (hasConnectionField && (nextHarnix.defaultKind === 'native' || nextHarnix.defaultKind === 'pi')) {
        nextHarnix = normalizeHarnixSettings({
          ...nextHarnix,
          [nextHarnix.defaultKind]: {
            ...nextHarnix[nextHarnix.defaultKind],
            providerInstanceId: body.providerConnectionId,
          },
        });
      }
    }

    // 同步规则：切到 native/pi 且该实现绑定了 providerInstanceId 时校验并同步到 providerConnectionId；
    // 切到 acp 时保留已有 providerConnectionId，不清空（确保后台 Package Run 继续可用）。
    let nextConnectionId = hasConnectionField ? body.providerConnectionId : existing?.providerConnectionId;
    if (nextHarnix.defaultKind === 'native' || nextHarnix.defaultKind === 'pi') {
      const boundId = nextHarnix[nextHarnix.defaultKind].providerInstanceId;
      if (boundId !== undefined && boundId.length > 0) {
        if (!(await validateConnection(boundId))) {
          return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_PROVIDER', `Bound providerInstanceId '${boundId}' must reference an existing enabled provider connection with a stored credential`);
        }
        nextConnectionId = boundId;
      }
    }

    try {
      await settingsStore.upsertRunAgentSettings({
        tenantId: options.tenantId,
        ...(nextConnectionId !== undefined ? { providerConnectionId: nextConnectionId } : {}),
        harnixSettings: nextHarnix,
        updatedAt: now().toISOString(),
        updatedBy: `principal://${principal.principalId}`,
      });
      if (hasHarnixField && options.acpPool !== undefined) {
        await options.acpPool.close();
      }
      return await settingsView();
    } catch {
      return sendError(reply, 503, 'RUN_AGENT_SETTINGS_UNAVAILABLE', 'Run agent settings update failed', true);
    }
  });

  app.get('/v1/harness/descriptors', async (request, reply): Promise<{ readonly descriptors: readonly HarnessDescriptor[] } | FastifyReply> => {
    const principal = principalFor(request);
    if (!principal) return sendError(reply, 401, 'RUN_AGENT_SETTINGS_AUTHENTICATION_REQUIRED', 'Harness API requires authentication');
    return { descriptors: listHarnessDescriptors() };
  });

  app.post<{ Body: HarnessCheckRequest }>('/v1/harness/check', async (request, reply): Promise<HarnessHealthCheckResult | FastifyReply> => {
    const principal = principalFor(request);
    if (!principal) return sendError(reply, 401, 'RUN_AGENT_SETTINGS_AUTHENTICATION_REQUIRED', 'Harness API requires authentication');
    const body = request.body as Partial<HarnessCheckRequest> | undefined;
    if (body === null || typeof body !== 'object' || (body.kind !== 'native' && body.kind !== 'pi' && body.kind !== 'acp')) {
      return sendError(reply, 400, 'HARNESS_CHECK_INVALID_REQUEST', "kind must be 'native', 'pi', or 'acp'");
    }

    const existing = settingsStore === undefined ? undefined : await settingsStore.getRunAgentSettings(options.tenantId).catch(() => undefined);
    let effectiveSettings: HarnixSettings;
    if (body.harnixSettings !== undefined) {
      try {
        effectiveSettings = normalizeHarnixSettings(body.harnixSettings);
      } catch (err) {
        return sendError(reply, 400, 'RUN_AGENT_SETTINGS_INVALID_HARNIX', err instanceof Error ? err.message : 'Invalid harnixSettings');
      }
    } else {
      effectiveSettings = resolveStoredHarnixSettings(existing?.harnixSettings, existing?.providerConnectionId);
    }

    if (body.kind === 'acp') {
      return probeHarness({
        kind: 'acp',
        settings: effectiveSettings,
        ...(body.acpAgentId !== undefined ? { acpAgentId: body.acpAgentId } : {}),
        ...(options.workspaceCwd !== undefined ? { cwd: options.workspaceCwd } : {}),
      });
    }

    const kindCfg = effectiveSettings[body.kind];
    const targetConnectionId = body.providerConnectionId ?? kindCfg.providerInstanceId ?? existing?.providerConnectionId;
    const targetModelId = body.modelId ?? kindCfg.model;
    const provider = await resolveProviderCreds(targetConnectionId, targetModelId);

    return probeHarness({
      kind: body.kind,
      settings: effectiveSettings,
      ...(provider === undefined ? {} : { provider }),
      checkProvider: async (creds) => {
        const res = await probeProviderFn({
          adapterKind: creds.kind,
          baseUrl: creds.baseUrl,
          apiKey: creds.apiKey,
          modelId: creds.model,
        });
        if (res.status !== 'connected') {
          throw new Error(res.message);
        }
      },
    });
  });
}

const settingsFields = new Set(['providerConnectionId', 'harnixSettings']);
function rejectedSettingsFields(body: unknown): string[] {
  const rejected: string[] = [];
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return ['body'];
  for (const key of Object.keys(body as Record<string, unknown>)) {
    if (!settingsFields.has(key)) rejected.push(key);
  }
  return rejected;
}
