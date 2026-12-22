import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { activityInfo, cancellationSignal, CancelledFailure, ApplicationFailure, heartbeat } from '@temporalio/activity';
import type { CrossChainTelemetryRecorder } from '@sage/observability';
import {
  assertCanonicalPayloadBounds,
  sha256Digest,
  type AgentRunSpec,
  type AgentExecutionEnvelope,
  type BoundedRunReceipt
} from '@sage/agent-contracts';
import {
  assertCoordinatorEnvelope,
  assertNoSensitiveData,
  assertCoordinatorReceiptSummary,
  type CoordinatorReceiptSummary,
  type CoordinatorOwnerRef,
  type CoordinatorTargetRef,
  type CoordinatorAdapterRef,
  type CoordinatorRuntimeRef
} from '@sage/platform-ports';
import type { EngineAdapter, KernelEngineResult, KernelInvocationResult, KernelBounds } from '@sage/agent-lib';
import type { BoundedKernelClient, LocalAgentClient } from '@sage/agent-client';
import {
  createWebCapabilityTools,
  normalizeHarnixSettings,
  WEB_TOOLS_CAPABILITY_REF,
  type HarnixSettings,
  type HarnessKind,
  type HarnessPermissionMode,
  type LiveProviderProgressObserver,
  type LiveProviderRoute,
} from '@sage/local-runtime';
import {
  type AgentSliceResult, type ExecuteAgentSliceInput, type TaskArtifactRef,
  type TaskCommitStore, type TaskInputRef, type TaskProjection, type TaskProjectionStore, type ProviderConnectionStore, type RunAgentSettingsStore, type TaskRunOutputStore,
  type TaskPackageInputRecord, type StandaloneTaskInputStore, type VaultSecretStore, type ResolvedRuntimeEnvSnapshot,
  type RuntimeSkillStore, type RuntimeSkillRecord, validateSkillAssetPath,
  type McpServerStore, resolveVaultTemplates, RuntimeEnvValidationError,
  type NotificationStore, type RuntimeNotifyLifecycleEvent
} from '@sage/task-domain';
import {
  LOCAL_EGRESS_ALLOWLIST_ENV,
  SecretScrubber,
  connectOutboundMcpServer,
  createNotifySendTool,
  createSkillReadTool,
  formatAcpMcpServerEntry,
  formatAcpSkillCatalogPrompt,
  formatLifecycleNotification,
  formatSkillCatalogPrompt,
  resolveSageInstanceIdentity,
  sendNotification,
  type NotificationAdapterChannel,
  type NotificationContext,
  type NotificationMessage,
  type OutboundDeploymentMode,
  type OutboundMcpServerConfig,
  type RuntimeToolBinding,
} from '@sage/tool-runtime';
import type { SecretBackend } from '@sage/secret-vault';
import { resolvePackageRunConnection } from '@sage/task-domain';
import {
  assertDeclaredFiles, injectOutputDirectory, listOutputFiles, packOutputDirectory, writeCompatOutput, OutputArchiveError
} from '@sage/agent-package-release';
import {
  enforceOutputContract, extractDerivedMarkdownOutput, formatOutputContractInstruction, OutputContractViolation, OUTPUT_CONTRACT_VIOLATION_CODE
} from './output-contract.js';
import { runTaskAgentPath, type TaskCanonicalCompatibilityOptions } from './task-compatibility.js';
import { LiveSliceRunLogSession, boundedText, type LiveSliceRunLogFinishDetail, type LiveSliceRunLogOutcome } from './slice-run-log.js';
import { buildRunResult, RUN_RESULT_FILE_NAME } from './run-result.js';
import type { AgentEventStorePort } from '@sage/platform-ports';

const ACTIVITY_RETRY_MAX_ATTEMPTS = 5;
const MAX_PACKAGE_OUTPUT_TOKENS_PER_TURN = 16_384;
/** 认领租约：必须短于 Temporal 的重试窗口（约 3s），否则重试永远撞上未过期租约。 */
const DEFAULT_SLICE_LEASE_MS = 2_000;
const LEASE_RENEW_INTERVAL_MS = 500;
const HEARTBEAT_INTERVAL_MS = 50;
const DEFAULT_LEASE_HARD_GRACE_MS = 5_000;
const DEFAULT_CANCEL_SETTLE_GRACE_MS = 2_000;

export interface TaskSliceInputResolver {
  resolve(inputRef: TaskInputRef, tenantId: string): Promise<string>;
}
export interface WorkerHarnixClientOptions {
  readonly kind?: HarnessKind;
  readonly settings?: HarnixSettings;
  readonly acpAgentId?: string;
  readonly cwd?: string;
  readonly acpEnv?: Readonly<Record<string, string>>;
  readonly mcpServers?: readonly unknown[];
  readonly permissionModeOverride?: HarnessPermissionMode;
  readonly extraTools?: readonly RuntimeToolBinding[];
  readonly systemPromptSuffix?: string;
  readonly allowPreparedSkills?: boolean;
}

export interface AgentTaskActivityOptions {
  /** live provider 客户端工厂：所有 slice（package 与 chat）在执行边界按解析路由构造；第三参为包运行声明的输出 token 预算，第四参为声明的 capabilityRefs，第五参为实时进度回调，第六参为终态输出校验器。 */
  readonly liveClientFactory: (
    route: LiveProviderRoute | undefined,
    mode: 'package' | 'chat',
    maxOutputTokens?: number,
    capabilityRefs?: readonly string[],
    onProgress?: LiveProviderProgressObserver,
    validateFinalOutput?: (text: string) => string | undefined,
    harnixOptions?: WorkerHarnixClientOptions
  ) => LocalAgentClient;
  /** 判定声明的 capabilityRefs 是否需要在 AgentRunSpec 中开启 tools 能力。 */
  readonly hasRuntimeTools?: (capabilityRefs: readonly string[]) => boolean;
  /** 运行 agent 设置读取：缺省视 unset（无默认 provider，fail-closed）。 */
  readonly settingsStore?: Pick<RunAgentSettingsStore, 'getRunAgentSettings'>;
  /** 注册表访问：slice 执行边界解析条目与密封凭据。 */
  readonly providerConnections?: ProviderConnectionStore;
  /** 凭据解密后端；必需，缺失即 fail-closed。 */
  readonly secretBackend?: SecretBackend;
  readonly store: TaskCommitStore;
  /** 终态投影写入；与 store 分离以便只读提交存储的测试替身不实现投影。 */
  readonly projectionStore?: Pick<TaskProjectionStore, 'writeProjection'>;
  readonly outputStore?: TaskRunOutputStore;
  readonly inputResolver: TaskSliceInputResolver;
  /** 包输入读取：物化点取任务输出契约（声明 schema 的 Task 才进入强制管线）。 */
  readonly packageInputReader?: { getPackageInput(tenantId: string, taskId: string): Promise<TaskPackageInputRecord | undefined> };
  readonly standaloneInputReader?: Pick<StandaloneTaskInputStore, 'getStandaloneTaskInput'>;
  readonly vaultSecrets?: Pick<VaultSecretStore, 'getVaultSecretValue'>;
  readonly runtimeSkills?: Pick<RuntimeSkillStore, 'getRuntimeSkill'>;
  readonly mcpServers?: Pick<McpServerStore, 'getMcpServer'>;
  readonly notifications?: Pick<NotificationStore, 'getNotificationChannel' | 'appendNotificationDelivery'>;
  readonly connectMcpServer?: typeof connectOutboundMcpServer;
  readonly sendNotificationImpl?: typeof sendNotification;
  readonly deploymentMode?: OutboundDeploymentMode;
  readonly localAllowlist?: string;
  readonly instanceName?: string;
  readonly publicUrl?: string;
  readonly leaseMs?: number;
  /** 租约与执行 watchdog 相对 timeoutMs 的宽限毫秒数，防止卡死后无限续租。 */
  readonly leaseHardGraceMs?: number;
  /** 触发 cancel 后等待执行流收敛的宽限毫秒数。 */
  readonly cancelSettleGraceMs?: number;
  readonly now?: () => Date;
  readonly afterCommit?: (result: AgentSliceResult) => Promise<void> | void;
  readonly telemetry?:CrossChainTelemetryRecorder;
  readonly canonicalCompatibility?: TaskCanonicalCompatibilityOptions;
  /** Live slice → canonical_agent_events（G-O1）；缺省跳过写日志。 */
  readonly runLogEvents?: Pick<AgentEventStorePort, 'acquireWriterFence' | 'appendEvent'>;
}
export type TaskProjectionSeed = Omit<TaskProjection, 'projectionUpdatedAt' | 'historyObservedAt'>;
export interface AgentTaskActivities {
  executeAgentSlice(input: ExecuteAgentSliceInput): Promise<AgentSliceResult>;
  /** 由工作流在终态写入投影；时间戳由 activity 侧补齐，保持工作流确定性。 */
  recordProjection(input: TaskProjectionSeed): Promise<void>;
}

/**
 * 执行边界解析：注册表条目 + 密封凭据 → live 路由。设置 unset、条目缺失/停用/无凭据/后端不可用
 * 一律 fail-closed（不可重试）；系统不存在任何本地确定性兜底执行路径。解密后的 key 只留在本函数
 * 返回的路由对象中，不进入任何事件、payload 或日志。
 */
