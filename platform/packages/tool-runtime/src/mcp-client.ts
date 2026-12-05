import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { RuntimeToolBinding, RuntimeToolExecutionResult } from './net-probe.js';
import type { SecretScrubber } from './secret-scrubber.js';
import { authorizeOutboundTarget, type OutboundUrlPolicyOptions } from './ssrf-policy.js';

export const RUNTIME_MCP_CAPABILITY_REF = 'capability://runtime-mcp/v1' as const;

export type OutboundMcpTransportKind = 'streamable-http' | 'sse' | 'stdio';

export interface OutboundMcpServerConfig {
  readonly id: string;
  readonly name: string;
  readonly transport: OutboundMcpTransportKind;
  readonly endpointUrl?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly headers?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly toolAllowlist?: readonly string[];
  readonly toolDenylist?: readonly string[];
  readonly timeoutMs?: number;
}

export interface McpDiscoveredTool {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: Readonly<Record<string, unknown>>;
}

export interface McpClientConnection {
  readonly tools: readonly McpDiscoveredTool[];
  readonly bindings: readonly RuntimeToolBinding[];
  close(): Promise<void>;
}

export interface McpClientLike {
  listTools(): Promise<{ readonly tools: ReadonlyArray<{ readonly name: string; readonly description?: string; readonly inputSchema?: Record<string, unknown> }> }>;
  callTool(input: { readonly name: string; readonly arguments?: Record<string, unknown> }, resultSchema?: unknown, options?: { readonly timeout?: number; readonly signal?: AbortSignal }): Promise<{ readonly content?: readonly unknown[]; readonly isError?: boolean; readonly structuredContent?: unknown }>;
  close(): Promise<void>;
}

export interface ConnectOutboundMcpOptions {
  readonly urlPolicy: OutboundUrlPolicyOptions;
  readonly scrubber?: SecretScrubber;
  readonly clientFactory?: (config: OutboundMcpServerConfig) => Promise<McpClientLike>;
}

export function filterMcpTools(
  tools: readonly McpDiscoveredTool[],
  allowlist?: readonly string[],
  denylist?: readonly string[]
): readonly McpDiscoveredTool[] {
  const allowSet = allowlist && allowlist.length > 0 ? new Set(allowlist) : undefined;
  const denySet = denylist && denylist.length > 0 ? new Set(denylist) : undefined;
  return tools.filter((tool) => {
    if (allowSet && !allowSet.has(tool.name)) return false;
    if (denySet && denySet.has(tool.name)) return false;
    return true;
  });
}

export function formatAcpMcpServerEntry(config: OutboundMcpServerConfig): Record<string, unknown> {
  if (config.transport === 'stdio') {
    return {
      name: config.id,
      command: config.command ?? '',
      args: [...(config.args ?? [])],
      env: Object.entries(config.env ?? {}).map(([name, value]) => ({ name, value })),
    };
  }
  return {
    type: config.transport === 'sse' ? 'sse' : 'http',
    name: config.id,
    url: config.endpointUrl ?? '',
    headers: Object.entries(config.headers ?? {}).map(([name, value]) => ({ name, value })),
  };
}

function sanitizeToolPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function extractCallToolText(res: { readonly content?: readonly unknown[]; readonly structuredContent?: unknown }): string {
  if (Array.isArray(res.content) && res.content.length > 0) {
    const parts = res.content.map((item) => {
      if (item && typeof item === 'object' && 'text' in item && typeof (item as { text: unknown }).text === 'string') {
        return (item as { text: string }).text;
      }
      return JSON.stringify(item);
    });
    return parts.join('\n');
  }
  if (res.structuredContent !== undefined) return JSON.stringify(res.structuredContent);
  return '';
}

