import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { bundleWorkflowCode, NativeConnection, Worker, type WorkerStatus } from '@temporalio/worker';
import { ChatStore } from '@sage/chat-domain';
import {
  CHAT_SLICE_SYSTEM_PROMPT,
  createLivePackageAgentClient,
  createLocalKernelComposition,
  createWebCapabilityTools,
  PACKAGE_RUN_SYSTEM_PROMPT,
  WEB_TOOLS_CAPABILITY_REF,
  type HarnixSettings,
  type HarnessKind,
  type HarnessPermissionMode,
  type LiveProviderProgressObserver,
  type LiveProviderRoute,
  type LiveProviderToolExecutor,
  type LiveProviderToolSpec
} from '@sage/local-runtime';
import {
  createNetProbeCapabilityTools,
  createSshInspectCapabilityTools,
  NET_PROBE_ALLOWLIST_ENV,
  NET_PROBE_CAPABILITY_REF,
  SSH_INSPECT_CAPABILITY_REF,
  type RuntimeToolBinding,
} from '@sage/tool-runtime';
import { createLocalSecretBackendFromEnv } from '@sage/secret-vault';
import { LegacyAgentRunSpecV1Adapter, parseAgentExecutionFeatureConfig, selectAgentExecutionMode, type AgentExecutionMode, type AgentLifecycleOwner, type LegacyAdapterResult } from '@sage/agent-client';
import { PostgresAgentAuthorityStore, PostgresAgentStateAdapter } from '@sage/agent-state-postgres';
import { PostgresTaskStore } from '@sage/task-store-postgres';
import { TASK_NAMESPACE, TASK_QUEUE, type TaskInputRef } from '@sage/task-domain';
import { createAgentTaskActivities, type TaskSliceInputResolver } from './activities.js';
import { startTaskKernelExecution, type TaskCanonicalCompatibilityOptions } from './task-compatibility.js';
import { createScheduleDispatcher, readScheduleDispatcherConfig, type ScheduleDispatcherRuntime } from './schedule-runtime.js';

export interface WorkerRuntimeConfig {
  readonly deploymentMode: 'local';
  readonly executionMode: AgentExecutionMode;
  readonly lifecycleOwner: AgentLifecycleOwner;
  readonly executionModeAudit: ReturnType<typeof selectAgentExecutionMode>['audit'];
  readonly tenantId: string;
  readonly postgresUrl: string;
  readonly temporalAddress: string;
  readonly taskQueue: string;
  readonly maxConcurrentActivities?: number;
  readonly host: string;
  readonly port: number;
}

const env = (name: string, fallback?: string): string => {
  const raw = process.env[name]?.trim();
  const value = raw && raw.length > 0 ? raw : fallback;
  if (!value) throw new Error(`MISSING_RUNTIME_CONFIG:${name}`);
  return value;
};

function readOptionalPositiveInt(name: string): number | undefined {
  const raw = process.env[name]?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error(`INVALID_RUNTIME_CONFIG:${name}: must be a positive integer`);
  }
  return parsed;
}

export function readWorkerRuntimeConfig(): WorkerRuntimeConfig {
  if (process.env.SAGE_DEPLOYMENT_MODE !== 'local') throw new Error('LOCAL_RUNTIME_REQUIRES_SAGE_DEPLOYMENT_MODE_LOCAL');
  const featureConfig = parseAgentExecutionFeatureConfig();
  const modeDecision = selectAgentExecutionMode({ config: featureConfig, tenantId: env('SAGE_TENANT_ID', 'tenant-local'), workload: 'durable-task' });
  const executionMode = modeDecision.mode;
  const maxConcurrentActivities = readOptionalPositiveInt('SAGE_MAX_CONCURRENT_ACTIVITIES');
  return {
    deploymentMode: 'local', executionMode, lifecycleOwner: modeDecision.lifecycleOwner, executionModeAudit: modeDecision.audit, tenantId: env('SAGE_TENANT_ID', 'tenant-local'),
    postgresUrl: env('SAGE_POSTGRES_URL', 'postgres://sage:sage-local-only@127.0.0.1:15432/sage'),
    temporalAddress: env('SAGE_TEMPORAL_ADDRESS', '127.0.0.1:17233'),
    taskQueue: env('SAGE_TASK_QUEUE', TASK_QUEUE),
    ...(maxConcurrentActivities === undefined ? {} : { maxConcurrentActivities }),
    host: env('SAGE_HEALTH_HOST', '0.0.0.0'), port: Number(env('SAGE_HEALTH_PORT', '9611'))
  };
}