export async function resolveConnectionLiveClient(
  providerConnections: ProviderConnectionStore | undefined,
  secretBackend: SecretBackend | undefined,
  liveClientFactory: ((
    route: LiveProviderRoute | undefined,
    mode: 'package' | 'chat',
    maxOutputTokens?: number,
    capabilityRefs?: readonly string[],
    onProgress?: LiveProviderProgressObserver,
    validateFinalOutput?: (text: string) => string | undefined,
    harnixOptions?: WorkerHarnixClientOptions
  ) => LocalAgentClient) | undefined,
  tenantId: string,
  connectionId: string | undefined,
  mode: 'package' | 'chat',
  maxOutputTokens?: number,
  /** 已解析的运行模型（manifest 命中的模型），缺省用连接默认模型。 */
  modelId?: string,
  capabilityRefs?: readonly string[],
  onProgress?: LiveProviderProgressObserver,
  validateFinalOutput?: (text: string) => string | undefined,
  harnixOptions?: WorkerHarnixClientOptions
): Promise<LocalAgentClient> {
  if (harnixOptions?.kind === 'acp') {
    if (liveClientFactory === undefined) {
      throw ApplicationFailure.nonRetryable('ACP_CLIENT_FACTORY_MISSING', 'PROVIDER_DEPENDENCY_MISSING');
    }
    return liveClientFactory(undefined, mode, maxOutputTokens, capabilityRefs, onProgress, validateFinalOutput, harnixOptions);
  }
  const failure = (): string =>
    connectionId === undefined
      ? 'PROVIDER_DEPENDENCY_MISSING: run agent settings have no default provider connection. Add a workspace provider and select it in run agent settings.'
      : `PROVIDER_DEPENDENCY_MISSING: run agent default provider is pinned to provider connection ${connectionId} which is missing, disabled, or has no stored credential. Fix or re-select the connection in run agent settings.`;
  if (connectionId === undefined || providerConnections === undefined || secretBackend === undefined || liveClientFactory === undefined) {
    throw ApplicationFailure.nonRetryable(failure(), 'PROVIDER_DEPENDENCY_MISSING');
  }
  const connection = await providerConnections.getProviderConnection(tenantId, connectionId);
  if (connection === undefined || !connection.enabled) {
    throw ApplicationFailure.nonRetryable(failure(), 'PROVIDER_DEPENDENCY_MISSING');
  }
  const sealed = await providerConnections.getProviderCredential(tenantId, connectionId);
  if (sealed === undefined) {
    throw ApplicationFailure.nonRetryable(failure(), 'PROVIDER_DEPENDENCY_MISSING');
  }
  let apiKey: string;
  try {
    apiKey = secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
  } catch {
    throw ApplicationFailure.nonRetryable(failure(), 'PROVIDER_DEPENDENCY_MISSING');
  }
  return liveClientFactory({
    adapterKind: connection.adapterKind,
    baseUrl: connection.baseUrl,
    modelId: modelId ?? connection.modelId,
    apiKey
  }, mode, maxOutputTokens, capabilityRefs, onProgress, validateFinalOutput, harnixOptions);
}

