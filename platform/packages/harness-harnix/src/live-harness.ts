import type {
  HarnessCapabilities,
  HarnessPort,
  HarnessTurnRequest,
  HarnessTurnResult,
} from '@sage/agent-contracts';
import {
  AcpHarness,
  createHarness,
  createPermissionHandlerForMode,
  createPolicyPermissionHandler,
  defaultHarnixSettings,
  HarnixError,
  type HarnixSettings,
  type Harness,
  type HarnessDebugListener,
  type HarnessEvent,
  type HarnessEventListener,
  type HarnessKind,
  type HarnessMessage,
  type HarnessPermissionMode,
  type HarnessTool,
} from 'harnix';
import type { HarnixAcpPool } from './acp-pool.js';

/** Ephemeral model route for one Run; never persisted anywhere by this harness. */
export interface LiveProviderRoute {
  readonly adapterKind: 'openai-compatible' | 'anthropic';
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiKey: string;
}

export interface LiveProviderTurnMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

export interface LiveProviderToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: object;
}

export interface LiveProviderToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface LiveProviderToolExecutionResult {
  readonly content: string;
  readonly isError?: boolean;
}

export type LiveProviderToolExecutor = (
  call: LiveProviderToolCall,
  signal: AbortSignal
) => Promise<LiveProviderToolExecutionResult>;

export interface LiveProviderCompletion {
  readonly text: string;
  readonly tokens: number;
  readonly done?: boolean;
  readonly pause?: boolean;
  readonly toolCalls?: readonly LiveProviderToolCall[];
  readonly truncated?: boolean;
}

export type LiveProviderProgressEvent =
  | {
      readonly kind: 'model.completed';
      readonly turn: number;
      readonly modelId: string;
      readonly adapterKind: LiveProviderRoute['adapterKind'] | 'acp';
      readonly tokens: number;
      readonly durationMs: number;
      readonly toolCallCount: number;
      readonly toolNames: readonly string[];
      readonly textPreview?: string;
      readonly outputContractViolation?: string;
      readonly stopReason: 'stop' | 'toolUse' | 'pause' | 'length';
    }
  | {
      readonly kind: 'model.failed';
      readonly turn: number;
      readonly modelId: string;
      readonly adapterKind: LiveProviderRoute['adapterKind'] | 'acp';
      readonly durationMs: number;
      readonly errorMessage: string;
    }
  | {
      readonly kind: 'tool.completed';
      readonly turn: number;
      readonly index: number;
      readonly totalInTurn: number;
      readonly toolCallId: string;
      readonly toolName: string;
      readonly arguments: Record<string, unknown>;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly resultContent: string;
      readonly errorCode?: string;
    };

export type LiveProviderProgressObserver = (event: LiveProviderProgressEvent) => void | Promise<void>;

export type LiveProviderInvoker = (input: {
  readonly route: LiveProviderRoute;
  readonly systemPrompt: string;
  readonly messages: readonly LiveProviderTurnMessage[];
  readonly history?: readonly HarnessMessage[];
  readonly piMessages?: readonly unknown[];
  readonly tools?: readonly LiveProviderToolSpec[];
  readonly maxTokens: number;
  readonly signal: AbortSignal;
}) => Promise<LiveProviderCompletion>;

const SYSTEM_PROMPT = 'You are Sage, a local workspace assistant. Answer the user directly and concisely in the language they use.';

/**
 * 目录（models.dev）的 api 字段按 OpenAI 约定含版本段（…/v1），而 Anthropic 兼容端点
 * 以「baseURL + /v1/messages」寻址：直接透传会产生 …/v1/v1/messages 并稳定 404。
 */
export const anthropicSdkBaseUrl = (baseUrl: string): string => baseUrl.replace(/\/v1\/?$/u, '');

function extractErrorCode(content: string): string | undefined {
  try {
    const parsed = JSON.parse(content) as { readonly errorCode?: unknown } | null;
    if (parsed !== null && typeof parsed === 'object' && typeof parsed.errorCode === 'string') {
      return parsed.errorCode;
    }
  } catch {
    // Non-JSON tool result.
  }
  return undefined;
}