async function migrateStores(connectionString: string, chat: ChatStore, tasks: PostgresTaskStore): Promise<void> {
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 2_000 });
  const client = await pool.connect();
  const agentState = new PostgresAgentStateAdapter({ connectionString, connectionTimeoutMillis: 2_000 });
  try {
    await client.query('SELECT pg_advisory_lock(845231001)');
    await chat.migrate();
    await tasks.migrate();
    await agentState.migrate();
  } finally {
    await client.query('SELECT pg_advisory_unlock(845231001)').catch(() => undefined);
    client.release();
    await pool.end();
    await agentState.close().catch(() => undefined);
  }
}

export function workerPollersReady(status: Pick<WorkerStatus, 'runState' | 'workflowPollerState' | 'activityPollerState'>): boolean {
  return status.runState === 'RUNNING' && status.workflowPollerState === 'POLLING' && status.activityPollerState === 'POLLING';
}

export class ChatTaskInputResolver implements TaskSliceInputResolver {
  constructor(private readonly chat: ChatStore) {}

  async resolve(inputRef: TaskInputRef, tenantId: string): Promise<string> {
    const match = /^task-input:\/\/chat\/([^/]+)\/([^/]+)$/.exec(inputRef);
    if (!match) throw new Error('TASK_INPUT_REF_UNSUPPORTED');
    const refTenant = decodeURIComponent(match[1]!);
    const messageId = decodeURIComponent(match[2]!);
    if (refTenant !== tenantId) throw new Error('TASK_INPUT_REF_TENANT_MISMATCH');
    const message = await this.chat.getMessage(tenantId, messageId);
    if (!message || message.role !== 'user') throw new Error('TASK_INPUT_REF_NOT_FOUND');
    return message.parts.map((part) => part.kind === 'text' ? part.text : `[Artifact ${part.artifact.artifactRef}]`).join('\n');
  }
}

/** 包运行输入 resolver：读取物化的 task_package_input 记录，缺行返回稳定错误且不回退其他输入源。 */
export class PackageTaskInputResolver implements TaskSliceInputResolver {
  constructor(private readonly tasks: Pick<PostgresTaskStore, 'getPackageInput'>) {}

  async resolve(inputRef: TaskInputRef, tenantId: string): Promise<string> {
    const match = /^task-input:\/\/package\/([^/]+)\/([^/]+)$/.exec(inputRef);
    if (!match) throw new Error('TASK_INPUT_REF_UNSUPPORTED');
    const refTenant = decodeURIComponent(match[1]!);
    const taskId = decodeURIComponent(match[2]!);
    if (refTenant !== tenantId) throw new Error('TASK_INPUT_REF_TENANT_MISMATCH');
    const record = await this.tasks.getPackageInput(tenantId, taskId);
    if (record === undefined) throw new Error('TASK_PACKAGE_INPUT_NOT_FOUND');
    return record.assembledInput;
  }
}

/** 独立一次性任务输入 resolver：读取 task_standalone_inputs 表的 prompt。 */
export class StandaloneTaskInputResolver implements TaskSliceInputResolver {
  constructor(private readonly tasks: Pick<PostgresTaskStore, 'getStandaloneTaskInput'>) {}

  async resolve(inputRef: TaskInputRef, tenantId: string): Promise<string> {
    const match = /^task-input:\/\/standalone\/([^/]+)\/([^/]+)$/.exec(inputRef);
    if (!match) throw new Error('TASK_INPUT_REF_UNSUPPORTED');
    const refTenant = decodeURIComponent(match[1]!);
    const taskId = decodeURIComponent(match[2]!);
    if (refTenant !== tenantId) throw new Error('TASK_INPUT_REF_TENANT_MISMATCH');
    const record = await this.tasks.getStandaloneTaskInput(tenantId, taskId);
    if (record === undefined) throw new Error('TASK_STANDALONE_INPUT_NOT_FOUND');
    return record.prompt;
  }
}