export function createAgentTaskActivities(options: AgentTaskActivityOptions): AgentTaskActivities {
  const now = options.now ?? (() => new Date());
  const leaseMs = options.leaseMs ?? DEFAULT_SLICE_LEASE_MS;
  if (!Number.isFinite(leaseMs) || leaseMs < 3 * LEASE_RENEW_INTERVAL_MS) throw new Error('INVALID_SLICE_LEASE');
  return {
    async recordProjection(input): Promise<void> {
      if (options.projectionStore === undefined) return;
      const timestamp = now().toISOString();
      await options.projectionStore.writeProjection({ ...input, projectionUpdatedAt: timestamp, historyObservedAt: timestamp });
    },
    async executeAgentSlice(input): Promise<AgentSliceResult> {
      const info = activityInfo();
      // 依赖检查（含 DB 往返）可能超过心跳超时；进入 activity 先发一次心跳。
      heartbeat({ phase: 'starting' });
      if(input.sessionId&&input.runId&&input.messageId)try{options.telemetry?.record('sage_task_worker_attempt_total',1,{tenant_id:input.tenantId,message_id:input.messageId,session_id:input.sessionId,run_id:input.runId,task_id:input.taskId,workflow_id:input.workflowId,target_id:input.targetId,attempt:input.attempt},{activity_attempt:info.attempt,slice_number:input.sliceNumber});}catch{/* Telemetry cannot change Activity semantics. */}
      // 执行前依赖检查（fail-closed，双来源）：包 slice 按 manifest modelRoute（model/fallbacks 依序）匹配注册表可用条目优先，
      // 未匹配回退运行 agent 设置默认；两来源皆不可用即不可重试失败，不 claim slice、不写 run 输出。chat slice 仅按设置。每 slice 现读，改设置即时生效。
      const isPackageInput = input.inputRef.startsWith('task-input://package/');
      const isStandaloneInput = input.inputRef.startsWith('task-input://standalone/');
      const packageTaskId = isPackageInput
        ? decodeURIComponent(/^task-input:\/\/package\/([^/]+)\/([^/]+)$/.exec(input.inputRef)?.[2] ?? '')
        : '';
      const standaloneTaskId = isStandaloneInput
        ? decodeURIComponent(/^task-input:\/\/standalone\/([^/]+)\/([^/]+)$/.exec(input.inputRef)?.[2] ?? '')
        : '';
      const settings = options.settingsStore !== undefined
        ? await options.settingsStore.getRunAgentSettings(input.tenantId)
        : undefined;
      const packageRecord = packageTaskId === '' || options.packageInputReader === undefined
        ? undefined
        : await options.packageInputReader.getPackageInput(input.tenantId, packageTaskId);
      const standaloneRecord = standaloneTaskId === '' || options.standaloneInputReader === undefined
        ? undefined
        : await options.standaloneInputReader.getStandaloneTaskInput(input.tenantId, standaloneTaskId);
      const runtimeSnapshot: ResolvedRuntimeEnvSnapshot | undefined =
        isPackageInput ? packageRecord?.resolvedRuntimeEnv : isStandaloneInput ? standaloneRecord?.resolvedSnapshot : undefined;
      const manifestRoute = packageRecord?.runContract?.modelRoute;
      const registry = options.providerConnections === undefined
        ? []
        : await options.providerConnections.listProviderConnections(input.tenantId).catch(() => [] as const);

      let effectiveHarnixSettings: HarnixSettings | undefined;
      if (settings?.harnixSettings !== undefined && settings.harnixSettings !== null) {
        try {
          effectiveHarnixSettings = normalizeHarnixSettings(settings.harnixSettings);
        } catch {
          // Ignore malformed persisted harnixSettings and fall back to defaults.
        }
      }
      const effectiveHarnessKind: HarnessKind =
        runtimeSnapshot?.harness.kind ?? (effectiveHarnixSettings?.defaultKind === 'pi' ? 'pi' : 'native');

      let resolvedConnection: { readonly connectionId: string; readonly modelId: string } | undefined;
      let providerFailure: ApplicationFailure | undefined;
      if (effectiveHarnessKind !== 'acp') {
        if (runtimeSnapshot?.provider.connectionId !== undefined) {
          const entry = registry.find((item) => item.id === runtimeSnapshot.provider.connectionId && item.enabled && item.credentialPresent);
          if (entry !== undefined) {
            resolvedConnection = {
              connectionId: entry.id,
              modelId: runtimeSnapshot.provider.modelId ?? entry.modelId,
            };
          } else {
            providerFailure = ApplicationFailure.nonRetryable(
              `PROVIDER_DEPENDENCY_MISSING: runtimeEnv provider connection '${runtimeSnapshot.provider.connectionId}' is missing, disabled, or has no stored credential.`,
              'PROVIDER_DEPENDENCY_MISSING'
            );
          }
        } else {
          const matched = resolvePackageRunConnection(manifestRoute, registry, settings?.providerConnectionId);
          if (matched !== undefined) {
            resolvedConnection = {
              connectionId: matched.connectionId,
              modelId: runtimeSnapshot?.provider.modelId ?? matched.modelId,
            };
          } else {
            providerFailure = ApplicationFailure.nonRetryable(
              manifestRoute === undefined
                ? `PROVIDER_DEPENDENCY_MISSING: run agent settings have no default provider connection. Add a workspace provider and select it in run agent settings.`
                : `PROVIDER_DEPENDENCY_MISSING: no enabled registry entry with a stored credential matches the manifest model route (${manifestRoute.model}${(manifestRoute.fallbacks ?? []).length > 0 ? ` or fallbacks ${(manifestRoute.fallbacks ?? []).join(', ')}` : ''}) and the run agent settings default is ${settings?.providerConnectionId === undefined ? 'unset' : 'unavailable'}.`,
              'PROVIDER_DEPENDENCY_MISSING'
            );
          }
        }
      }
      const generation = input.generation ?? 1;
      const idempotencyKey = `${input.workflowId}:attempt:${input.attempt}:slice:${input.sliceNumber}:gen:${generation}`;
      const ownerToken = `${info.activityId}:delivery:${info.attempt}`;
      const leaseUntil = (): string => new Date(now().getTime() + leaseMs).toISOString();
      const claim = await options.store.claimSlice(input, idempotencyKey, ownerToken, leaseUntil());
      if (claim.status === 'committed') return { ...claim.result, duplicate: true };
      if (claim.status === 'effect_unknown') return { ...claim.result, duplicate: true };
      if (claim.status === 'failed') return { ...claim.result, duplicate: true };
      if (claim.status === 'cancelled') throw new CancelledFailure('TASK_SLICE_CANCELLED');
      if (claim.status === 'in_progress') {
        if (isPackageInput && options.runLogEvents !== undefined) {
          await LiveSliceRunLogSession.open({
            events: options.runLogEvents,
            tenantId: input.tenantId,
            taskId: input.taskId,
            attempt: input.attempt,
            deliveryAttempt: info.attempt,
            sliceNumber: input.sliceNumber,
            source: 'package'
          })
            .then((session) => session?.finish('failed', {
              errorCode: 'TASK_SLICE_ALREADY_IN_PROGRESS',
              message: 'Previous activity delivery still holds an active slice lease',
              stage: 'claim',
              retryable: true,
              deliveryAttempt: info.attempt
            }))
            .catch(() => undefined);
        }
        throw new Error('TASK_SLICE_ALREADY_IN_PROGRESS');
      }

      heartbeat({ phase: 'claimed', sliceNumber: input.sliceNumber });
      const sliceStartedAt = now().getTime();
      const leaseGraceMs = options.leaseHardGraceMs ?? DEFAULT_LEASE_HARD_GRACE_MS;
      const cancelSettleGraceMs = options.cancelSettleGraceMs ?? DEFAULT_CANCEL_SETTLE_GRACE_MS;
      const activityStartToCloseMs = typeof info.startToCloseTimeoutMs === 'number' && Number.isFinite(info.startToCloseTimeoutMs) && info.startToCloseTimeoutMs > 0
        ? info.startToCloseTimeoutMs
        : undefined;
      const targetDeadlineMs = sliceStartedAt + input.limits.timeoutMs + leaseGraceMs;
      const leaseHardDeadlineMs = activityStartToCloseMs === undefined
        ? targetDeadlineMs
        : Math.min(targetDeadlineMs, sliceStartedAt + Math.max(0, activityStartToCloseMs - leaseMs));
      const signal = cancellationSignal();
      let execution: ReturnType<LocalAgentClient['run']> | undefined;
      let committed = false;
      let settledInLedger = false;
      let leaseReleased = false;
      let livePackageLogDetail: (LiveSliceRunLogFinishDetail & { readonly outcome: LiveSliceRunLogOutcome }) | undefined;
      let liveRunLog: LiveSliceRunLogSession | undefined;
      let businessFiles: readonly string[] = [];
      const outputDir = await mkdtemp(join(tmpdir(), `sage-out-${input.taskId.slice(0, 24)}-s${input.sliceNumber}-`));
      const acpWorkDir = effectiveHarnessKind === 'acp'
        ? await mkdtemp(join(tmpdir(), `sage-acp-${input.taskId.slice(0, 24)}-s${input.sliceNumber}-`))
        : undefined;
      const scrubber = new SecretScrubber();
      const mcpClosers: Array<() => Promise<void>> = [];
      const resolvedNotifyChannels: NotificationAdapterChannel[] = [];
      let toolCallsCompleted = 0;
      let agentNotifySentCount = 0;
      const defaultIdentity = resolveSageInstanceIdentity();
      const instanceName = options.instanceName?.trim() || defaultIdentity.instanceName;
      const publicUrl = options.publicUrl?.trim().replace(/\/+$/, '') || defaultIdentity.publicUrl;
      const packageContract = packageRecord?.runContract;
      const baseNotifyContext: Omit<NotificationContext, 'triggerKind' | 'event'> = {
        serviceName: 'Sage',
        instanceName,
        ...(publicUrl === undefined ? {} : { publicUrl }),
        taskId: input.taskId,
        ...(isPackageInput
          ? {
              ...(packageContract?.appId ? { appId: packageContract.appId } : {}),
              ...(packageContract?.appName ? { appName: packageContract.appName } : {}),
              ...(packageContract?.task ? { taskName: packageContract.task } : {}),
              ...(packageContract?.releaseVersion ? { releaseVersion: packageContract.releaseVersion } : {}),
              triggerSource: packageContract?.triggerSource ?? (input.taskId.startsWith('pkg-sched-') ? 'schedule' : 'manual'),
              ...(packageContract?.scheduleId ? { scheduleId: packageContract.scheduleId } : {}),
            }
          : isStandaloneInput
            ? {
                ...(standaloneRecord?.title ? { taskTitle: standaloneRecord.title } : {}),
                triggerSource: 'standalone' as const,
              }
            : { triggerSource: 'chat' as const }),
        ...(resolvedConnection?.modelId ? { modelId: resolvedConnection.modelId } : {}),
      };
      let terminalNotifyEvent:
        | { readonly event: RuntimeNotifyLifecycleEvent; readonly message: NotificationMessage }
        | undefined;
      const rawNotifyAllowlist = options.localAllowlist ?? process.env[LOCAL_EGRESS_ALLOWLIST_ENV];
      const notifyUrlPolicy = {
        deploymentMode: options.deploymentMode ?? ('local' as OutboundDeploymentMode),
        ...(rawNotifyAllowlist === undefined ? {} : { localAllowlist: rawNotifyAllowlist }),
      };
      const cancelExecution = (): void => execution?.cancel();
      signal.addEventListener('abort', cancelExecution, { once: true });
      const heartbeatTimer = setInterval(() => {
        if (signal.aborted || now().getTime() >= leaseHardDeadlineMs) {
          clearInterval(heartbeatTimer);
          execution?.cancel();
          return;
        }
        try { heartbeat({ phase: 'running', sliceNumber: input.sliceNumber }); }
        catch { execution?.cancel(); }
      }, HEARTBEAT_INTERVAL_MS);
      // 租约独立续期：受硬截止时间约束，防止卡死后无限续租把后续重试锁死。
      const leaseTimer = setInterval(() => {
        if (signal.aborted || now().getTime() >= leaseHardDeadlineMs) {
          clearInterval(leaseTimer);
          execution?.cancel();
          return;
        }
        options.store.renewLease?.(idempotencyKey, ownerToken, leaseUntil())
          .then((renewed) => { if (renewed === false) execution?.cancel(); })
          .catch(() => undefined);
      }, LEASE_RENEW_INTERVAL_MS);
      const stopTimersAndReleaseLease = async (): Promise<void> => {
        clearInterval(heartbeatTimer);
        clearInterval(leaseTimer);
        if (settledInLedger || leaseReleased) return;
        leaseReleased = true;
        await options.store.releaseLease?.(idempotencyKey, ownerToken).catch(() => undefined);
      };
      try {
        const capabilitySet = new Set<string>([
          ...(isPackageInput ? (packageRecord?.runContract?.capabilityRefs ?? []) : []),
          ...(runtimeSnapshot?.capabilities ?? []),
        ]);
        const packageCapabilityRefs = [...capabilitySet];
        const loadedSkills: RuntimeSkillRecord[] = [];
        const extraTools: RuntimeToolBinding[] = [];
        let skillSystemPromptSuffix: string | undefined;
        let allowPreparedSkills = false;
        if (runtimeSnapshot && runtimeSnapshot.skillSlugs.length > 0) {
          if (options.runtimeSkills === undefined) {
            throw ApplicationFailure.nonRetryable('RUNTIME_SKILL_STORE_UNAVAILABLE: runtimeSkills store is unavailable', 'RUNTIME_SKILL_UNAVAILABLE');
          }
          for (const slug of runtimeSnapshot.skillSlugs) {
            const skill = await options.runtimeSkills.getRuntimeSkill(input.tenantId, slug);
            if (skill === undefined) {
              throw ApplicationFailure.nonRetryable(`RUNTIME_SKILL_MISSING: Runtime skill '${slug}' was not found`, 'RUNTIME_SKILL_MISSING');
            }
            if (!skill.enabled) {
              throw ApplicationFailure.nonRetryable(`RUNTIME_SKILL_DISABLED: Runtime skill '${slug}' is disabled`, 'RUNTIME_SKILL_DISABLED');
            }
            loadedSkills.push(skill);
          }
          allowPreparedSkills = true;
          if (effectiveHarnessKind === 'acp' && acpWorkDir !== undefined) {
            const acpRoot = resolve(acpWorkDir);
            for (const skill of loadedSkills) {
              const skillDir = resolve(acpRoot, '.agents', 'skills', skill.slug);
              if (!skillDir.startsWith(`${acpRoot}/`)) {
                throw ApplicationFailure.nonRetryable(`RUNTIME_SKILL_PATH_INVALID: invalid skill slug '${skill.slug}'`, 'RUNTIME_SKILL_PATH_INVALID');
              }
              await mkdir(skillDir, { recursive: true });
              await writeFile(join(skillDir, 'SKILL.md'), skill.skillMd, 'utf8');
              for (const asset of skill.assets) {
                const pathErr = validateSkillAssetPath(asset.path);
                if (pathErr) {
                  throw ApplicationFailure.nonRetryable(`RUNTIME_SKILL_PATH_INVALID: ${pathErr}`, 'RUNTIME_SKILL_PATH_INVALID');
                }
                const targetPath = resolve(skillDir, asset.path);
                if (!targetPath.startsWith(`${skillDir}/`)) {
                  throw ApplicationFailure.nonRetryable(`RUNTIME_SKILL_PATH_INVALID: asset '${asset.path}' escapes skill dir`, 'RUNTIME_SKILL_PATH_INVALID');
                }
                await mkdir(dirname(targetPath), { recursive: true });
                await writeFile(targetPath, asset.content, 'utf8');
              }
            }
            skillSystemPromptSuffix = formatAcpSkillCatalogPrompt(loadedSkills);
          } else {
            extraTools.push(createSkillReadTool(loadedSkills));
            skillSystemPromptSuffix = formatSkillCatalogPrompt(loadedSkills);
          }
        }

        // 解析并桥接外部 MCP Server（native/pi 走 tool-runtime 出站 Client，acp 透传 mcpServers）
        const acpMcpServers: Array<Record<string, unknown>> = [];
        if (runtimeSnapshot && runtimeSnapshot.mcpServerIds.length > 0) {
          if (options.mcpServers === undefined) {
            throw ApplicationFailure.nonRetryable('MCP_SERVER_STORE_UNAVAILABLE: mcpServers store is unavailable', 'MCP_SERVER_UNAVAILABLE');
          }
          const lookupVaultSecret = async (name: string): Promise<string | undefined> => {
            if (!options.vaultSecrets || !options.secretBackend) return undefined;
            const sealed = await options.vaultSecrets.getVaultSecretValue(input.tenantId, name);
            if (!sealed) return undefined;
            return options.secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
          };
          const rawAllowlist = options.localAllowlist ?? process.env[LOCAL_EGRESS_ALLOWLIST_ENV];
          const urlPolicy = {
            deploymentMode: options.deploymentMode ?? ('local' as OutboundDeploymentMode),
            ...(rawAllowlist === undefined ? {} : { localAllowlist: rawAllowlist }),
          };
          for (const serverId of runtimeSnapshot.mcpServerIds) {
            const server = await options.mcpServers.getMcpServer(input.tenantId, serverId);
            if (server === undefined) {
              throw ApplicationFailure.nonRetryable(`MCP_SERVER_MISSING: MCP server '${serverId}' was not found`, 'MCP_SERVER_MISSING');
            }
            if (!server.enabled) {
              throw ApplicationFailure.nonRetryable(`MCP_SERVER_DISABLED: MCP server '${serverId}' is disabled`, 'MCP_SERVER_DISABLED');
            }
            let resolvedHeaders: Readonly<Record<string, string>>;
            let resolvedEnv: Readonly<Record<string, string>>;
            try {
              const h = await resolveVaultTemplates(server.headersTemplate, lookupVaultSecret);
              for (const s of h.usedSecrets) scrubber.register(s.name, s.plaintext);
              resolvedHeaders = h.value;

              const e = await resolveVaultTemplates(server.envTemplate, lookupVaultSecret);
              for (const s of e.usedSecrets) scrubber.register(s.name, s.plaintext);
              resolvedEnv = e.value;
            } catch (cause) {
              if (cause instanceof RuntimeEnvValidationError) {
                throw ApplicationFailure.nonRetryable(`${cause.code}: ${cause.message}`, cause.code);
              }
              throw cause;
            }
            const outboundConfig: OutboundMcpServerConfig = {
              id: server.id,
              name: server.name,
              transport: server.transport,
              ...(server.endpointUrl ? { endpointUrl: server.endpointUrl } : {}),
              ...(server.command ? { command: server.command } : {}),
              args: server.args,
              headers: resolvedHeaders,
              env: resolvedEnv,
              toolAllowlist: server.toolAllowlist,
              toolDenylist: server.toolDenylist,
              timeoutMs: server.timeoutMs,
            };
            if (effectiveHarnessKind === 'acp') {
              acpMcpServers.push(formatAcpMcpServerEntry(outboundConfig));
            } else {
              const connect = options.connectMcpServer ?? connectOutboundMcpServer;
              const conn = await connect(outboundConfig, { urlPolicy, scrubber });
              mcpClosers.push(conn.close);
              extraTools.push(...conn.bindings);
            }
          }
        }

        // 解析 Notify 渠道并在需要时注入频控 notify_send 工具（native/pi）
        if (runtimeSnapshot && runtimeSnapshot.notify.channelIds.length > 0 && options.notifications !== undefined) {
          const lookupNotifySecret = async (name: string): Promise<string | undefined> => {
            if (!options.vaultSecrets || !options.secretBackend) return undefined;
            const sealed = await options.vaultSecrets.getVaultSecretValue(input.tenantId, name);
            if (!sealed) return undefined;
            return options.secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
          };
          for (const channelId of runtimeSnapshot.notify.channelIds) {
            const channel = await options.notifications.getNotificationChannel(input.tenantId, channelId);
            if (channel === undefined || !channel.enabled) continue;
            try {
              const resolved = await resolveVaultTemplates(channel.config, lookupNotifySecret);
              for (const s of resolved.usedSecrets) scrubber.register(s.name, s.plaintext);
              resolvedNotifyChannels.push({
                id: channel.id,
                name: channel.name,
                kind: channel.kind,
                config: resolved.value,
              });
            } catch {
              // 渠道密钥解析失败不影响主执行链路
            }
          }
          if (runtimeSnapshot.notify.enableAgentTool && resolvedNotifyChannels.length > 0 && effectiveHarnessKind !== 'acp') {
            extraTools.push(
              createNotifySendTool({
                channels: resolvedNotifyChannels,
                maxAlerts: runtimeSnapshot.notify.maxAgentAlerts,
                urlPolicy: notifyUrlPolicy,
                scrubber,
                taskId: input.taskId,
                context: baseNotifyContext,
                ...(options.sendNotificationImpl ? { sendImpl: options.sendNotificationImpl } : {}),
                onDelivery: async (rec) => {
                  if (rec.status === 'sent') agentNotifySentCount += 1;
                  await options.notifications?.appendNotificationDelivery(input.tenantId, {
                    id: `dlv_${randomUUID()}`,
                    channelId: rec.channelId,
                    taskId: input.taskId,
                    triggerKind: 'agent_alert',
                    severity: rec.severity,
                    status: rec.status,
                    ...(rec.httpStatus === undefined ? {} : { httpStatus: rec.httpStatus }),
                    ...(rec.errorMessage === undefined ? {} : { errorMessage: rec.errorMessage }),
                    payloadPreview: rec.payloadPreview,
                    createdAt: now().toISOString(),
                  }).catch(() => undefined);
                },
              })
            );
          }
        }
        const toolsEnabled = (packageCapabilityRefs.length > 0 && options.hasRuntimeTools?.(packageCapabilityRefs) === true) || extraTools.length > 0;
        const resolvedAdapterKind = resolvedConnection === undefined
          ? undefined
          : registry.find((item) => item.id === resolvedConnection.connectionId)?.adapterKind;
        if (options.runLogEvents !== undefined && (isPackageInput || isStandaloneInput)) {
          liveRunLog = await LiveSliceRunLogSession.open({
            events: options.runLogEvents,
            tenantId: input.tenantId,
            taskId: input.taskId,
            attempt: input.attempt,
            deliveryAttempt: info.attempt,
            sliceNumber: input.sliceNumber,
            source: 'package',
            metadata: {
              ...(resolvedConnection?.modelId === undefined ? {} : { modelId: resolvedConnection.modelId }),
              ...(resolvedAdapterKind === undefined ? {} : { adapterKind: resolvedAdapterKind }),
              toolsEnabled,
              ...(packageCapabilityRefs.length === 0 ? {} : { capabilities: packageCapabilityRefs }),
              maxTurns: input.limits.maxTurns,
              maxToolCalls: input.limits.maxToolCalls,
              maxTokens: input.limits.maxTokens,
              timeoutMs: input.limits.timeoutMs
            }
          }).catch((cause) => {
            process.stderr.write(`live slice run-log open failed for ${input.taskId}: ${cause instanceof Error ? cause.message : 'unknown'}\n`);
            return undefined;
          });
        }
        if (providerFailure !== undefined) throw providerFailure;

        // 解密本次快照显式授权的 Vault 凭据，并全量注册进 SecretScrubber 动态脱敏。
        const acpEnv: Record<string, string> = { ...(runtimeSnapshot?.envVars ?? {}) };
        if (effectiveHarnessKind === 'acp' && acpWorkDir !== undefined && acpEnv['TMPDIR'] === undefined) {
          const acpTmpDir = join(acpWorkDir, '.tmp');
          await mkdir(acpTmpDir, { recursive: true });
          acpEnv['TMPDIR'] = acpTmpDir;
        }
        if (runtimeSnapshot && runtimeSnapshot.vaultSecretNames.length > 0) {
          if (options.vaultSecrets === undefined || options.secretBackend === undefined) {
            throw ApplicationFailure.nonRetryable('VAULT_SECRET_UNAVAILABLE: vault secret store or backend is unavailable', 'VAULT_SECRET_UNAVAILABLE');
          }
          for (const secretName of runtimeSnapshot.vaultSecretNames) {
            const sealed = await options.vaultSecrets.getVaultSecretValue(input.tenantId, secretName);
            if (sealed === undefined) {
              throw ApplicationFailure.nonRetryable(`VAULT_SECRET_MISSING: Vault secret '${secretName}' is not present`, 'VAULT_SECRET_MISSING');
            }
            const plaintext = options.secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
            scrubber.register(secretName, plaintext);
            acpEnv[secretName] = plaintext;
          }
        }
        // 若绑定了 capability://web-tools/v1 且在 Vault/acpEnv 注入了 API Key，直接构造 Web 工具
        if (packageCapabilityRefs.includes(WEB_TOOLS_CAPABILITY_REF) && effectiveHarnessKind !== 'acp') {
          const webKey = acpEnv['SAGE_WEB_TOOLS_API_KEY'] ?? acpEnv['DEEPSEEK_API_KEY'];
          if (webKey && webKey.trim().length > 0) {
            const webBase = acpEnv['SAGE_WEB_TOOLS_BASE_URL'];
            const webBindings = createWebCapabilityTools({
              apiKey: webKey.trim(),
              ...(webBase ? { baseUrl: webBase } : {}),
            });
            extraTools.push(...(webBindings as unknown as RuntimeToolBinding[]));
          }
        }

        const packageRunContract = isPackageInput ? packageRecord?.runContract : undefined;
        const validateFinalOutput = packageRunContract?.schema === undefined
          ? undefined
          : (text: string): string | undefined => {
            try {
              enforceOutputContract(text, packageRunContract);
              return undefined;
            } catch (cause) {
              return cause instanceof OutputContractViolation
                ? cause.message
                : (cause instanceof Error ? cause.message : 'Output contract violation');
            }
          };
        const scrubbedProgress = (progressEvent: Parameters<LiveProviderProgressObserver>[0]) => {
          if (progressEvent.kind === 'tool.completed') toolCallsCompleted += 1;
          if (liveRunLog === undefined) return;
          void liveRunLog.recordProgress(scrubber.scrubUnknown(progressEvent)).catch((cause) => {
            process.stderr.write(`live slice run-log progress failed for ${input.taskId}: ${cause instanceof Error ? cause.message : 'unknown'}\n`);
          });
        };
        const sliceClient = await resolveConnectionLiveClient(
          options.providerConnections, options.secretBackend, options.liveClientFactory,
          input.tenantId, resolvedConnection?.connectionId, isPackageInput || isStandaloneInput ? 'package' : 'chat',
          isPackageInput || isStandaloneInput ? Math.min(input.limits.maxTokens, MAX_PACKAGE_OUTPUT_TOKENS_PER_TURN) : undefined,
          resolvedConnection?.modelId,
          packageCapabilityRefs.length > 0 ? packageCapabilityRefs : undefined,
          scrubbedProgress,
          validateFinalOutput,
          {
            kind: effectiveHarnessKind,
            ...(effectiveHarnixSettings === undefined ? {} : { settings: effectiveHarnixSettings }),
            ...(runtimeSnapshot?.harness.acpAgentId === undefined ? {} : { acpAgentId: runtimeSnapshot.harness.acpAgentId }),
            ...(acpWorkDir === undefined ? {} : { cwd: acpWorkDir }),
            ...(Object.keys(acpEnv).length > 0 ? { acpEnv } : {}),
            ...(acpMcpServers.length > 0 ? { mcpServers: acpMcpServers } : {}),
            ...(runtimeSnapshot?.executionPolicy.permissionMode === undefined ? {} : { permissionModeOverride: runtimeSnapshot.executionPolicy.permissionMode }),
            ...(extraTools.length > 0 ? { extraTools } : {}),
            ...(skillSystemPromptSuffix ? { systemPromptSuffix: skillSystemPromptSuffix } : {}),
            ...(allowPreparedSkills ? { allowPreparedSkills: true } : {}),
          }
        );
        if (signal.aborted) throw new CancelledFailure('TASK_SLICE_CANCELLED');
        const baseResolvedInput = injectOutputDirectory(
          await options.inputResolver.resolve(input.inputRef as TaskInputRef, input.tenantId),
          outputDir
        );
        const outputContractInstruction = isPackageInput && packageRecord?.runContract !== undefined
          ? formatOutputContractInstruction(packageRecord.runContract)
          : undefined;
        const resolvedInput = outputContractInstruction === undefined
          ? baseResolvedInput
          : `${baseResolvedInput.replace(/\s+$/, '')}\n\n${outputContractInstruction}\n`;
        if (signal.aborted) throw new CancelledFailure('TASK_SLICE_CANCELLED');
        if (liveRunLog !== undefined) {
          await liveRunLog.recordContextResolved({
            inputBytes: Buffer.byteLength(resolvedInput, 'utf8'),
            ...(resolvedConnection?.modelId === undefined ? {} : { modelId: resolvedConnection.modelId }),
            ...(resolvedAdapterKind === undefined ? {} : { adapterKind: resolvedAdapterKind }),
            toolsEnabled,
            ...(packageCapabilityRefs.length === 0 ? {} : { capabilities: packageCapabilityRefs }),
            maxTurns: input.limits.maxTurns,
            maxToolCalls: input.limits.maxToolCalls,
            maxTokens: input.limits.maxTokens,
            timeoutMs: input.limits.timeoutMs
          }).catch((cause) => {
            process.stderr.write(`live slice run-log context failed for ${input.taskId}: ${cause instanceof Error ? cause.message : 'unknown'}\n`);
          });
        }
        const startedAt = now().getTime();
        const runId = `task-${input.taskId.slice(0, 96)}-a${input.attempt}-s${input.sliceNumber}`;
        const spec: AgentRunSpec = {
          schemaVersion: '1', runId, input: resolvedInput, skillRefs: [],
          requiredCapabilities: toolsEnabled ? ['events', 'tools'] : ['events'],
          limits: {
            maxTurns: input.limits.maxTurns, maxToolCalls: input.limits.maxToolCalls, maxTokens: input.limits.maxTokens,
            deadlineAt: new Date(startedAt + input.limits.timeoutMs).toISOString()
          },
          ...(input.checkpointRef === undefined ? {} : { resumeFrom: input.checkpointRef })
        };
        // 路由已在执行边界解析为 live client；不存在本地确定性兜底路径。
        execution = await runTaskAgentPath({
          tenantId: input.tenantId,
          taskId: input.taskId,
          workflowId: input.workflowId,
          attempt: input.attempt,
          sliceNumber: input.sliceNumber,
          runId,
          idempotencyKey,
          legacySpec: spec,
          legacyClient: sliceClient,
          signal,
          deadlineAt: startedAt + input.limits.timeoutMs,
          ...(options.canonicalCompatibility === undefined
            ? {}
            : { canonical: options.canonicalCompatibility }),
        });
        if (signal.aborted) execution.cancel();
        const consumeEvents = (async (): Promise<void> => {
          for await (const event of execution!.events) {
            heartbeat({ phase: event.type, sequence: event.sequence, sliceNumber: input.sliceNumber });
            if (liveRunLog !== undefined) {
              await liveRunLog.observe(scrubber.scrubUnknown(event)).catch((cause) => {
                process.stderr.write(`live slice run-log observe failed for ${input.taskId}: ${cause instanceof Error ? cause.message : 'unknown'}\n`);
              });
            }
          }
        })();
        const [outcome] = await awaitExecutionWithWatchdog(
          Promise.all([execution.result, consumeEvents]),
          () => execution?.cancel(),
          Math.max(20, (sliceStartedAt + input.limits.timeoutMs + leaseGraceMs) - now().getTime()),
          cancelSettleGraceMs,
          input.limits.timeoutMs
        );
        if (signal.aborted || outcome.status === 'cancelled') throw new CancelledFailure('TASK_SLICE_CANCELLED');
        if (outcome.status !== 'succeeded' && outcome.status !== 'paused') {
          const failure = (outcome as { readonly error?: { readonly code?: string; readonly message?: string; readonly retryable?: boolean } }).error;
          const summary = failure?.message ? boundedText(scrubber.scrub(failure.message), 500) : '';
          const isAcpAuthFailure =
            effectiveHarnessKind === 'acp' &&
            /ACP_AUTH_REQUIRED|auth(?:entication)?\s*required|auth readiness probe failed|no model configured|complete onboarding via \/login/i.test(summary);
          const errorCode = isAcpAuthFailure
            ? 'ACP_AUTH_REQUIRED'
            : (failure?.code ?? `AGENT_SLICE_${outcome.status.toUpperCase()}`);
          process.stderr.write(`agent slice outcome ${outcome.status} for ${input.taskId}: ${summary || 'no error detail'}\n`);
          livePackageLogDetail = {
            outcome: 'failed',
            errorCode,
            ...(summary.length > 0 ? { message: summary } : {}),
            stage: 'execution',
            retryable: isAcpAuthFailure ? false : failure?.retryable !== false,
            deliveryAttempt: info.attempt,
            turns: outcome.usage.turns,
            toolCalls: outcome.usage.toolCalls,
            tokens: outcome.usage.tokens,
            durationMs: now().getTime() - sliceStartedAt
          };
          if (isAcpAuthFailure || failure?.retryable === false) {
            const msg = summary.length > 0
              ? (summary.startsWith(`${errorCode}:`) ? summary : `${errorCode}: ${summary}`)
              : errorCode;
            throw ApplicationFailure.nonRetryable(msg, errorCode);
          }
          throw new Error(summary.length > 0 ? `AGENT_SLICE_${outcome.status.toUpperCase()}: ${summary}` : `AGENT_SLICE_${outcome.status.toUpperCase()}`);
        }

        const outputContract = packageRecord?.runContract;
        const declaredFiles = outputContract?.files ?? [];
        // Live package harness is text-only (no filesystem tools). When SAGE_OUTPUT_DIR is
        // still empty, materialize the model body into the first declared file (or output.md).
        // Schema is enforced only on that text→file path so tool-written dirs are unchanged.
        if ((await listOutputFiles(outputDir)).length === 0) {
          let materializeBody = outcome.output !== undefined ? scrubber.scrub(outcome.output) : undefined;
          if (outputContract?.schema !== undefined) {
            if (materializeBody === undefined || materializeBody.length === 0) {
              throw ApplicationFailure.nonRetryable(
                `${OUTPUT_CONTRACT_VIOLATION_CODE}:output is empty while the task declares an output schema`,
                OUTPUT_CONTRACT_VIOLATION_CODE
              );
            }
            try {
              materializeBody = enforceOutputContract(materializeBody, outputContract);
            } catch (cause) {
              if (cause instanceof OutputContractViolation) {
                throw ApplicationFailure.nonRetryable(cause.message, OUTPUT_CONTRACT_VIOLATION_CODE);
              }
              throw cause;
            }
          }
          if (materializeBody !== undefined && materializeBody.length > 0) {
            await writeCompatOutput(
              outputDir,
              materializeBody,
              declaredFiles.length > 0 ? declaredFiles : undefined
            );
            if (outputContract?.schema !== undefined) {
              const derivedMd = extractDerivedMarkdownOutput(materializeBody, outputContract);
              if (derivedMd !== undefined) {
                const existingFiles = new Set(await listOutputFiles(outputDir));
                if (!existingFiles.has(derivedMd.fileName)) {
                  if (derivedMd.fileName.includes('..') || derivedMd.fileName.startsWith('/') || derivedMd.fileName.includes('\\')) {
                    throw ApplicationFailure.nonRetryable(
                      `invalid declared output file: ${derivedMd.fileName}`,
                      'PACKAGE_OUTPUT_MISSING_FILE'
                    );
                  }
                  const targetPath = join(outputDir, derivedMd.fileName);
                  await mkdir(dirname(targetPath), { recursive: true });
                  await writeFile(targetPath, derivedMd.content, 'utf8');
                }
              }
            }
          }
        }
        if (declaredFiles.length > 0) {
          try {
            await assertDeclaredFiles(outputDir, declaredFiles);
          } catch (cause) {
            if (cause instanceof OutputArchiveError) {
              throw ApplicationFailure.nonRetryable(cause.message, cause.code);
            }
            throw cause;
          }
        }
        if (isPackageInput && packageRecord !== undefined) {
          // RunResult.v1：平台保留的结果文件随产物包物化（概念见 ai-app-concept.md §7）；
          // files 清单只列业务产物，不含其自身；包产物同名文件在此被覆盖。
          businessFiles = await listOutputFiles(outputDir);
          const runResultText = buildRunResult({
            taskId: input.taskId,
            releaseId: packageRecord.releaseId,
            status: 'succeeded',
            files: await Promise.all(businessFiles.map(async (name) => ({
              name, bytes: (await stat(join(outputDir, name))).size
            }))),
            finishedAt: now().toISOString()
          });
          await writeFile(join(outputDir, RUN_RESULT_FILE_NAME), runResultText, 'utf8');
        }
        let packed: Awaited<ReturnType<typeof packOutputDirectory>>;
        try {
          packed = await packOutputDirectory(outputDir);
        } catch (cause) {
          if (cause instanceof OutputArchiveError) {
            throw ApplicationFailure.nonRetryable(cause.message, cause.code);
          }
          throw cause;
        }
        const artifactRef = packed === undefined ? undefined
          : `artifact://tasks/${encodeURIComponent(input.taskId)}/attempt-${input.attempt}/slice-${input.sliceNumber}` as TaskArtifactRef;
        if (packed !== undefined && options.outputStore !== undefined && artifactRef !== undefined) {
          await options.outputStore.writeRunOutput({
            tenantId: input.tenantId, taskId: input.taskId, artifactRef,
            packageBytes: packed.bytes, fileManifest: packed.manifest,
            mediaType: 'application/gzip', createdAt: now().toISOString(),
            files: packed.manifest.map((entry) => entry.name)
          });
        }
        const result: AgentSliceResult = {
          schemaVersion: '1', taskId: input.taskId, sliceNumber: input.sliceNumber, outcome: 'committed',
          done: outcome.status === 'succeeded', duplicate: false,
          ...(outcome.checkpointRef === undefined ? {} : { checkpointRef: outcome.checkpointRef as `checkpoint://${string}` }),
          ...(artifactRef === undefined ? {} : { artifactRef })
        };
        if (signal.aborted) throw new CancelledFailure('TASK_SLICE_CANCELLED');
        const projection = projectionOf(input, result, result.done ? 'succeeded' : 'running', input.sliceNumber, now().toISOString());
        await options.store.commitSlice(idempotencyKey, ownerToken, result, projection);
        committed = true;
        settledInLedger = true;
        livePackageLogDetail = {
          outcome: outcome.status === 'paused' ? 'paused' : 'succeeded',
          turns: outcome.usage.turns,
          toolCalls: outcome.usage.toolCalls,
          tokens: outcome.usage.tokens,
          durationMs: now().getTime() - sliceStartedAt,
          ...(businessFiles.length > 0 ? { files: businessFiles.join(', ') } : {})
        };
        heartbeat({ phase: 'committed', sliceNumber: input.sliceNumber });
        await options.afterCommit?.(result);
        if (result.done) {
          const totalToolCalls = Math.max(toolCallsCompleted, outcome.usage.toolCalls);
          terminalNotifyEvent = {
            event: 'succeeded',
            message: formatLifecycleNotification({
              event: 'succeeded',
              severity: 'info',
              taskId: input.taskId,
              context: {
                ...baseNotifyContext,
                durationMs: now().getTime() - sliceStartedAt,
                timeoutMs: input.limits.timeoutMs,
                ...(totalToolCalls > 0 ? { toolCallsCompleted: totalToolCalls } : {}),
                ...(agentNotifySentCount > 0 ? { agentNotifySentCount } : {}),
              },
              detail: businessFiles.length > 0
                ? `Slice ${input.sliceNumber} 执行完成，产出文件：${businessFiles.join(', ')}`
                : `Slice ${input.sliceNumber} 执行完成`,
            }),
          };
        }
        return result;
      } catch (cause) {
        if (livePackageLogDetail === undefined && isPackageInput) {
          if (signal.aborted || cause instanceof CancelledFailure) {
            livePackageLogDetail = {
              outcome: 'failed',
              errorCode: 'ACTIVITY_CANCELLED_OR_TIMED_OUT',
              message: cause instanceof Error ? cause.message : 'Activity cancelled or timed out',
              stage: 'execution',
              deliveryAttempt: info.attempt,
              durationMs: now().getTime() - sliceStartedAt
            };
          } else {
            const classified = classifySliceFailure(cause, info.attempt);
            livePackageLogDetail = {
              outcome: 'failed',
              errorCode: cause instanceof ApplicationFailure && cause.type
                ? cause.type
                : classified.kind === 'failed'
                  ? classified.failureCode
                  : 'ACTIVITY_RETRYABLE_ERROR',
              message: cause instanceof Error ? cause.message : String(cause),
              retryable: classified.kind === 'retry',
              deliveryAttempt: info.attempt,
              durationMs: now().getTime() - sliceStartedAt
            };
          }
        }
        if (!committed && (signal.aborted || cause instanceof CancelledFailure)) {
          execution?.cancel();
          if (execution !== undefined) {
            let settleTimer: ReturnType<typeof setTimeout> | undefined;
            await Promise.race([
              execution.result.catch(() => undefined),
              new Promise<void>((resolve) => { settleTimer = setTimeout(resolve, cancelSettleGraceMs); })
            ]);
            if (settleTimer !== undefined) clearTimeout(settleTimer);
          }
          await options.store.cancelSlice(idempotencyKey, ownerToken, cancelledProjectionOf(input, now().toISOString()));
          settledInLedger = true;
          terminalNotifyEvent = {
            event: 'timeout',
            message: formatLifecycleNotification({
              event: 'timeout',
              severity: 'warning',
              taskId: input.taskId,
              context: {
                ...baseNotifyContext,
                durationMs: now().getTime() - sliceStartedAt,
                timeoutMs: input.limits.timeoutMs,
                ...(toolCallsCompleted > 0 ? { toolCallsCompleted } : {}),
                ...(agentNotifySentCount > 0 ? { agentNotifySentCount } : {}),
              },
              errorCode: 'ACTIVITY_CANCELLED_OR_TIMED_OUT',
              detail: scrubber.scrub(cause instanceof Error ? cause.message : 'Task cancelled or timed out').slice(0, 300),
            }),
          };
          throw cause instanceof CancelledFailure ? cause : new CancelledFailure('TASK_SLICE_CANCELLED');
        }
        if (cause instanceof Error && cause.message === 'TASK_EFFECT_CLAIM_LOST') {
          const unknown: AgentSliceResult = {
            schemaVersion: '1', taskId: input.taskId, sliceNumber: input.sliceNumber, outcome: 'effect_unknown', done: false,
            duplicate: false, detail: 'Agent Slice ended without a known committed outcome'
          };
          await options.store.markEffectUnknown(idempotencyKey, ownerToken, unknown,
            projectionOf(input, unknown, 'effect_unknown', input.sliceNumber - 1, now().toISOString())).catch(() => undefined);
          settledInLedger = true;
          throw cause;
        }
        if (committed) throw cause;
        const classified = classifySliceFailure(cause, info.attempt);
        if (classified.kind === 'retry') {
          await stopTimersAndReleaseLease();
          throw cause;
        }
        if (classified.kind === 'unknown') {
          process.stderr.write(`agent slice effect-unknown cause for ${input.taskId}: ${cause instanceof Error ? cause.stack : String(cause)}\n`);
          const result: AgentSliceResult = {
            schemaVersion: '1', taskId: input.taskId, sliceNumber: input.sliceNumber, outcome: 'effect_unknown', done: false,
            duplicate: false, detail: 'Agent Slice ended without a known committed outcome'
          };
          if(input.sessionId&&input.runId&&input.messageId)try{options.telemetry?.record('sage_task_effect_unknown_total',1,{tenant_id:input.tenantId,message_id:input.messageId,session_id:input.sessionId,run_id:input.runId,task_id:input.taskId,workflow_id:input.workflowId,target_id:input.targetId,attempt:input.attempt},{slice_number:input.sliceNumber});}catch{/* Telemetry cannot change Activity semantics. */}
          await options.store.markEffectUnknown(idempotencyKey, ownerToken, result,
            projectionOf(input, result, 'effect_unknown', input.sliceNumber - 1, now().toISOString()));
          settledInLedger = true;
          terminalNotifyEvent = {
            event: 'effect_unknown',
            message: formatLifecycleNotification({
              event: 'effect_unknown',
              severity: 'warning',
              taskId: input.taskId,
              context: {
                ...baseNotifyContext,
                durationMs: now().getTime() - sliceStartedAt,
                timeoutMs: input.limits.timeoutMs,
                ...(toolCallsCompleted > 0 ? { toolCallsCompleted } : {}),
                ...(agentNotifySentCount > 0 ? { agentNotifySentCount } : {}),
              },
              errorCode: 'EFFECT_UNKNOWN',
              detail: scrubber.scrub(result.detail ?? 'Agent Slice ended without a known committed outcome').slice(0, 300),
            }),
          };
          return result;
        }
        const detail = classified.detail.slice(0, 500);
        const failed: AgentSliceResult = {
          schemaVersion: '1', taskId: input.taskId, sliceNumber: input.sliceNumber, outcome: 'failed', done: true,
          duplicate: false, detail, failureCode: classified.failureCode
        };
        await options.store.markSliceFailed(idempotencyKey, ownerToken, failed,
          projectionOf(input, failed, 'failed', input.sliceNumber - 1, now().toISOString(), classified.failureCode, classified.detail));
        settledInLedger = true;
        const totalFailedToolCalls = Math.max(toolCallsCompleted, livePackageLogDetail?.toolCalls ?? 0);
        terminalNotifyEvent = {
          event: 'failed',
          message: formatLifecycleNotification({
            event: 'failed',
            severity: 'critical',
            taskId: input.taskId,
            context: {
              ...baseNotifyContext,
              durationMs: now().getTime() - sliceStartedAt,
              timeoutMs: input.limits.timeoutMs,
              ...(totalFailedToolCalls > 0 ? { toolCallsCompleted: totalFailedToolCalls } : {}),
              ...(agentNotifySentCount > 0 ? { agentNotifySentCount } : {}),
            },
            errorCode: classified.failureCode,
            detail: scrubber.scrub(detail).slice(0, 300),
          }),
        };
        if (isPackageInput && packageRecord !== undefined && options.outputStore !== undefined) {
          // 失败也产出可校验运行结果（最小形态）；写入失败只记日志，不改变失败语义。
          try {
            await options.outputStore.writeRunOutput({
              tenantId: input.tenantId, taskId: input.taskId,
              artifactRef: `artifact://tasks/${encodeURIComponent(input.taskId)}/attempt-${input.attempt}/slice-${input.sliceNumber}` as TaskArtifactRef,
              output: buildRunResult({
                taskId: input.taskId,
                releaseId: packageRecord.releaseId,
                status: 'failed',
                failureCode: classified.failureCode,
                failureDetail: classified.detail.slice(0, 2_048),
                finishedAt: now().toISOString()
              }),
              mediaType: 'application/json', createdAt: now().toISOString(),
              files: [RUN_RESULT_FILE_NAME]
            });
          } catch (writeCause) {
            process.stderr.write(`run-result write failed for ${input.taskId}: ${writeCause instanceof Error ? writeCause.message : 'unknown'}\n`);
          }
        }
        throw cause;
      } finally {
        await stopTimersAndReleaseLease();
        signal.removeEventListener('abort', cancelExecution);
        await Promise.all(mcpClosers.map((close) => close().catch(() => undefined)));
        await rm(outputDir, { recursive: true, force: true }).catch(() => undefined);
        if (acpWorkDir !== undefined) {
          await rm(acpWorkDir, { recursive: true, force: true }).catch(() => undefined);
        }
        if (liveRunLog !== undefined && livePackageLogDetail !== undefined) {
          await liveRunLog.finish(livePackageLogDetail.outcome, livePackageLogDetail).catch((cause) => {
            process.stderr.write(`live slice run-log finish failed for ${input.taskId}: ${cause instanceof Error ? cause.message : 'unknown'}\n`);
          });
        }
        // 终态旁路通知（best-effort）：投递失败仅记录失败状态，绝不翻转或影响任务结果。
        if (
          terminalNotifyEvent !== undefined &&
          runtimeSnapshot !== undefined &&
          resolvedNotifyChannels.length > 0 &&
          runtimeSnapshot.notify.onEvents.includes(terminalNotifyEvent.event)
        ) {
          const sender = options.sendNotificationImpl ?? sendNotification;
          const notifyMsg = terminalNotifyEvent.message;
          for (const ch of resolvedNotifyChannels) {
            try {
              const res = await sender(
                ch,
                {
                  ...notifyMsg,
                  ...(notifyMsg.context === undefined
                    ? {}
                    : { context: { ...notifyMsg.context, channelId: ch.id, channelName: ch.name } }),
                },
                { urlPolicy: notifyUrlPolicy, scrubber }
              );
              await options.notifications?.appendNotificationDelivery(input.tenantId, {
                id: `dlv_${randomUUID()}`,
                channelId: ch.id,
                taskId: input.taskId,
                triggerKind: 'lifecycle',
                severity: notifyMsg.severity,
                status: res.status,
                ...(res.httpStatus === undefined ? {} : { httpStatus: res.httpStatus }),
                ...(res.errorMessage === undefined ? {} : { errorMessage: res.errorMessage }),
                payloadPreview: res.payloadPreview,
                createdAt: now().toISOString(),
              }).catch(() => undefined);
            } catch (notifyErr) {
              await options.notifications?.appendNotificationDelivery(input.tenantId, {
                id: `dlv_${randomUUID()}`,
                channelId: ch.id,
                taskId: input.taskId,
                triggerKind: 'lifecycle',
                severity: notifyMsg.severity,
                status: 'failed',
                errorMessage: scrubber.scrub(notifyErr instanceof Error ? notifyErr.message : 'Notification dispatch failed'),
                payloadPreview: scrubber.scrub(notifyMsg.title),
                createdAt: now().toISOString(),
              }).catch(() => undefined);
            }
          }
        }
      }
    }
  };
}