function toHarnessHistory(transcript: readonly LiveProviderTurnMessage[]): HarnessMessage[] {
  return transcript.map((msg): HarnessMessage => ({
    role: msg.role,
    content: msg.text,
  }));
}

function formatOutputContractRepairPrompt(violation: string): string {
  return `Your previous response did not satisfy the required output contract (${violation}). Do NOT invoke any tools (including notification tools); output ONLY a valid JSON object matching the required schema, with no extra commentary.`;
}

export interface HarnixLiveHarnessOptions {
  readonly route?: LiveProviderRoute;
  readonly transcript: readonly LiveProviderTurnMessage[];
  readonly kind?: HarnessKind;
  readonly settings?: HarnixSettings;
  readonly acpAgentId?: string;
  readonly acpPool?: HarnixAcpPool;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly invoker?: LiveProviderInvoker;
  readonly maxOutputTokens?: number;
  readonly systemPrompt?: string;
  readonly turnInput?: boolean;
  readonly tools?: readonly LiveProviderToolSpec[];
  readonly executeTool?: LiveProviderToolExecutor;
  readonly onProgress?: LiveProviderProgressObserver;
  readonly onEvent?: HarnessEventListener;
  readonly onDebug?: HarnessDebugListener;
  readonly validateFinalOutput?: (text: string) => string | undefined;
  readonly toolConcurrency?: number;
  /** 仅 Worker 隔离模式：透传给独立 ACP 进程，不写入持久 settings。 */
  readonly mcpServers?: readonly unknown[];
  readonly acpEnv?: Readonly<Record<string, string>>;
  readonly permissionModeOverride?: HarnessPermissionMode;
  readonly allowPreparedSkills?: boolean;
}

/**
 * Sage HarnessPort adapter backed by `@harnix/*` (`native` / `pi` / `acp`).
 * Supports request-scoped `invoker` test doubles for deterministic unit tests,
 * and delegates real execution to `createHarness().run()`.
 */
export class HarnixLiveHarness implements HarnessPort {
  readonly capabilities: HarnessCapabilities;
  readonly #kind: HarnessKind;
  readonly #settings: HarnixSettings;
  readonly #route?: LiveProviderRoute;
  readonly #acpAgentId?: string;
  readonly #acpPool?: HarnixAcpPool;
  readonly #sessionId?: string;
  readonly #cwd?: string;
  readonly #transcript: readonly LiveProviderTurnMessage[];
  readonly #invoker?: LiveProviderInvoker;
  readonly #maxOutputTokens: number;
  readonly #systemPrompt: string;
  readonly #turnInput: boolean;
  readonly #tools: readonly LiveProviderToolSpec[];
  readonly #executeTool?: LiveProviderToolExecutor;
  readonly #onProgress?: LiveProviderProgressObserver;
  readonly #onEvent?: HarnessEventListener;
  readonly #onDebug?: HarnessDebugListener;
  readonly #validateFinalOutput?: (text: string) => string | undefined;
  readonly #toolConcurrency: number;
  readonly #mcpServers?: readonly unknown[];
  readonly #acpEnv?: Readonly<Record<string, string>>;
  readonly #permissionModeOverride?: HarnessPermissionMode;
  readonly #allowPreparedSkills: boolean;
  #fakeConversation?: HarnessMessage[];
  #repairPrompt?: string | undefined;
  #repairHistory?: readonly HarnessMessage[] | undefined;
  #outputRepairAttempted = false;

