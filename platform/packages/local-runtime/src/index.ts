import { LocalAgentClient } from '@sage/agent-client';
import {
  HARNESS_KINDS,
  HarnixAcpCapacityError,
  HarnixAcpPool,
  HarnixError,
  HarnixLiveHarness,
  defaultHarnixSettings,
  listHarnessDescriptors,
  normalizeHarnixSettings,
  probeHarness,
  redactAcpAgents,
  validateHarnixSettings,
  WEB_TOOLS_CAPABILITY_REF,
  createWebCapabilityTools,
  probeDeepSeekTools,
  DEFAULT_DEEPSEEK_BASE_URL,
  type AcpAgentEntry,
  type AcpAgentPermissionSettings,
  type AcpHarnessSettings,
  type HarnixSettings,
  type HarnessDescriptor,
  type HarnessHealthCheckDetail,
  type HarnessHealthCheckResult,
  type HarnessKind,
  type HarnessPermissionMode,
  type HarnessProviderCredentials,
  type LiveProviderInvoker,
  type LiveProviderProgressEvent,
  type LiveProviderProgressObserver,
  type LiveProviderRoute,
  type LiveProviderToolCall,
  type LiveProviderToolExecutionResult,
  type LiveProviderToolExecutor,
  type LiveProviderToolSpec,
  type LiveProviderTurnMessage,
  type NativeHarnessSettings,
  type PiHarnessSettings,
  type ProbeHarnessOptions,
  type RedactedAcpAgentEntry,
} from '@sage/harness-harnix';

/**
 * Chat composition for harnix-backed runs. The route and transcript stay
 * request-scoped; this keeps the harnix SDK boundary inside @sage/harness-harnix
 * while the application keeps depending only on LocalAgentClient.
 */
export function createLiveProviderAgentClient(options: {
  readonly route?: LiveProviderRoute;
  readonly transcript: readonly LiveProviderTurnMessage[];
  readonly kind?: HarnessKind;
  readonly settings?: HarnixSettings;
  readonly acpAgentId?: string;
  readonly acpPool?: HarnixAcpPool;
  readonly sessionId?: string;
  readonly cwd?: string;
  readonly invoker?: LiveProviderInvoker;
}): LocalAgentClient {
  return new LocalAgentClient({
    harness: new HarnixLiveHarness({
      transcript: options.transcript,
      ...(options.route === undefined ? {} : { route: options.route }),
      ...(options.kind === undefined ? {} : { kind: options.kind }),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.acpAgentId === undefined ? {} : { acpAgentId: options.acpAgentId }),
      ...(options.acpPool === undefined ? {} : { acpPool: options.acpPool }),
      ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.invoker === undefined ? {} : { invoker: options.invoker }),
    }),
  });
}

/**
 * Package-run composition: the assembled run input (entry prompt + references +
 * user input) becomes the single user message of one provider turn. The route is
 * resolved at the execution boundary from the trusted registry, never persisted.
 */
export const PACKAGE_RUN_SYSTEM_PROMPT = 'You are executing an agent package run. Follow the instructions embedded in the user message exactly and produce the requested output.';

export const CHAT_SLICE_SYSTEM_PROMPT = 'You are Sage, a local workspace assistant. Answer the user directly and concisely in the language they use.';

export function createLivePackageAgentClient(options: {
  readonly route?: LiveProviderRoute;
  readonly kind?: HarnessKind;
  readonly settings?: HarnixSettings;
  readonly acpAgentId?: string;
  readonly cwd?: string;
  readonly mcpServers?: readonly unknown[];
  readonly acpEnv?: Readonly<Record<string, string>>;
  readonly permissionModeOverride?: HarnessPermissionMode;
  readonly allowPreparedSkills?: boolean;
  readonly systemPrompt?: string;
  readonly maxOutputTokens?: number;
  readonly invoker?: LiveProviderInvoker;
  readonly tools?: readonly LiveProviderToolSpec[];
  readonly executeTool?: LiveProviderToolExecutor;
  readonly onProgress?: LiveProviderProgressObserver;
  readonly validateFinalOutput?: (text: string) => string | undefined;
  readonly toolConcurrency?: number;
}): LocalAgentClient {
  return new LocalAgentClient({
    harness: new HarnixLiveHarness({
      ...(options.route === undefined ? {} : { route: options.route }),
      transcript: [],
      turnInput: true,
      systemPrompt: options.systemPrompt ?? PACKAGE_RUN_SYSTEM_PROMPT,
      ...(options.kind === undefined ? {} : { kind: options.kind }),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
      ...(options.acpAgentId === undefined ? {} : { acpAgentId: options.acpAgentId }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.mcpServers === undefined ? {} : { mcpServers: options.mcpServers }),
      ...(options.acpEnv === undefined ? {} : { acpEnv: options.acpEnv }),
      ...(options.permissionModeOverride === undefined ? {} : { permissionModeOverride: options.permissionModeOverride }),
      ...(options.allowPreparedSkills === undefined ? {} : { allowPreparedSkills: options.allowPreparedSkills }),
      ...(options.maxOutputTokens === undefined ? {} : { maxOutputTokens: options.maxOutputTokens }),
      ...(options.invoker === undefined ? {} : { invoker: options.invoker }),
      ...(options.tools === undefined ? {} : { tools: options.tools }),
      ...(options.executeTool === undefined ? {} : { executeTool: options.executeTool }),
      ...(options.onProgress === undefined ? {} : { onProgress: options.onProgress }),
      ...(options.validateFinalOutput === undefined ? {} : { validateFinalOutput: options.validateFinalOutput }),
      ...(options.toolConcurrency === undefined ? {} : { toolConcurrency: options.toolConcurrency }),
    }),
  });
}

export {
  HARNESS_KINDS,
  HarnixAcpCapacityError,
  HarnixAcpPool,
  HarnixError,
  defaultHarnixSettings,
  listHarnessDescriptors,
  normalizeHarnixSettings,
  probeHarness,
  redactAcpAgents,
  validateHarnixSettings,
  WEB_TOOLS_CAPABILITY_REF,
  createWebCapabilityTools,
  probeDeepSeekTools,
  DEFAULT_DEEPSEEK_BASE_URL,
};

export type {
  AcpAgentEntry,
  AcpAgentPermissionSettings,
  AcpHarnessSettings,
  HarnixSettings,
  HarnessDescriptor,
  HarnessHealthCheckDetail,
  HarnessHealthCheckResult,
  HarnessKind,
  HarnessPermissionMode,
  HarnessProviderCredentials,
  LiveProviderInvoker,
  LiveProviderProgressEvent,
  LiveProviderProgressObserver,
  LiveProviderRoute,
  LiveProviderToolCall,
  LiveProviderToolExecutionResult,
  LiveProviderToolExecutor,
  LiveProviderToolSpec,
  LiveProviderTurnMessage,
  NativeHarnessSettings,
  PiHarnessSettings,
  ProbeHarnessOptions,
  RedactedAcpAgentEntry,
};
export * from './kernel.js';
