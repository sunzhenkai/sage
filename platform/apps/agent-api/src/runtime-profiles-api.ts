import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  MAX_SLICE_MAX_TOKENS,
  RUNTIME_PROFILE_ID_PATTERN,
  RuntimeEnvValidationError,
  resolveRuntimeEnv,
  validateNonSensitiveEnvVars,
  type ProviderConnectionStore,
  type ResolvedRuntimeEnvSnapshot,
  type RunAgentSettingsStore,
  type RuntimeNotifyLifecycleEvent,
  type RuntimeProfileRecord,
  type RuntimeProfileStore,
  type TaskRuntimeEnvInput,
  type VaultSecretStore,
} from '@sage/task-domain';
import { resolveStoredHarnixSettings } from './run-agent-settings-api.js';

export interface RuntimeProfilesPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterRuntimeProfilesRoutesOptions {
  readonly tenantId: string;
  readonly store: RuntimeProfileStore;
  readonly settingsStore?: RunAgentSettingsStore;
  readonly providerConnections?: ProviderConnectionStore;
  readonly vaultSecrets?: VaultSecretStore;
  readonly authenticator: RuntimeProfilesPrincipalAuthenticator;
  readonly now?: () => Date;
}

const ALLOWED_CREATE_FIELDS = new Set(['id', 'name', 'description', 'config', 'isDefault']);
const ALLOWED_UPDATE_FIELDS = new Set(['name', 'description', 'config', 'isDefault']);
const ALLOWED_CONFIG_FIELDS = new Set([
  'profileId', 'harness', 'provider', 'skillSlugs', 'mcpServerIds',
  'vaultSecretNames', 'notify', 'capabilities', 'envVars', 'executionPolicy',
]);
const HARNESS_KINDS = new Set(['native', 'pi', 'acp']);
const PERMISSION_MODES = new Set(['readonly', 'allow_all', 'deny_all']);
const NOTIFY_EVENTS = new Set<RuntimeNotifyLifecycleEvent>(['succeeded', 'failed', 'timeout', 'effect_unknown']);

const sendError = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable: false } });

function parseStringArray(raw: unknown, field: string, maxItems = 64): { readonly value?: readonly string[]; readonly error?: string } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw) || raw.length > maxItems) return { error: `${field} must be an array of at most ${maxItems} strings` };
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim().length === 0 || item.length > 128) {
      return { error: `every item in ${field} must be a 1-128 char string` };
    }
    const trimmed = item.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return { value: out };
}