export function classifySliceFailure(cause: unknown, attempt: number):
  | { readonly kind: 'failed'; readonly failureCode: string; readonly detail: string }
  | { readonly kind: 'retry' }
  | { readonly kind: 'unknown' } {
  if (cause instanceof ApplicationFailure && cause.nonRetryable) {
    return { kind: 'failed', failureCode: cause.type || 'ACTIVITY_FAILED', detail: cause.message };
  }
  if (attempt < ACTIVITY_RETRY_MAX_ATTEMPTS) return { kind: 'retry' };
  const message = cause instanceof Error ? cause.message : String(cause);
  return { kind: 'failed', failureCode: 'ACTIVITY_FAILED', detail: message };
}

/** 防止底层模型/工具无视 AbortSignal 导致 activity 永久卡死并无限续租。 */
async function awaitExecutionWithWatchdog<T>(
  work: Promise<T>,
  onTimeout: () => void,
  timeoutMs: number,
  cancelSettleGraceMs: number,
  declaredTimeoutMs: number
): Promise<T> {
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        deadlineTimer = setTimeout(() => {
          onTimeout();
          settleTimer = setTimeout(() => {
            reject(new Error(`SLICE_EXECUTION_TIMED_OUT: agent execution did not settle within ${declaredTimeoutMs}ms`));
          }, cancelSettleGraceMs);
        }, timeoutMs);
      })
    ]);
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    if (settleTimer !== undefined) clearTimeout(settleTimer);
  }
}

