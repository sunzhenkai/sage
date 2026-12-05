import {
  resolveConnectionModel,
  resolveRuntimeEnv,
  type AppRuntimeBindingStore,
  type McpServerStore,
  type NotificationStore,
  type ProviderConnectionStore,
  type ResolvedRuntimeEnvSnapshot,
  type RunAgentSettingsStore,
  type RuntimeProfileRecord,
  type RuntimeProfileStore,
  type RuntimeSkillStore,
  type ScheduleRuntimeBindingStore,
  type TaskRuntimeEnvInput,
} from '@sage/task-domain';
import { resolveStoredHarnixSettings } from './run-agent-settings-api.js';

export class RuntimeEnvResolveError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'RuntimeEnvResolveError';
  }
}

export interface RuntimeEnvResolverStores {
  readonly settingsStore?: Pick<RunAgentSettingsStore, 'getRunAgentSettings'>;
  readonly providerConnections?: Pick<ProviderConnectionStore, 'getProviderConnection' | 'listProviderConnections'>;
  readonly runtimeProfiles?: Pick<RuntimeProfileStore, 'getRuntimeProfile' | 'getDefaultRuntimeProfile'>;
  readonly appBindings?: Pick<AppRuntimeBindingStore, 'getAppRuntimeBinding'>;
  readonly scheduleBindings?: Pick<ScheduleRuntimeBindingStore, 'getScheduleRuntimeBinding'>;
  readonly runtimeSkills?: Pick<RuntimeSkillStore, 'getRuntimeSkill'>;
  readonly mcpServers?: Pick<McpServerStore, 'getMcpServer'>;
  readonly notificationChannels?: Pick<NotificationStore, 'getNotificationChannel'>;
}

export interface ResolveAndFreezeInput {
  readonly tenantId: string;
  readonly appId?: string;
  readonly scheduleId?: string;
  readonly runOverride?: TaskRuntimeEnvInput;
  readonly stores: RuntimeEnvResolverStores;
  /** 若为 true（如 Package Run 有 manifest.modelRoute 兜底时），允许快照不显式绑定 provider.connectionId。 */
  readonly allowUnboundProvider?: boolean;
}