  constructor(options: HarnixLiveHarnessOptions) {
    const settings = options.settings ?? defaultHarnixSettings();
    const kind = options.kind ?? settings.defaultKind;
    const tools = options.tools ?? [];
    const hasTools = tools.length > 0 && options.executeTool !== undefined;

    this.#kind = kind;
    this.#settings = settings;
    if (options.route !== undefined) this.#route = options.route;
    if (options.acpAgentId !== undefined) this.#acpAgentId = options.acpAgentId;
    if (options.acpPool !== undefined) this.#acpPool = options.acpPool;
    if (options.sessionId !== undefined) this.#sessionId = options.sessionId;
    if (options.cwd !== undefined) this.#cwd = options.cwd;
    this.#transcript = options.transcript;
    if (options.invoker !== undefined) this.#invoker = options.invoker;
    this.#maxOutputTokens = options.maxOutputTokens ?? 4_096;
    this.#systemPrompt = options.systemPrompt ?? SYSTEM_PROMPT;
    this.#turnInput = options.turnInput ?? false;
    this.#tools = tools;
    this.#toolConcurrency = Math.max(1, options.toolConcurrency ?? 4);
    if (options.executeTool !== undefined) this.#executeTool = options.executeTool;
    if (options.onProgress !== undefined) this.#onProgress = options.onProgress;
    if (options.onEvent !== undefined) this.#onEvent = options.onEvent;
    if (options.onDebug !== undefined) this.#onDebug = options.onDebug;
    if (options.validateFinalOutput !== undefined) this.#validateFinalOutput = options.validateFinalOutput;
    if (options.mcpServers !== undefined) this.#mcpServers = options.mcpServers;
    if (options.acpEnv !== undefined) this.#acpEnv = options.acpEnv;
    if (options.permissionModeOverride !== undefined) this.#permissionModeOverride = options.permissionModeOverride;
    this.#allowPreparedSkills = options.allowPreparedSkills ?? false;

    this.capabilities = {
      harness: `harnix-${kind}`,
      version: '0.1.0',
      supported: hasTools ? ['events', 'cancellation', 'tools'] : ['events', 'cancellation'],
    };
  }

  async #emitProgress(event: LiveProviderProgressEvent): Promise<void> {
    if (this.#onProgress === undefined) return;
    try {
      await this.#onProgress(event);
    } catch {
      // Progress observers must never interrupt model or tool execution.
    }
  }

  async executeTurn(request: HarnessTurnRequest, signal: AbortSignal): Promise<HarnessTurnResult> {
    if (request.skillRefs.length > 0 && !this.#allowPreparedSkills) {
      throw new Error('Harnix live harness does not support skills');
    }

    if (this.#invoker !== undefined) {
      return this.#executeWithFakeInvoker(request, signal);
    }

    return this.#executeWithHarnix(request, signal);
  }