function projectionOf(
  input: ExecuteAgentSliceInput,
  result: AgentSliceResult,
  status: TaskProjection['status'],
  revision: number,
  timestamp: string,
  failureCode?: string,
  failureDetail?: string
): TaskProjection {
  return {
    schemaVersion: '1', taskType: input.taskType, tenantId: input.tenantId, taskId: input.taskId, workflowId: input.workflowId,
    targetId: input.targetId, attempt: input.attempt, status, revision, projectionSource: 'writer', historyEventId: '0',
    ...(result.checkpointRef === undefined ? {} : { checkpointRef: result.checkpointRef }),
    ...(result.artifactRef === undefined ? {} : { artifactRef: result.artifactRef }),
    ...(failureCode === undefined ? {} : { failureCode }),
    ...(failureDetail === undefined ? {} : { failureDetail: failureDetail.slice(0, 2_048) }),
    projectionUpdatedAt: timestamp, historyObservedAt: timestamp
  };
}

function cancelledProjectionOf(input: ExecuteAgentSliceInput, timestamp: string): TaskProjection {
  return {
    schemaVersion: '1', taskType: input.taskType, tenantId: input.tenantId, taskId: input.taskId, workflowId: input.workflowId,
    targetId: input.targetId, attempt: input.attempt, status: 'cancelled', revision: input.sliceNumber - 1, projectionSource: 'writer', historyEventId: '0',
    ...(input.checkpointRef === undefined ? {} : { checkpointRef: input.checkpointRef }),
    projectionUpdatedAt: timestamp, historyObservedAt: timestamp
  };
}