export function parseTaskRuntimeEnvInput(raw: unknown): { readonly value?: TaskRuntimeEnvInput; readonly error?: string } {
  if (raw === undefined) return { value: {} };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'runtimeEnv config must be an object' };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_CONFIG_FIELDS.has(key)) return { error: `unsupported runtimeEnv field '${key}'` };
  }

  let profileId: string | undefined;
  if (obj.profileId !== undefined) {
    if (typeof obj.profileId !== 'string' || !RUNTIME_PROFILE_ID_PATTERN.test(obj.profileId)) {
      return { error: 'profileId must match ^[a-z0-9][a-z0-9-]{0,63}$' };
    }
    profileId = obj.profileId;
  }

  let harness: TaskRuntimeEnvInput['harness'];
  if (obj.harness !== undefined) {
    if (obj.harness === null || typeof obj.harness !== 'object' || Array.isArray(obj.harness)) {
      return { error: 'harness must be an object' };
    }
    const h = obj.harness as Record<string, unknown>;
    for (const k of Object.keys(h)) {
      if (k !== 'kind' && k !== 'acpAgentId') return { error: `unsupported harness field '${k}'` };
    }
    if (h.kind !== undefined && (typeof h.kind !== 'string' || !HARNESS_KINDS.has(h.kind))) {
      return { error: "harness.kind must be 'native', 'pi', or 'acp'" };
    }
    if (h.acpAgentId !== undefined && (typeof h.acpAgentId !== 'string' || h.acpAgentId.trim().length === 0 || h.acpAgentId.length > 64)) {
      return { error: 'harness.acpAgentId must be a 1-64 char string' };
    }
    harness = {
      ...(h.kind === undefined ? {} : { kind: h.kind as 'native' | 'pi' | 'acp' }),
      ...(h.acpAgentId === undefined ? {} : { acpAgentId: (h.acpAgentId as string).trim() }),
    };
  }

  let provider: TaskRuntimeEnvInput['provider'];
  if (obj.provider !== undefined) {
    if (obj.provider === null || typeof obj.provider !== 'object' || Array.isArray(obj.provider)) {
      return { error: 'provider must be an object' };
    }
    const p = obj.provider as Record<string, unknown>;
    for (const k of Object.keys(p)) {
      if (k !== 'connectionId' && k !== 'modelId') return { error: `unsupported provider field '${k}'` };
    }
    if (p.connectionId !== undefined && (typeof p.connectionId !== 'string' || p.connectionId.trim().length === 0 || p.connectionId.length > 128)) {
      return { error: 'provider.connectionId must be a 1-128 char string' };
    }
    if (p.modelId !== undefined && (typeof p.modelId !== 'string' || p.modelId.trim().length === 0 || p.modelId.length > 256)) {
      return { error: 'provider.modelId must be a 1-256 char string' };
    }
    provider = {
      ...(p.connectionId === undefined ? {} : { connectionId: (p.connectionId as string).trim() }),
      ...(p.modelId === undefined ? {} : { modelId: (p.modelId as string).trim() }),
    };
  }

  const skills = parseStringArray(obj.skillSlugs, 'skillSlugs');
  if (skills.error) return { error: skills.error };
  const mcps = parseStringArray(obj.mcpServerIds, 'mcpServerIds');
  if (mcps.error) return { error: mcps.error };
  const vault = parseStringArray(obj.vaultSecretNames, 'vaultSecretNames');
  if (vault.error) return { error: vault.error };
  const caps = parseStringArray(obj.capabilities, 'capabilities');
  if (caps.error) return { error: caps.error };

  let notify: TaskRuntimeEnvInput['notify'];
  if (obj.notify !== undefined) {
    if (obj.notify === null || typeof obj.notify !== 'object' || Array.isArray(obj.notify)) {
      return { error: 'notify must be an object' };
    }
    const n = obj.notify as Record<string, unknown>;
    for (const k of Object.keys(n)) {
      if (k !== 'channelIds' && k !== 'onEvents' && k !== 'enableAgentTool' && k !== 'maxAgentAlerts') {
        return { error: `unsupported notify field '${k}'` };
      }
    }
    const ch = parseStringArray(n.channelIds, 'notify.channelIds');
    if (ch.error) return { error: ch.error };
    let onEvents: readonly RuntimeNotifyLifecycleEvent[] | undefined;
    if (n.onEvents !== undefined) {
      if (!Array.isArray(n.onEvents)) return { error: 'notify.onEvents must be an array' };
      const list: RuntimeNotifyLifecycleEvent[] = [];
      for (const item of n.onEvents) {
        if (typeof item !== 'string' || !NOTIFY_EVENTS.has(item as RuntimeNotifyLifecycleEvent)) {
          return { error: `invalid notify event '${String(item)}'` };
        }
        if (!list.includes(item as RuntimeNotifyLifecycleEvent)) list.push(item as RuntimeNotifyLifecycleEvent);
      }
      onEvents = list;
    }
    if (n.enableAgentTool !== undefined && typeof n.enableAgentTool !== 'boolean') {
      return { error: 'notify.enableAgentTool must be a boolean' };
    }
    if (n.maxAgentAlerts !== undefined && (typeof n.maxAgentAlerts !== 'number' || !Number.isInteger(n.maxAgentAlerts) || n.maxAgentAlerts < 1 || n.maxAgentAlerts > 20)) {
      return { error: 'notify.maxAgentAlerts must be an integer between 1 and 20' };
    }
    notify = {
      ...(ch.value === undefined ? {} : { channelIds: ch.value }),
      ...(onEvents === undefined ? {} : { onEvents }),
      ...(n.enableAgentTool === undefined ? {} : { enableAgentTool: n.enableAgentTool }),
      ...(n.maxAgentAlerts === undefined ? {} : { maxAgentAlerts: n.maxAgentAlerts }),
    };
  }

  let envVars: Record<string, string> | undefined;
  if (obj.envVars !== undefined) {
    if (obj.envVars === null || typeof obj.envVars !== 'object' || Array.isArray(obj.envVars)) {
      return { error: 'envVars must be a string map' };
    }
    const entries = Object.entries(obj.envVars as Record<string, unknown>);
    if (entries.length > 64) return { error: 'envVars supports at most 64 keys' };
    envVars = {};
    for (const [k, v] of entries) {
      if (typeof v !== 'string' || v.length > 4_096) {
        return { error: `envVars.${k} must be a string <= 4096 chars` };
      }
      envVars[k] = v;
    }
    try {
      validateNonSensitiveEnvVars(envVars);
    } catch (err) {
      return { error: err instanceof RuntimeEnvValidationError ? err.message : 'invalid envVars' };
    }
  }

  let executionPolicy: TaskRuntimeEnvInput['executionPolicy'];
  if (obj.executionPolicy !== undefined) {
    if (obj.executionPolicy === null || typeof obj.executionPolicy !== 'object' || Array.isArray(obj.executionPolicy)) {
      return { error: 'executionPolicy must be an object' };
    }
    const ep = obj.executionPolicy as Record<string, unknown>;
    for (const k of Object.keys(ep)) {
      if (k !== 'permissionMode' && k !== 'maxTurns' && k !== 'maxToolCalls' && k !== 'maxTokens' && k !== 'timeoutMs') {
        return { error: `unsupported executionPolicy field '${k}'` };
      }
    }
    if (ep.permissionMode !== undefined && (typeof ep.permissionMode !== 'string' || !PERMISSION_MODES.has(ep.permissionMode))) {
      return { error: "executionPolicy.permissionMode must be 'readonly', 'allow_all', or 'deny_all'" };
    }
    if (ep.maxTurns !== undefined && (typeof ep.maxTurns !== 'number' || !Number.isInteger(ep.maxTurns) || ep.maxTurns < 1 || ep.maxTurns > 24)) {
      return { error: 'executionPolicy.maxTurns must be an integer between 1 and 24' };
    }
    if (ep.maxToolCalls !== undefined && (typeof ep.maxToolCalls !== 'number' || !Number.isInteger(ep.maxToolCalls) || ep.maxToolCalls < 0 || ep.maxToolCalls > 64)) {
      return { error: 'executionPolicy.maxToolCalls must be an integer between 0 and 64' };
    }
    if (ep.maxTokens !== undefined && (typeof ep.maxTokens !== 'number' || !Number.isInteger(ep.maxTokens) || ep.maxTokens < 1 || ep.maxTokens > MAX_SLICE_MAX_TOKENS)) {
      return { error: `executionPolicy.maxTokens must be an integer between 1 and ${MAX_SLICE_MAX_TOKENS}` };
    }
    if (ep.timeoutMs !== undefined && (typeof ep.timeoutMs !== 'number' || !Number.isInteger(ep.timeoutMs) || ep.timeoutMs < 100 || ep.timeoutMs > 600_000)) {
      return { error: 'executionPolicy.timeoutMs must be an integer between 100 and 600000' };
    }
    executionPolicy = {
      ...(ep.permissionMode === undefined ? {} : { permissionMode: ep.permissionMode as 'readonly' | 'allow_all' | 'deny_all' }),
      ...(ep.maxTurns === undefined ? {} : { maxTurns: ep.maxTurns }),
      ...(ep.maxToolCalls === undefined ? {} : { maxToolCalls: ep.maxToolCalls }),
      ...(ep.maxTokens === undefined ? {} : { maxTokens: ep.maxTokens }),
      ...(ep.timeoutMs === undefined ? {} : { timeoutMs: ep.timeoutMs }),
    };
  }

  return {
    value: {
      ...(profileId === undefined ? {} : { profileId }),
      ...(harness === undefined ? {} : { harness }),
      ...(provider === undefined ? {} : { provider }),
      ...(skills.value === undefined ? {} : { skillSlugs: skills.value }),
      ...(mcps.value === undefined ? {} : { mcpServerIds: mcps.value }),
      ...(vault.value === undefined ? {} : { vaultSecretNames: vault.value }),
      ...(notify === undefined ? {} : { notify }),
      ...(caps.value === undefined ? {} : { capabilities: caps.value }),
      ...(envVars === undefined ? {} : { envVars }),
      ...(executionPolicy === undefined ? {} : { executionPolicy }),
    },
  };
}