  async #executeWithHarnix(request: HarnessTurnRequest, signal: AbortSignal): Promise<HarnessTurnResult> {
    const startedAt = Date.now();
    const maxTokens = Math.max(1, Math.min(this.#maxOutputTokens, request.remaining.tokens));
    const hasTools = this.#tools.length > 0 && this.#executeTool !== undefined;

    const harnessTools: HarnessTool[] = hasTools
      ? this.#tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          parameters: (tool.parameters ?? { type: 'object' }) as Record<string, unknown>,
          execute: async (args, context) => {
            try {
              const res = await this.#executeTool!(
                { id: `${context.runId}:${tool.name}`, name: tool.name, arguments: args },
                context.signal
              );
              return { content: res.content, isError: res.isError === true };
            } catch (err) {
              return {
                content: JSON.stringify({
                  ok: false,
                  errorCode: 'TOOL_EXECUTION_FAILED',
                  message: err instanceof Error ? err.message : String(err),
                }),
                isError: true,
              };
            }
          },
        }))
      : [];

    let harness: Harness;
    let shouldCloseAfterRun = false;
    let acpEntryPermission: Parameters<typeof createPolicyPermissionHandler>[0] | undefined;

    if (this.#kind === 'acp') {
      if (this.#acpPool !== undefined) {
        const pooled = this.#acpPool.getOrCreate(this.#settings, this.#acpAgentId, this.#cwd);
        harness = pooled.harness;
        acpEntryPermission = {
          ...pooled.entry.permission,
          readonlyOnly: this.#settings.acp.defaults.readonlyOnly,
        };
      } else {
        const id = (this.#acpAgentId ?? this.#settings.acp.defaultAgentId).trim();
        const entry = this.#settings.acp.agents[id];
        if (entry !== undefined) {
          acpEntryPermission = {
            ...entry.permission,
            readonlyOnly:
              this.#permissionModeOverride === 'allow_all'
                ? false
                : this.#permissionModeOverride === 'readonly'
                  ? true
                  : this.#settings.acp.defaults.readonlyOnly,
          };
        }
        if (entry !== undefined && (this.#acpEnv !== undefined || this.#mcpServers !== undefined)) {
          if (!entry.enabled) {
            throw new HarnixError('INVALID_REQUEST', `ACP agent '${id}' is disabled`, { details: { acpAgentId: id } });
          }
          harness = new AcpHarness({
            maxConcurrentSessions: 1,
            agent: {
              command: entry.command,
              args: entry.args,
              envPassthrough: entry.envPassthrough,
              ...(entry.envOverrides ? { envOverrides: entry.envOverrides } : {}),
              ...(this.#acpEnv !== undefined ? { env: this.#acpEnv } : {}),
              ...(this.#cwd !== undefined ? { cwd: this.#cwd } : {}),
              ...(this.#mcpServers !== undefined ? { mcpServers: this.#mcpServers } : {}),
              initTimeoutMs: entry.initTimeoutMs,
              promptTimeoutMs: entry.promptTimeoutMs,
              idleTimeoutMs: entry.idleTimeoutMs,
            },
          });
        } else {
          harness = createHarness({
            kind: 'acp',
            settings: this.#settings,
            ...(this.#acpAgentId !== undefined ? { acpAgentId: this.#acpAgentId } : {}),
            ...(this.#cwd !== undefined ? { cwd: this.#cwd } : {}),
          });
        }
        shouldCloseAfterRun = true;
      }
    } else {
      if (this.#route === undefined) {
        throw new HarnixError('INVALID_REQUEST', `Provider route is required for '${this.#kind}' harness`);
      }
      harness = createHarness({
        kind: this.#kind,
        settings: this.#settings,
        provider: {
          kind: this.#route.adapterKind,
          baseUrl: this.#route.baseUrl,
          apiKey: this.#route.apiKey,
          model: this.#route.modelId,
        },
        ...(harnessTools.length > 0 ? { defaultTools: harnessTools } : {}),
      });
    }

    const isRepairTurn = this.#repairPrompt !== undefined;
    const onPermission = isRepairTurn
      ? createPermissionHandlerForMode('deny_all')
      : this.#kind === 'acp'
        ? this.#permissionModeOverride === 'allow_all'
          ? createPermissionHandlerForMode('allow_all')
          : this.#permissionModeOverride === 'deny_all'
            ? createPermissionHandlerForMode('deny_all')
            : createPolicyPermissionHandler(
                acpEntryPermission ?? {
                  allowRead: true,
                  allowSearch: true,
                  allowFetch: true,
                  allowWrite: false,
                  allowExecute: false,
                  readonlyOnly: true,
                }
              )
        : createPermissionHandlerForMode(this.#permissionModeOverride ?? this.#settings[this.#kind].permissionMode);

    const historyMessages = isRepairTurn
      ? this.#repairHistory
      : this.#turnInput
        ? undefined
        : toHarnessHistory(this.#transcript.slice(0, Math.max(0, this.#transcript.length - 1)));
    const lastTranscriptUser = [...this.#transcript].reverse().find((m) => m.role === 'user')?.text;
    const effectiveInput = this.#repairPrompt ?? (this.#turnInput ? request.input : (lastTranscriptUser ?? request.input));
    this.#repairPrompt = undefined;
    this.#repairHistory = undefined;

    const toolStartTimes = new Map<string, { startedAt: number; name: string; input: unknown }>();
    let toolCompletedCount = 0;
    const toolNamesUsed: string[] = [];

    const handleEvent = async (event: HarnessEvent): Promise<void> => {
      if (this.#onEvent !== undefined) {
        await this.#onEvent(event);
      }
      if (event.type === 'tool.started') {
        toolStartTimes.set(event.toolCallId, {
          startedAt: Date.now(),
          name: event.toolName,
          input: event.input,
        });
        toolNamesUsed.push(event.toolName);
      } else if (event.type === 'tool.completed') {
        toolCompletedCount += 1;
        const meta = toolStartTimes.get(event.toolCallId);
        toolStartTimes.delete(event.toolCallId);
        const ok = event.isError !== true;
        const errorCode = ok ? undefined : extractErrorCode(event.content);
        const args =
          meta?.input !== null && typeof meta?.input === 'object' && !Array.isArray(meta.input)
            ? (meta.input as Record<string, unknown>)
            : {};
        await this.#emitProgress({
          kind: 'tool.completed',
          turn: request.turn,
          index: toolCompletedCount,
          totalInTurn: toolCompletedCount,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          arguments: args,
          ok,
          durationMs: meta === undefined ? 0 : Date.now() - meta.startedAt,
          resultContent: event.content,
          ...(errorCode === undefined ? {} : { errorCode }),
        });
      }
    };

    try {
      const baseLimitsMaxTurns =
        this.#kind === 'acp'
          ? Math.max(1, Math.min(64, request.remaining.toolCalls + 1))
          : Math.max(1, Math.min(this.#settings[this.#kind].maxTurns, Math.max(1, request.remaining.toolCalls + 1)));
      const limitsMaxTurns = isRepairTurn ? Math.min(2, baseLimitsMaxTurns) : baseLimitsMaxTurns;
      const result = await harness.run(
        {
          runId: request.runId,
          ...(this.#sessionId !== undefined ? { sessionId: this.#sessionId } : {}),
          ...(this.#cwd !== undefined ? { cwd: this.#cwd } : {}),
          input: effectiveInput,
          systemPrompt: this.#systemPrompt,
          ...(historyMessages !== undefined && historyMessages.length > 0 ? { history: historyMessages } : {}),
          ...(harnessTools.length > 0 ? { tools: harnessTools } : {}),
          ...(isRepairTurn && this.#kind !== 'acp' && harnessTools.length > 0 ? { toolChoice: 'none' as const } : {}),
          maxTokens,
          limits: {
            maxTurns: limitsMaxTurns,
            maxToolCalls: Math.max(0, request.remaining.toolCalls),
            maxTokens: Math.max(1, request.remaining.tokens),
            ...(this.#kind !== 'acp' ? { timeoutMs: this.#settings[this.#kind].timeoutMs } : {}),
          },
        },
        {
          signal,
          onEvent: handleEvent,
          onPermission,
          ...(this.#onDebug !== undefined ? { onDebug: this.#onDebug } : {}),
        }
      );

      if (result.stopReason === 'cancelled') {
        throw new Error('Harnix execution aborted');
      }
      if (result.stopReason === 'error') {
        throw new Error(`Harnix execution failed (${result.text || 'unknown error'})`);
      }

      const tokens = result.usage.totalTokens ?? (result.usage.inputTokens ?? 0) + (result.usage.outputTokens ?? 0);
      const toolCalls = result.usage.toolCalls ?? toolCompletedCount;
      const modelId = this.#route?.modelId ?? this.#acpAgentId ?? this.#settings.acp.defaultAgentId ?? 'acp';
      const adapterKind = this.#route?.adapterKind ?? 'acp';

      const outputContractViolation =
        this.#validateFinalOutput !== undefined && !this.#outputRepairAttempted && result.stopReason !== 'paused'
          ? this.#validateFinalOutput(result.text)
          : undefined;

      await this.#emitProgress({
        kind: 'model.completed',
        turn: request.turn,
        modelId,
        adapterKind,
        tokens,
        durationMs: Date.now() - startedAt,
        toolCallCount: toolCalls,
        toolNames: toolNamesUsed,
        ...(result.text.length > 0 ? { textPreview: result.text.slice(0, 1_000) } : {}),
        ...(outputContractViolation !== undefined ? { outputContractViolation } : {}),
        stopReason:
          result.stopReason === 'max_tokens'
            ? 'length'
            : result.stopReason === 'paused'
              ? 'pause'
              : 'stop',
      });

      if (outputContractViolation !== undefined) {
        this.#outputRepairAttempted = true;
        const turnMessages: HarnessMessage[] =
          result.messages.length > 0
            ? [...result.messages]
            : [
                { role: 'user', content: effectiveInput },
                { role: 'assistant', content: result.text },
              ];
        if (turnMessages[turnMessages.length - 1]?.role !== 'assistant') {
          turnMessages.push({ role: 'assistant', content: result.text });
        }
        this.#repairHistory = [...(historyMessages ?? []), ...turnMessages];
        this.#repairPrompt = formatOutputContractRepairPrompt(outputContractViolation);
        return { output: result.text, done: false, toolCalls, tokens };
      }

      return {
        output: result.text,
        done: result.stopReason !== 'paused',
        toolCalls,
        tokens,
        ...(result.stopReason === 'paused' ? { pause: true } : {}),
      };
    } catch (cause) {
      const rpcCode = cause instanceof HarnixError && cause.details !== undefined
        ? (cause.details as { readonly rpcCode?: unknown }).rpcCode
        : undefined;
      const rawMsg = cause instanceof Error ? cause.message : String(cause);
      const isAcpAuthError =
        this.#kind === 'acp' &&
        (rpcCode === -32000 || /auth(?:entication)?\s*required|auth readiness probe failed|no model configured|complete onboarding via \/login/i.test(rawMsg));
      const errorMessage = isAcpAuthError && !rawMsg.includes('ACP_AUTH_REQUIRED')
        ? `ACP_AUTH_REQUIRED: ${rawMsg}`
        : rawMsg;
      await this.#emitProgress({
        kind: 'model.failed',
        turn: request.turn,
        modelId: this.#route?.modelId ?? this.#acpAgentId ?? 'acp',
        adapterKind: this.#route?.adapterKind ?? 'acp',
        durationMs: Date.now() - startedAt,
        errorMessage,
      });
      if (isAcpAuthError) {
        throw new Error(errorMessage, { cause });
      }
      throw cause;
    } finally {
      if (shouldCloseAfterRun && harness.close !== undefined) {
        await harness.close().catch(() => undefined);
      }
    }
  }

  async #executeWithFakeInvoker(request: HarnessTurnRequest, signal: AbortSignal): Promise<HarnessTurnResult> {
    if (this.#route === undefined) {
      throw new Error('Route is required when using LiveProviderInvoker');
    }
    const maxTokens = Math.max(1, Math.min(this.#maxOutputTokens, request.remaining.tokens));
    const hasTools = this.#tools.length > 0 && this.#executeTool !== undefined;
    const modelStartedAt = Date.now();

    if (this.#fakeConversation === undefined) {
      this.#fakeConversation = this.#turnInput
        ? [{ role: 'user', content: request.input }]
        : toHarnessHistory(this.#transcript);
    }

    let completion: LiveProviderCompletion;
    try {
      const compatPiMessages = this.#fakeConversation.map((m) =>
        m.role === 'tool'
          ? { role: 'toolResult', toolCallId: m.toolCallId, toolName: m.toolName, content: [{ type: 'text', text: m.content }], isError: m.isError === true }
          : m
      );
      completion = await this.#invoker!({
        route: this.#route,
        systemPrompt: this.#systemPrompt,
        messages: this.#turnInput ? [{ role: 'user', text: request.input }] : this.#transcript,
        history: this.#fakeConversation,
        piMessages: compatPiMessages,
        ...(hasTools ? { tools: this.#tools } : {}),
        maxTokens,
        signal,
      });
    } catch (cause) {
      await this.#emitProgress({
        kind: 'model.failed',
        turn: request.turn,
        modelId: this.#route.modelId,
        adapterKind: this.#route.adapterKind,
        durationMs: Date.now() - modelStartedAt,
        errorMessage: cause instanceof Error ? cause.message : String(cause),
      });
      throw cause;
    }

    const toolCalls = completion.toolCalls ?? [];
    const willRunTools = hasTools && toolCalls.length > 0;
    const outputContractViolation =
      !willRunTools &&
      this.#validateFinalOutput !== undefined &&
      !this.#outputRepairAttempted &&
      completion.pause !== true
        ? this.#validateFinalOutput(completion.text)
        : undefined;
    await this.#emitProgress({
      kind: 'model.completed',
      turn: request.turn,
      modelId: this.#route.modelId,
      adapterKind: this.#route.adapterKind,
      tokens: completion.tokens,
      durationMs: Date.now() - modelStartedAt,
      toolCallCount: toolCalls.length,
      toolNames: toolCalls.map((call) => call.name),
      ...(completion.text.length > 0 ? { textPreview: completion.text.slice(0, 1_000) } : {}),
      ...(outputContractViolation !== undefined ? { outputContractViolation } : {}),
      stopReason: toolCalls.length > 0 ? 'toolUse' : completion.truncated === true ? 'length' : completion.pause === true ? 'pause' : 'stop',
    });

    if (willRunTools) {
      if (toolCalls.length > request.remaining.toolCalls) {
        return { output: completion.text, done: false, toolCalls: toolCalls.length, tokens: completion.tokens };
      }
      this.#fakeConversation.push({ role: 'assistant', content: completion.text, toolCalls });

      const toolMessages = new Array<HarnessMessage>(toolCalls.length);
      let nextIndex = 0;
      const workerCount = Math.min(this.#toolConcurrency, toolCalls.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextIndex < toolCalls.length) {
            const idx = nextIndex;
            nextIndex += 1;
            const call = toolCalls[idx]!;
            if (signal.aborted) throw new Error('Live provider tool execution aborted');
            const toolStartedAt = Date.now();
            let execResult: LiveProviderToolExecutionResult;
            try {
              execResult = await this.#executeTool!(call, signal);
            } catch (cause) {
              execResult = {
                content: JSON.stringify({
                  ok: false,
                  errorCode: 'TOOL_EXECUTION_FAILED',
                  message: cause instanceof Error ? cause.message : 'Tool execution failed',
                }),
                isError: true,
              };
            }
            const errorCode = execResult.isError === true ? extractErrorCode(execResult.content) : undefined;
            await this.#emitProgress({
              kind: 'tool.completed',
              turn: request.turn,
              index: idx + 1,
              totalInTurn: toolCalls.length,
              toolCallId: call.id,
              toolName: call.name,
              arguments: call.arguments,
              ok: execResult.isError !== true,
              durationMs: Date.now() - toolStartedAt,
              resultContent: execResult.content,
              ...(errorCode === undefined ? {} : { errorCode }),
            });
            toolMessages[idx] = {
              role: 'tool',
              toolCallId: call.id,
              toolName: call.name,
              content: execResult.content,
              isError: execResult.isError === true,
            };
          }
        })
      );
      this.#fakeConversation.push(...toolMessages);
      return { output: completion.text, done: false, toolCalls: toolCalls.length, tokens: completion.tokens };
    }

    if (outputContractViolation !== undefined) {
      this.#outputRepairAttempted = true;
      this.#fakeConversation.push({ role: 'assistant', content: completion.text });
      this.#fakeConversation.push({
        role: 'user',
        content: formatOutputContractRepairPrompt(outputContractViolation),
      });
      return { output: completion.text, done: false, toolCalls: 0, tokens: completion.tokens };
    }

    return {
      output: completion.text,
      done: completion.done ?? true,
      toolCalls: 0,
      tokens: completion.tokens,
      ...(completion.pause === true ? { pause: true } : {}),
    };
  }
}