/**
 * The Temporal Adapter supplies this bounded, ref-only dispatch envelope to the
 * Durable Host. The Host owns Spec/Checkpoint loading and Kernel invocation;
 * the Coordinator never receives their bodies.
 */
export interface DurableCoordinatorHostDispatchInput {
  readonly schemaVersion: '1';
  readonly tenantId: string;
  readonly envelope: AgentExecutionEnvelope;
  readonly dispatchEpoch: number;
  readonly invocationId: string;
  readonly priorReceiptRefs?: readonly string[];
  readonly ownerRef: CoordinatorOwnerRef;
  readonly targetRef: CoordinatorTargetRef;
  readonly adapterRef: CoordinatorAdapterRef;
  readonly runtimeRef: CoordinatorRuntimeRef;
}

export interface DurableCoordinatorHostActivityOptions {
  readonly client: Pick<BoundedKernelClient, 'runBounded'>;
  readonly engine: EngineAdapter<KernelEngineResult>;
  readonly receiptVerifier?: {
    verify(input: { readonly tenantId: string; readonly receiptRefs: readonly string[] }): Promise<boolean>;
  };
  /** Must be below the Temporal Activity start-to-close timeout. */
  readonly invocationTimeoutMs?: number;
  readonly bounds?: Partial<KernelBounds>;
  readonly now?: () => number;
}