function parseProfileBody(body: unknown, requireId: boolean): {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly config?: TaskRuntimeEnvInput;
  readonly isDefault?: boolean;
  readonly error?: string;
} {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be an object' };
  }
  const raw = body as Record<string, unknown>;
  const allowed = requireId ? ALLOWED_CREATE_FIELDS : ALLOWED_UPDATE_FIELDS;
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) return { error: `unsupported field '${key}'` };
  }
  let id: string | undefined;
  if (requireId) {
    if (typeof raw.id !== 'string' || !RUNTIME_PROFILE_ID_PATTERN.test(raw.id)) {
      return { error: 'id must match ^[a-z0-9][a-z0-9-]{0,63}$' };
    }
    id = raw.id;
  }
  if (typeof raw.name !== 'string' || raw.name.trim().length === 0 || raw.name.length > 128) {
    return { error: 'name must be 1-128 characters' };
  }
  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== 'string' || raw.description.length > 512) {
      return { error: 'description must be <= 512 characters' };
    }
    const trimmed = raw.description.trim();
    if (trimmed.length > 0) description = trimmed;
  }
  if (raw.isDefault !== undefined && typeof raw.isDefault !== 'boolean') {
    return { error: 'isDefault must be a boolean' };
  }
  const parsedConfig = parseTaskRuntimeEnvInput(raw.config);
  if (parsedConfig.error || !parsedConfig.value) {
    return { error: parsedConfig.error ?? 'invalid config' };
  }
  return {
    ...(id === undefined ? {} : { id }),
    name: raw.name.trim(),
    ...(description === undefined ? {} : { description }),
    config: parsedConfig.value,
    ...(raw.isDefault === undefined ? {} : { isDefault: raw.isDefault }),
  };
}