export const LiveProviderHarness = HarnixLiveHarness;

export interface FakeLiveInvokerOptions {
  readonly tokensPerSecond?: number;
}

export const createFakeLiveInvoker = (options: FakeLiveInvokerOptions = {}): LiveProviderInvoker => {
  const tokensPerSecond = options.tokensPerSecond ?? 5_000;
  let turn = 0;
  return async ({ messages, signal }) => {
    turn += 1;
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const input = (lastUser?.text ?? '').trim().slice(0, 2_000);
    if (input.includes('[fail]')) throw new Error('Scripted fake live provider failure');
    const continuation = input.includes('[continue]');
    const requestedTokens = Number(input.match(/\[tokens:(\d+)\]/u)?.[1] ?? 8);
    const output = continuation && turn === 1 ? '[continue] next' : `已收到：${input}`;
    const tokens = Number.isFinite(requestedTokens) && requestedTokens > 0 ? requestedTokens : 8;
    if (input.includes('[pause]')) return { text: output, tokens, done: false, pause: true };
    if (input.includes('[slow]')) {
      const delayMs = (tokens / tokensPerSecond) * 1_000;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, delayMs);
        signal.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('Live provider call aborted')); }, { once: true });
      });
    }
    return { text: output, tokens, ...(continuation && turn === 1 ? { done: false } : {}) };
  };
};