export async function resolveAndFreezeTaskRuntimeEnv(
  input: ResolveAndFreezeInput
): Promise<ResolvedRuntimeEnvSnapshot> {
  const { tenantId, stores } = input;
  const settings = stores.settingsStore ? await stores.settingsStore.getRunAgentSettings(tenantId) : undefined;
  const harnix = resolveStoredHarnixSettings(settings?.harnixSettings, settings?.providerConnectionId);
  const kindCfg = harnix.defaultKind === 'pi' ? harnix.pi : harnix.defaultKind === 'native' ? harnix.native : undefined;

  const appBinding =
    input.appId && stores.appBindings
      ? await stores.appBindings.getAppRuntimeBinding(tenantId, input.appId)
      : undefined;
  const scheduleBinding =
    input.scheduleId && stores.scheduleBindings
      ? await stores.scheduleBindings.getScheduleRuntimeBinding(tenantId, input.scheduleId)
      : undefined;

  // 若同时有 appId 与 scheduleId，schedule 绑定覆盖 app 绑定；先合并两者的 override（app -> schedule）。
  const bindingProfileId = scheduleBinding?.profileId ?? appBinding?.profileId;
  const explicitProfileId = input.runOverride?.profileId ?? bindingProfileId;

  let profile: RuntimeProfileRecord | undefined;
  if (stores.runtimeProfiles) {
    if (explicitProfileId !== undefined) {
      profile = await stores.runtimeProfiles.getRuntimeProfile(tenantId, explicitProfileId);
      if (profile === undefined) {
        throw new RuntimeEnvResolveError(
          404,
          'RUNTIME_PROFILE_NOT_FOUND',
          `Runtime profile '${explicitProfileId}' was not found`
        );
      }
    } else {
      profile = await stores.runtimeProfiles.getDefaultRuntimeProfile(tenantId);
    }
  } else if (explicitProfileId !== undefined) {
    throw new RuntimeEnvResolveError(503, 'RUNTIME_PROFILE_STORE_UNAVAILABLE', 'Runtime profile store is unavailable');
  }

  let snapshot = resolveRuntimeEnv({
    globalDefaults: {
      harnessKind: harnix.defaultKind,
      ...(harnix.defaultKind === 'acp' ? { acpAgentId: harnix.acp.defaultAgentId } : {}),
      ...(settings?.providerConnectionId ? { providerConnectionId: settings.providerConnectionId } : {}),
      ...(kindCfg?.model ? { modelId: kindCfg.model } : {}),
    },
    ...(profile ? { profile } : {}),
    ...(appBinding ? { bindingOverride: appBinding.override } : {}),
  });

  if (scheduleBinding) {
    snapshot = resolveRuntimeEnv({
      globalDefaults: {
        harnessKind: snapshot.harness.kind,
        ...(snapshot.harness.acpAgentId ? { acpAgentId: snapshot.harness.acpAgentId } : {}),
        ...(snapshot.provider.connectionId ? { providerConnectionId: snapshot.provider.connectionId } : {}),
        ...(snapshot.provider.modelId ? { modelId: snapshot.provider.modelId } : {}),
      },
      ...(profile ? { profile } : {}),
      bindingOverride: scheduleBinding.override,
      ...(input.runOverride ? { runOverride: input.runOverride } : {}),
    });
  } else if (input.runOverride) {
    snapshot = resolveRuntimeEnv({
      globalDefaults: {
        harnessKind: harnix.defaultKind,
        ...(harnix.defaultKind === 'acp' ? { acpAgentId: harnix.acp.defaultAgentId } : {}),
        ...(settings?.providerConnectionId ? { providerConnectionId: settings.providerConnectionId } : {}),
        ...(kindCfg?.model ? { modelId: kindCfg.model } : {}),
      },
      ...(profile ? { profile } : {}),
      ...(appBinding ? { bindingOverride: appBinding.override } : {}),
      runOverride: input.runOverride,
    });
  }

  // 准入依赖检查
  if (snapshot.harness.kind === 'acp') {
    const agentId = (snapshot.harness.acpAgentId ?? harnix.acp.defaultAgentId).trim();
    const agentEntry = agentId ? harnix.acp.agents[agentId] : undefined;
    if (!agentEntry || !agentEntry.enabled) {
      throw new RuntimeEnvResolveError(
        409,
        'ACP_AGENT_UNAVAILABLE',
        `ACP agent '${agentId || '(unset)'}' is missing or disabled in harness settings`
      );
    }
  } else if (stores.providerConnections) {
    const connId = snapshot.provider.connectionId;
    if (connId !== undefined) {
      const conn = await stores.providerConnections.getProviderConnection(tenantId, connId);
      if (conn === undefined || !conn.enabled || !conn.credentialPresent) {
        throw new RuntimeEnvResolveError(
          409,
          'PROVIDER_DEPENDENCY_MISSING',
          `Provider connection '${connId}' is missing, disabled, or has no stored credential`
        );
      }
      if (snapshot.provider.modelId !== undefined && resolveConnectionModel(conn, snapshot.provider.modelId) === undefined) {
        throw new RuntimeEnvResolveError(
          400,
          'PROVIDER_MODEL_INVALID',
          `Model '${snapshot.provider.modelId}' is not allowed on provider connection '${connId}'`
        );
      }
    } else if (!input.allowUnboundProvider) {
      throw new RuntimeEnvResolveError(
        409,
        'PROVIDER_DEPENDENCY_MISSING',
        'Task requires an enabled provider connection with a stored credential'
      );
    }
  }

  // 校验并冻结 skillSlugs digest
  let skillDigests: Record<string, string> | undefined;
  if (snapshot.skillSlugs.length > 0 && stores.runtimeSkills) {
    skillDigests = {};
    for (const slug of snapshot.skillSlugs) {
      const skill = await stores.runtimeSkills.getRuntimeSkill(tenantId, slug);
      if (skill === undefined) {
        throw new RuntimeEnvResolveError(
          404,
          'RUNTIME_SKILL_NOT_FOUND',
          `Runtime skill '${slug}' was not found`
        );
      }
      if (!skill.enabled) {
        throw new RuntimeEnvResolveError(
          409,
          'RUNTIME_SKILL_DISABLED',
          `Runtime skill '${slug}' is disabled`
        );
      }
      skillDigests[slug] = skill.digest;
    }
  }

  // 校验 mcpServerIds 存在且启用
  if (snapshot.mcpServerIds.length > 0 && stores.mcpServers) {
    for (const serverId of snapshot.mcpServerIds) {
      const server = await stores.mcpServers.getMcpServer(tenantId, serverId);
      if (server === undefined) {
        throw new RuntimeEnvResolveError(
          404,
          'MCP_SERVER_NOT_FOUND',
          `MCP server '${serverId}' was not found`
        );
      }
      if (!server.enabled) {
        throw new RuntimeEnvResolveError(
          409,
          'MCP_SERVER_DISABLED',
          `MCP server '${serverId}' is disabled`
        );
      }
    }
  }

  // 校验 notify.channelIds 存在且启用
  if (snapshot.notify.channelIds.length > 0 && stores.notificationChannels) {
    for (const channelId of snapshot.notify.channelIds) {
      const channel = await stores.notificationChannels.getNotificationChannel(tenantId, channelId);
      if (channel === undefined) {
        throw new RuntimeEnvResolveError(
          404,
          'NOTIFY_CHANNEL_NOT_FOUND',
          `Notification channel '${channelId}' was not found`
        );
      }
      if (!channel.enabled) {
        throw new RuntimeEnvResolveError(
          409,
          'NOTIFY_CHANNEL_DISABLED',
          `Notification channel '${channelId}' is disabled`
        );
      }
    }
  }

  return skillDigests ? { ...snapshot, skillDigests } : snapshot;
}