export interface DurableCoordinatorHostActivities {
  executeCoordinatorDispatch(input: DurableCoordinatorHostDispatchInput): Promise<CoordinatorReceiptSummary>;
}

const coordinatorHostActivitySignal = (): AbortSignal => {
  try { return cancellationSignal(); }
  catch { return new AbortController().signal; }
};

const coordinatorHostHeartbeat = (details: Record<string, unknown>): void => {
  try { heartbeat(details); }
  catch { /* Direct unit tests and a lost heartbeat must not alter receipt authority. */ }
};

function assertDurableCoordinatorHostInput(input: unknown): asserts input is DurableCoordinatorHostDispatchInput {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new TypeError('COORDINATOR_DISPATCH_INVALID');
  const candidate = input as Record<string, unknown>;
  if (candidate.schemaVersion !== '1' || typeof candidate.tenantId !== 'string' || candidate.tenantId.length === 0 || candidate.tenantId.length > 128
    || typeof candidate.dispatchEpoch !== 'number' || !Number.isInteger(candidate.dispatchEpoch) || candidate.dispatchEpoch < 1
    || typeof candidate.invocationId !== 'string' || candidate.invocationId.length === 0 || candidate.invocationId.length > 128
    || typeof candidate.ownerRef !== 'string' || !/^owner:\/\/[^\s]+$/u.test(candidate.ownerRef)
    || typeof candidate.targetRef !== 'string' || !/^target:\/\/[^\s]+$/u.test(candidate.targetRef)
    || typeof candidate.adapterRef !== 'string' || !/^adapter:\/\/[^\s]+$/u.test(candidate.adapterRef)
    || typeof candidate.runtimeRef !== 'string' || !/^runtime:\/\/[^\s]+$/u.test(candidate.runtimeRef)) {
    throw new TypeError('COORDINATOR_DISPATCH_INVALID');
  }
  const priorReceiptRefs = candidate.priorReceiptRefs;
  if (priorReceiptRefs !== undefined && (!Array.isArray(priorReceiptRefs)
    || priorReceiptRefs.length > 128
    || priorReceiptRefs.some((ref) => typeof ref !== 'string' || !/^receipt:\/\/[^\s]+$/u.test(ref))
    || new Set(priorReceiptRefs).size !== priorReceiptRefs.length)) throw new TypeError('SEMANTIC_RETRY_RECEIPTS_INVALID');
  assertCoordinatorEnvelope(candidate.envelope);
  assertCanonicalPayloadBounds(input, priorReceiptRefs ?? []);
  const envelope = candidate.envelope;
  if (envelope.invocationId !== candidate.invocationId) throw new TypeError('COORDINATOR_INVOCATION_MISMATCH');
  assertNoSensitiveData(input);
}

