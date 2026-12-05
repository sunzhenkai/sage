import {
  DEFAULT_DEEPSEEK_BASE_URL,
  createDeepSeekWebTools,
  probeDeepSeekTools,
  type DeepSeekProbeResult,
  type DeepSeekWebToolsConfig,
} from '@harnix/tools-web';

export const WEB_TOOLS_CAPABILITY_REF = 'capability://web-tools/v1' as const;

export interface WebCapabilityToolBinding {
  readonly name: string;
  readonly capabilityRef: typeof WEB_TOOLS_CAPABILITY_REF;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  execute(rawInput: unknown, signal: AbortSignal): Promise<{ readonly content: string; readonly isError: boolean }>;
}

export function createWebCapabilityTools(config: {
  readonly apiKey: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly fetchFn?: typeof fetch;
}): readonly WebCapabilityToolBinding[] {
  const dsConfig: DeepSeekWebToolsConfig = {
    apiKey: config.apiKey,
    ...(config.baseUrl ? { baseUrl: config.baseUrl } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.fetchFn ? { fetchFn: config.fetchFn } : {}),
  };
  const tools = createDeepSeekWebTools(dsConfig);
  return tools.map((tool) => ({
    name: tool.name,
    capabilityRef: WEB_TOOLS_CAPABILITY_REF,
    description: tool.description,
    parameters: tool.parameters,
    execute: async (rawInput: unknown, signal: AbortSignal) => {
      const args = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
        ? (rawInput as Record<string, unknown>)
        : {};
      const res = await tool.execute(args, { runId: 'web-tools', signal });
      return {
        content: typeof res.content === 'string' ? res.content : JSON.stringify(res.content),
        isError: res.isError === true,
      };
    },
  }));
}

export { DEFAULT_DEEPSEEK_BASE_URL, probeDeepSeekTools };
export type { DeepSeekProbeResult, DeepSeekWebToolsConfig };