/** 按 scheme 分发的组合 resolver：chat 路径不动，package 路径新增。 */
export class CompositeTaskInputResolver implements TaskSliceInputResolver {
  constructor(private readonly resolvers: ReadonlyArray<{ readonly scheme: string; readonly resolver: TaskSliceInputResolver }>) {}

  async resolve(inputRef: TaskInputRef, tenantId: string): Promise<string> {
    const scheme = inputRef.match(/^task-input:\/\/([a-z]+)\//)?.[1];
    const entry = scheme === undefined ? undefined : this.resolvers.find((item) => item.scheme === scheme);
    if (entry === undefined) throw new Error('TASK_INPUT_REF_UNSUPPORTED');
    return entry.resolver.resolve(inputRef, tenantId);
  }
}

function json(statusCode: number, body: Record<string, unknown>): { statusCode: number; body: string } {
  return { statusCode, body: JSON.stringify(body) };
}

export interface WorkerRuntime {
  readonly config: WorkerRuntimeConfig;
  readonly worker: Worker;
  readonly server: Server;
  readonly running: Promise<void>;
  readonly close: () => Promise<void>;
}

export async function createWorkerRuntime(config = readWorkerRuntimeConfig()): Promise<WorkerRuntime> {
  // 凭据密封主密钥是必选配置：缺失或非法（非 base64 的 32 字节）直接拒绝启动；执行边界解密没有绕过路径。
  const secretBackend = createLocalSecretBackendFromEnv();
  if (secretBackend === undefined) {
    throw new Error('LOCAL_RUNTIME_REQUIRES_SAGE_SECRET_MASTER_KEY: set SAGE_SECRET_MASTER_KEY to base64 of 32 bytes (e.g. openssl rand -base64 32), shared by agent-api and agent-worker; credential sealing has no plaintext fallback');
  }
  const chat = new ChatStore({ connectionString: config.postgresUrl, connectionTimeoutMillis: 2_000 });
  const tasks = new PostgresTaskStore({ connectionString: config.postgresUrl });
  let native: NativeConnection | undefined;
  let worker: Worker | undefined;
  let running: Promise<void> | undefined;
  let stopping = false;
  try {
    await migrateStores(config.postgresUrl, chat, tasks);
    const workflowBundle = await bundleWorkflowCode({

      workflowsPath: fileURLToPath(new URL('../../../packages/temporal-workflows/src/workflows.ts', import.meta.url))
    });
    // Kernel 与 Live 包共用 Postgres event authority，避免 API 读库却写内存。
    const durableEvents = new PostgresAgentAuthorityStore({ connectionString: config.postgresUrl });
    const kernelComposition = config.executionMode === 'kernel' ? createLocalKernelComposition({ events: durableEvents }) : undefined;
    const canonicalAdapter = kernelComposition === undefined ? undefined : new LegacyAgentRunSpecV1Adapter({ specs: kernelComposition.specs });
    const canonicalCompatibility: TaskCanonicalCompatibilityOptions | undefined = kernelComposition === undefined || canonicalAdapter === undefined ? undefined : {
      lifecycleOwner: config.lifecycleOwner,
      enabled: config.lifecycleOwner === 'canonical',
      adapter: canonicalAdapter,
      trustedContext: (input) => ({
        legacySource: 'task-v1', adapterBuild: 'local-worker-kernel-v1', tenantId: input.tenantId,
        principalRef: 'principal://worker', taskId: input.taskId,
        attemptId: input.identity.attemptId, invocationId: input.identity.invocationId, specRef: input.identity.specRef,
        goalRef: `artifact://task-input/${encodeURIComponent(input.taskId)}`,
        releaseRef: 'release://local/worker-kernel', releaseDigest: `sha256:${'2'.repeat(64)}`, engineId: kernelComposition.engine.engineId,
        allowedSkillRefs: [], allowedCapabilities: ['events'] as const, modelRouteRef: 'model://local/deterministic',
        contextPlanRef: 'context://local/empty', capabilityGrantRef: 'grant://local/events', executionPolicyRef: 'policy://local/bounded',
        boundsRef: 'bounds://local/default', governanceRef: 'governance://local/default', admittedAt: new Date().toISOString()
      }),
      execute: (mapped: Extract<LegacyAdapterResult, { readonly status: 'mapped' }>, context) => startTaskKernelExecution({
        client: kernelComposition.kernelClient, eventStore: kernelComposition.events, tenantId: mapped.spec.tenantId,
        ownerToken: `worker:${mapped.spec.taskId}`, envelope: mapped.envelope, engine: kernelComposition.engine,
        ...(context?.deadlineAt === undefined ? {} : { deadlineAt: context.deadlineAt }),
        ...(context?.signal === undefined ? {} : { signal: context.signal })
      })
    };
    native = await NativeConnection.connect({ address: config.temporalAddress });
    const secretBackendMode = secretBackend.describe().mode;
    const netProbeBindings = createNetProbeCapabilityTools({
      allowlistRaw: process.env[NET_PROBE_ALLOWLIST_ENV],
      resolveRules: async () => {
        const rows = await tasks.listNetProbeRules(config.tenantId);
        return rows.filter((row) => row.enabled).map((row) => ({ hostname: row.pattern, ports: row.ports }));
      },
    });
    const sshInspectBindings = createSshInspectCapabilityTools({
      targetProvider: {
        listTargets: () => tasks.listSshTargets(config.tenantId),
        getTarget: (alias) => tasks.getSshTarget(config.tenantId, alias),
        openPrivateKey: async (alias) => {
          const sealed = await tasks.getSshCredential(config.tenantId, alias);
          if (sealed === undefined) return undefined;
          try {
            return secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
          } catch {
            return undefined;
          }
        },
      },
    });
    const webToolsApiKey = process.env.SAGE_WEB_TOOLS_API_KEY ?? process.env.DEEPSEEK_API_KEY ?? '';
    const webToolsBindings = webToolsApiKey
      ? createWebCapabilityTools({
          apiKey: webToolsApiKey,
          ...(process.env.SAGE_WEB_TOOLS_BASE_URL ? { baseUrl: process.env.SAGE_WEB_TOOLS_BASE_URL } : {}),
        })
      : [];
    const resolveCapabilityBundle = (capabilityRefs?: readonly string[]): { readonly tools: readonly LiveProviderToolSpec[]; readonly executeTool: LiveProviderToolExecutor } | undefined => {
      if (capabilityRefs === undefined || capabilityRefs.length === 0) return undefined;
      const selected: RuntimeToolBinding[] = [];
      if (capabilityRefs.includes(NET_PROBE_CAPABILITY_REF)) selected.push(...netProbeBindings);
      if (capabilityRefs.includes(SSH_INSPECT_CAPABILITY_REF)) selected.push(...sshInspectBindings);
      if (capabilityRefs.includes(WEB_TOOLS_CAPABILITY_REF) && webToolsBindings.length > 0) {
        selected.push(...(webToolsBindings as unknown as RuntimeToolBinding[]));
      }
      if (selected.length === 0) return undefined;
      const byName = new Map<string, RuntimeToolBinding>(selected.map((tool) => [tool.name, tool]));
      const tools: LiveProviderToolSpec[] = selected.map((tool) => ({
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters
      }));
      const executeTool: LiveProviderToolExecutor = async (call, signal) => {
        const binding = byName.get(call.name);
        if (binding === undefined) {
          return { content: JSON.stringify({ ok: false, errorCode: 'TOOL_NOT_GRANTED', message: `Tool '${call.name}' is not granted` }), isError: true };
        }
        return binding.execute(call.arguments, signal);
      };
      return { tools, executeTool };
    };
    worker = await Worker.create({
      connection: native, namespace: TASK_NAMESPACE, taskQueue: config.taskQueue, workflowBundle,
      ...(config.maxConcurrentActivities === undefined ? {} : { maxConcurrentActivityTaskExecutions: config.maxConcurrentActivities }),
      activities: createAgentTaskActivities({
        settingsStore: tasks,
        providerConnections: tasks,
        secretBackend,
        hasRuntimeTools: (capabilityRefs) =>
          capabilityRefs.includes(NET_PROBE_CAPABILITY_REF) ||
          capabilityRefs.includes(SSH_INSPECT_CAPABILITY_REF) ||
          (capabilityRefs.includes(WEB_TOOLS_CAPABILITY_REF) && webToolsBindings.length > 0),
        liveClientFactory: (
          route: LiveProviderRoute | undefined,
          mode: 'package' | 'chat',
          maxOutputTokens?: number,
          capabilityRefs?: readonly string[],
          onProgress?: LiveProviderProgressObserver,
          validateFinalOutput?: (text: string) => string | undefined,
          harnixOptions?: {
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
        ) => {
          const capBundle = mode === 'package' ? resolveCapabilityBundle(capabilityRefs) : undefined;
          const extra = harnixOptions?.extraTools ?? [];
          let mergedTools: readonly LiveProviderToolSpec[] | undefined = capBundle?.tools;
          let mergedExecute: LiveProviderToolExecutor | undefined = capBundle?.executeTool;
          if (extra.length > 0) {
            const extraByName = new Map(extra.map((t) => [t.name, t]));
            const extraSpecs: LiveProviderToolSpec[] = extra.map((t) => ({
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            }));
            mergedTools = [...(capBundle?.tools ?? []), ...extraSpecs];
            mergedExecute = async (call, signal) => {
              const extraTool = extraByName.get(call.name);
              if (extraTool !== undefined) return extraTool.execute(call.arguments, signal);
              if (capBundle !== undefined) return capBundle.executeTool(call, signal);
              return { content: JSON.stringify({ ok: false, errorCode: 'TOOL_NOT_GRANTED', message: `Tool '${call.name}' is not granted` }), isError: true };
            };
          }
          const baseSystemPrompt = mode === 'package' ? PACKAGE_RUN_SYSTEM_PROMPT : CHAT_SLICE_SYSTEM_PROMPT;
          const systemPrompt = harnixOptions?.systemPromptSuffix
            ? `${baseSystemPrompt}\n\n${harnixOptions.systemPromptSuffix}`
            : baseSystemPrompt;
          return createLivePackageAgentClient({
            ...(route === undefined ? {} : { route }),
            systemPrompt,
            ...(harnixOptions?.kind === undefined ? {} : { kind: harnixOptions.kind }),
            ...(harnixOptions?.settings === undefined ? {} : { settings: harnixOptions.settings }),
            ...(harnixOptions?.acpAgentId === undefined ? {} : { acpAgentId: harnixOptions.acpAgentId }),
            ...(harnixOptions?.cwd === undefined ? {} : { cwd: harnixOptions.cwd }),
            ...(harnixOptions?.acpEnv === undefined ? {} : { acpEnv: harnixOptions.acpEnv }),
            ...(harnixOptions?.mcpServers === undefined ? {} : { mcpServers: harnixOptions.mcpServers }),
            ...(harnixOptions?.permissionModeOverride === undefined ? {} : { permissionModeOverride: harnixOptions.permissionModeOverride }),
            ...(harnixOptions?.allowPreparedSkills === undefined ? {} : { allowPreparedSkills: harnixOptions.allowPreparedSkills }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
            ...(mergedTools === undefined ? {} : { tools: mergedTools }),
            ...(mergedExecute === undefined ? {} : { executeTool: mergedExecute }),
            ...(onProgress === undefined ? {} : { onProgress }),
            ...(validateFinalOutput === undefined ? {} : { validateFinalOutput })
          });
        },
        ...(canonicalCompatibility === undefined ? {} : { canonicalCompatibility }),
        store: tasks, projectionStore: tasks, outputStore: tasks, inputResolver: new CompositeTaskInputResolver([
          { scheme: 'chat', resolver: new ChatTaskInputResolver(chat) },
          { scheme: 'package', resolver: new PackageTaskInputResolver(tasks) },
          { scheme: 'standalone', resolver: new StandaloneTaskInputResolver(tasks) }
        ]),
        packageInputReader: tasks,
        standaloneInputReader: tasks,
        vaultSecrets: tasks,
        runtimeSkills: tasks,
        mcpServers: tasks,
        notifications: tasks,
        // Live 包路径旁路写 canonical_agent_events，供 run-logs API 查询（G-O1）。
        runLogEvents: durableEvents
      }),
      buildId: env('SAGE_WORKER_BUILD_ID', 'sage-local-worker-v1')
    });
    // dispatcher worker（SAGE_SCHEDULE_DISPATCH_ENABLED=1 启用），复用同一 Temporal 连接与任务存储。
    const dispatcherConfig = readScheduleDispatcherConfig(process.env, { tenantId: config.tenantId, postgresUrl: config.postgresUrl, temporalAddress: config.temporalAddress });
    let dispatcher: ScheduleDispatcherRuntime | undefined;
    if (dispatcherConfig.enabled) {
      dispatcher = await createScheduleDispatcher(dispatcherConfig, tasks, native, secretBackend);
      process.stdout.write(`[schedule-dispatcher] enabled queue=sage-schedule-dispatcher-v1 api=${dispatcherConfig.apiBaseUrl}\n`);
    }
    const subject = worker;
    const server = createServer((request, response) => {
      let path = '/';
      try {
        path = new URL(request.url ?? '/', 'http://localhost').pathname;
      } catch {
        response.statusCode = 400;
        response.end('bad request');
        return;
      }
      const send = (result: { statusCode: number; body: string }): void => {
        response.statusCode = result.statusCode;
        response.setHeader('content-type', 'application/json; charset=utf-8');
        response.end(result.body);
      };
      if (path === '/livez') return send(json(stopping ? 503 : 200, { status: stopping ? 'stopping' : 'alive' }));
      if (path !== '/readyz') { response.statusCode = 404; response.end(); return; }
      if (stopping) return send(json(503, { status: 'not_ready', reason: 'shutting_down', secretBackend: { mode: secretBackendMode } }));
      const status = subject.getStatus();
      const dispatcherStatus = dispatcher?.worker.getStatus();
      const dispatcherReady = dispatcher === undefined || (dispatcherStatus !== undefined && dispatcher.ready(dispatcherStatus));
      if (!workerPollersReady(status) || !dispatcherReady) {
        return send(json(503, { status: 'not_ready', worker: { runState: status.runState, workflowPollerState: status.workflowPollerState, activityPollerState: status.activityPollerState }, ...(dispatcher === undefined ? {} : { dispatcher: { runState: dispatcherStatus!.runState, workflowPollerState: dispatcherStatus!.workflowPollerState, activityPollerState: dispatcherStatus!.activityPollerState } }), secretBackend: { mode: secretBackendMode } }));
      }
      void Promise.all([chat.getSession(config.tenantId, 'health-sentinel'), tasks.listTaskViews(config.tenantId, { limit: 1 })])
        .then(() => send(json(200, { status: 'ready', namespace: TASK_NAMESPACE, taskQueue: config.taskQueue, ...(config.maxConcurrentActivities === undefined ? {} : { maxConcurrentActivities: config.maxConcurrentActivities }), secretBackend: { mode: secretBackendMode }, worker: { runState: status.runState, workflowPollerState: status.workflowPollerState, activityPollerState: status.activityPollerState } })))
        .catch(() => send(json(503, { status: 'not_ready', dependencies: ['postgres'], secretBackend: { mode: secretBackendMode } })));
    });
    const runningPromise = subject.run();
    running = runningPromise;
    const close = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      subject.shutdown();
      dispatcher?.shutdown();
      await running?.catch(() => undefined);
      await Promise.allSettled([chat.close(), tasks.close()]);
      await native?.close();
    };
    return { config, worker: subject, server, running: runningPromise, close };
  } catch (cause) {
    worker?.shutdown();
    await running?.catch(() => undefined);
    await Promise.allSettled([chat.close(), tasks.close()]);
    await native?.close();
    throw cause;
  }
}

export async function startWorkerRuntime(): Promise<void> {
  const runtime = await createWorkerRuntime();
  let closing: Promise<void> | undefined;
  const shutdown = (): void => { closing ??= runtime.close(); void closing.then(() => process.exit(0)); };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  await new Promise<void>((resolveListen, reject) => {
    runtime.server.once('error', reject);
    runtime.server.listen(runtime.config.port, runtime.config.host, () => resolveListen());
  });
  runtime.running.catch((cause) => { process.stderr.write(`agent-worker stopped: ${cause instanceof Error ? cause.message : String(cause)}\n`); shutdown(); });
  process.stdout.write(`agent-worker health listening on ${runtime.config.host}:${runtime.config.port}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) void startWorkerRuntime();