const summaryFromReceipt = (receipt: BoundedRunReceipt): CoordinatorReceiptSummary => {
  const summary: CoordinatorReceiptSummary = {
    schemaVersion: '1', receiptRef: receipt.receiptRef, receiptDigest: sha256Digest(receipt), outcome: receipt.outcome,
    receiptRefs: [...receipt.receiptRefs], artifactRefs: [...receipt.artifactRefs],
    ...(receipt.checkpointRef === undefined ? {} : { checkpointRef: receipt.checkpointRef }),
    ...(receipt.error === undefined ? {} : { errorCode: receipt.error.code, errorCategory: receipt.error.category })
  };
  assertCoordinatorReceiptSummary(summary);
  return Object.freeze(summary);
};

const summaryFromHostFailure = (input: DurableCoordinatorHostDispatchInput, code: string, outcome: 'FAILED' | 'CANCELLED' = 'FAILED'): CoordinatorReceiptSummary => {
  const receiptRef = `receipt://kernel-rejection/${sha256Digest({ invocationId: input.invocationId, dispatchEpoch: input.dispatchEpoch, code }).slice('sha256:'.length)}`;
  const summaryWithoutDigest = {
    schemaVersion: '1' as const, receiptRef, outcome, receiptRefs: [], artifactRefs: [],
    errorCode: code, errorCategory: 'KERNEL'
  };
  const summary: CoordinatorReceiptSummary = { ...summaryWithoutDigest, receiptDigest: sha256Digest(summaryWithoutDigest) };
  assertCoordinatorReceiptSummary(summary);
  return Object.freeze(summary);
};

const summaryFromRejection = (input: DurableCoordinatorHostDispatchInput, result: Extract<KernelInvocationResult, { status: 'rejected' }>): CoordinatorReceiptSummary =>
  summaryFromHostFailure(input, result.code, result.code === 'KERNEL_CANCELLED' ? 'CANCELLED' : 'FAILED');

/**
 * V2 dispatch binding to the Durable Host. The only result crossing the
 * Activity boundary is a validated, body-free CoordinatorReceiptSummary.
 */
export function createDurableCoordinatorHostActivities(options: DurableCoordinatorHostActivityOptions): DurableCoordinatorHostActivities {
  const invocationTimeoutMs = options.invocationTimeoutMs ?? 30_000;
  if (!Number.isInteger(invocationTimeoutMs) || invocationTimeoutMs < 1) throw new TypeError('INVALID_HOST_TIMEOUT');
  const now = options.now ?? Date.now;
  const inFlight = new Map<string, Promise<CoordinatorReceiptSummary>>();
  return {
    async executeCoordinatorDispatch(input): Promise<CoordinatorReceiptSummary> {
      assertDurableCoordinatorHostInput(input);
      const deliveryKey = [input.tenantId, input.envelope.attemptId, input.envelope.specDigest, input.invocationId, input.dispatchEpoch, sha256Digest(input.priorReceiptRefs ?? [])].join('\\u0000');
      const existing = inFlight.get(deliveryKey);
      if (existing !== undefined) return existing;

      const execution = (async (): Promise<CoordinatorReceiptSummary> => {
        const priorReceiptRefs = input.priorReceiptRefs ?? [];
        if (priorReceiptRefs.length > 0) {
          if (options.receiptVerifier === undefined) return summaryFromHostFailure(input, 'SEMANTIC_RETRY_RECEIPTS_UNVERIFIED');
          if (!await options.receiptVerifier.verify({ tenantId: input.tenantId, receiptRefs: priorReceiptRefs })) {
            return summaryFromHostFailure(input, 'SEMANTIC_RETRY_RECEIPTS_INVALID');
          }
        }
        const signal = coordinatorHostActivitySignal();
        const ownerToken = `${input.ownerRef}:dispatch:${input.dispatchEpoch}`;
        coordinatorHostHeartbeat({ phase: 'host-dispatch-accepted', dispatchEpoch: input.dispatchEpoch });
        const result = await options.client.runBounded({
          tenantId: input.tenantId,
          ownerToken,
          envelope: input.envelope,
          engine: options.engine,
          deadlineAt: now() + invocationTimeoutMs,
          signal,
          ...(input.priorReceiptRefs === undefined ? {} : { priorReceiptRefs: input.priorReceiptRefs }),
          ...(options.bounds === undefined ? {} : { bounds: options.bounds })
        });
        const summary = result.status === 'rejected'
          ? summaryFromRejection(input, result)
          : summaryFromReceipt(result.receipt);
        coordinatorHostHeartbeat({ phase: 'host-dispatch-committed', dispatchEpoch: input.dispatchEpoch, outcome: summary.outcome });
        return summary;
      })();
      inFlight.set(deliveryKey, execution);
      try {
        return await execution;
      } finally {
        if (inFlight.get(deliveryKey) === execution) inFlight.delete(deliveryKey);
      }
    }
  };
}