async function defaultClientFactory(config: OutboundMcpServerConfig): Promise<McpClientLike> {
  const client = new Client({ name: 'sage-mcp-client', version: '1.0.0' }, { capabilities: {} });
  if (config.transport === 'stdio') {
    if (!config.command) throw new Error('MCP_STDIO_COMMAND_MISSING');
    const transport = new StdioClientTransport({
      command: config.command,
      args: [...(config.args ?? [])],
      ...(config.env ? { env: { ...config.env } } : {}),
      stderr: 'pipe',
    });
    await client.connect(transport as Parameters<Client['connect']>[0]);
    return client as unknown as McpClientLike;
  }
  if (!config.endpointUrl) throw new Error('MCP_ENDPOINT_URL_MISSING');
  const url = new URL(config.endpointUrl);
  const requestInit: RequestInit = config.headers && Object.keys(config.headers).length > 0
    ? { headers: { ...config.headers } }
    : {};
  const transport =
    config.transport === 'sse'
      ? new SSEClientTransport(url, { requestInit })
      : new StreamableHTTPClientTransport(url, { requestInit });
  await client.connect(transport as Parameters<Client['connect']>[0]);
  return client as unknown as McpClientLike;
}

export async function connectOutboundMcpServer(
  config: OutboundMcpServerConfig,
  options: ConnectOutboundMcpOptions
): Promise<McpClientConnection> {
  if (config.transport === 'streamable-http' || config.transport === 'sse') {
    if (!config.endpointUrl) throw new Error('MCP_ENDPOINT_URL_MISSING');
    await authorizeOutboundTarget(config.endpointUrl, options.urlPolicy);
  }

  const client = options.clientFactory
    ? await options.clientFactory(config)
    : await defaultClientFactory(config);

  try {
    const listed = await client.listTools();
    const discovered: McpDiscoveredTool[] = (listed.tools ?? []).map((tool) => ({
      name: tool.name,
      ...(tool.description ? { description: tool.description } : {}),
      ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
    }));
    const filtered = filterMcpTools(discovered, config.toolAllowlist, config.toolDenylist);
    const timeoutMs = config.timeoutMs ?? 15_000;
    const prefix = `mcp__${sanitizeToolPart(config.id)}__`;

    const bindings: RuntimeToolBinding[] = filtered.map((tool) => ({
      name: `${prefix}${sanitizeToolPart(tool.name)}`,
      capabilityRef: RUNTIME_MCP_CAPABILITY_REF,
      description: tool.description ?? `MCP tool '${tool.name}' on server '${config.name}'`,
      parameters: (tool.inputSchema as Record<string, unknown> | undefined) ?? {
        type: 'object',
        properties: {},
      },
      execute: async (rawInput: unknown, signal: AbortSignal): Promise<RuntimeToolExecutionResult> => {
        const args =
          rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
            ? (rawInput as Record<string, unknown>)
            : {};
        try {
          const res = await client.callTool(
            { name: tool.name, arguments: args },
            undefined,
            { timeout: timeoutMs, signal }
          );
          const rawText = extractCallToolText(res);
          const content = options.scrubber ? options.scrubber.scrub(rawText) : rawText;
          return { content, isError: res.isError === true };
        } catch (cause) {
          const rawErr = cause instanceof Error ? cause.message : 'MCP tool call failed';
          const safeErr = options.scrubber ? options.scrubber.scrub(rawErr) : rawErr;
          return {
            content: JSON.stringify({ ok: false, errorCode: 'MCP_TOOL_CALL_FAILED', message: safeErr }),
            isError: true,
          };
        }
      },
    }));

    return {
      tools: filtered,
      bindings,
      close: () => client.close(),
    };
  } catch (cause) {
    await client.close().catch(() => undefined);
    throw cause;
  }
}

export async function probeOutboundMcpServer(
  config: OutboundMcpServerConfig,
  options: ConnectOutboundMcpOptions
): Promise<{ readonly ok: true; readonly latencyMs: number; readonly tools: readonly McpDiscoveredTool[] }> {
  const startedAt = Date.now();
  const conn = await connectOutboundMcpServer(config, options);
  try {
    return {
      ok: true,
      latencyMs: Math.max(0, Date.now() - startedAt),
      tools: conn.tools,
    };
  } finally {
    await conn.close().catch(() => undefined);
  }
}