export function registerRuntimeProfilesRoutes(app: FastifyInstance, options: RegisterRuntimeProfilesRoutesOptions): void {
  const now = options.now ?? (() => new Date());

  const principalOf = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.authenticator.authenticateRequest?.(request);
    if (!principal || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'RUNTIME_PROFILES_AUTH_REQUIRED', 'Authentication required');
      return undefined;
    }
    return principal;
  };

  app.get('/v1/runtime-profiles', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const items: readonly RuntimeProfileRecord[] = await options.store.listRuntimeProfiles(options.tenantId);
    return reply.code(200).send({ items });
  });

  app.post('/v1/runtime-profiles', async (request, reply) => {
    const principal = principalOf(request, reply);
    if (!principal) return;
    const parsed = parseProfileBody(request.body, true);
    if (parsed.error || !parsed.id || !parsed.name || !parsed.config) {
      return sendError(reply, 400, 'RUNTIME_PROFILE_INVALID', parsed.error ?? 'invalid profile payload');
    }
    const existing = await options.store.getRuntimeProfile(options.tenantId, parsed.id);
    if (existing !== undefined) {
      return sendError(reply, 409, 'RUNTIME_PROFILE_CONFLICT', `Runtime profile '${parsed.id}' already exists`);
    }
    const created = await options.store.createRuntimeProfile(
      options.tenantId,
      parsed.id,
      {
        name: parsed.name,
        ...(parsed.description === undefined ? {} : { description: parsed.description }),
        config: parsed.config,
        ...(parsed.isDefault === undefined ? {} : { isDefault: parsed.isDefault }),
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(201).send(created);
  });

  app.put<{ Params: { id: string } }>('/v1/runtime-profiles/:id', async (request, reply) => {
    const principal = principalOf(request, reply);
    if (!principal) return;
    const { id } = request.params;
    if (!RUNTIME_PROFILE_ID_PATTERN.test(id)) {
      return sendError(reply, 400, 'RUNTIME_PROFILE_INVALID', 'id must match ^[a-z0-9][a-z0-9-]{0,63}$');
    }
    const parsed = parseProfileBody(request.body, false);
    if (parsed.error || !parsed.name || !parsed.config) {
      return sendError(reply, 400, 'RUNTIME_PROFILE_INVALID', parsed.error ?? 'invalid profile payload');
    }
    const updated = await options.store.updateRuntimeProfile(
      options.tenantId,
      id,
      {
        name: parsed.name,
        ...(parsed.description === undefined ? {} : { description: parsed.description }),
        config: parsed.config,
        ...(parsed.isDefault === undefined ? {} : { isDefault: parsed.isDefault }),
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    if (updated === undefined) {
      return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', `Runtime profile '${id}' was not found`);
    }
    return reply.code(200).send(updated);
  });

  app.delete<{ Params: { id: string } }>('/v1/runtime-profiles/:id', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { id } = request.params;
    if (!RUNTIME_PROFILE_ID_PATTERN.test(id)) {
      return sendError(reply, 400, 'RUNTIME_PROFILE_INVALID', 'id must match ^[a-z0-9][a-z0-9-]{0,63}$');
    }
    const deleted = await options.store.deleteRuntimeProfile(options.tenantId, id);
    if (!deleted) {
      return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', `Runtime profile '${id}' was not found`);
    }
    return reply.code(200).send({ deleted: true, id });
  });

  app.post<{ Params: { id: string } }>('/v1/runtime-profiles/:id/resolve-preview', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { id } = request.params;
    if (!RUNTIME_PROFILE_ID_PATTERN.test(id)) {
      return sendError(reply, 400, 'RUNTIME_PROFILE_INVALID', 'id must match ^[a-z0-9][a-z0-9-]{0,63}$');
    }
    const profile = await options.store.getRuntimeProfile(options.tenantId, id);
    if (profile === undefined) {
      return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', `Runtime profile '${id}' was not found`);
    }

    const rawBody = request.body === undefined || request.body === null ? {} : (request.body as Record<string, unknown>);
    const overrideInput = parseTaskRuntimeEnvInput(rawBody.override);
    if (overrideInput.error) {
      return sendError(reply, 400, 'RUNTIME_PROFILE_INVALID', overrideInput.error);
    }

    const settings = options.settingsStore ? await options.settingsStore.getRunAgentSettings(options.tenantId) : undefined;
    const harnix = resolveStoredHarnixSettings(settings?.harnixSettings, settings?.providerConnectionId);
    const kindCfg = harnix.defaultKind === 'pi' ? harnix.pi : harnix.defaultKind === 'native' ? harnix.native : undefined;

    const snapshot: ResolvedRuntimeEnvSnapshot = resolveRuntimeEnv({
      globalDefaults: {
        harnessKind: harnix.defaultKind,
        ...(harnix.defaultKind === 'acp' ? { acpAgentId: harnix.acp.defaultAgentId } : {}),
        ...(settings?.providerConnectionId ? { providerConnectionId: settings.providerConnectionId } : {}),
        ...(kindCfg?.model ? { modelId: kindCfg.model } : {}),
      },
      profile,
      ...(overrideInput.value ? { runOverride: overrideInput.value } : {}),
    });

    let providerAvailable = snapshot.harness.kind === 'acp';
    if (!providerAvailable && snapshot.provider.connectionId && options.providerConnections) {
      const conn = await options.providerConnections.getProviderConnection(options.tenantId, snapshot.provider.connectionId);
      providerAvailable = conn !== undefined && conn.enabled && conn.credentialPresent;
    }

    const missingVaultSecrets: string[] = [];
    if (options.vaultSecrets && snapshot.vaultSecretNames.length > 0) {
      const existingVault = new Set((await options.vaultSecrets.listVaultSecrets(options.tenantId)).filter((s) => s.secretPresent).map((s) => s.name));
      for (const name of snapshot.vaultSecretNames) {
        if (!existingVault.has(name)) missingVaultSecrets.push(name);
      }
    }

    return reply.code(200).send({
      snapshot,
      availability: {
        providerAvailable,
        missingVaultSecrets,
      },
    });
  });
}
