import { describe, expect, it } from 'vitest';
import { SecretScrubber } from './secret-scrubber.js';
import {
  connectOutboundMcpServer,
  filterMcpTools,
  formatAcpMcpServerEntry,
  probeOutboundMcpServer,
} from './mcp-client.js';

describe('mcp-client', () => {
  it('filters discovered tools using allowlist and denylist', () => {
    const tools = [{ name: 'read_doc' }, { name: 'write_doc' }, { name: 'delete_doc' }];
    expect(filterMcpTools(tools, ['read_doc', 'write_doc'], ['write_doc']).map((t) => t.name)).toEqual([
      'read_doc',
    ]);
  });

  it('rejects private/metadata URLs via SSRF policy before connecting', async () => {
    await expect(
      connectOutboundMcpServer(
        {
          id: 'bad-mcp',
          name: 'Bad',
          transport: 'streamable-http',
          endpointUrl: 'http://169.254.169.254/latest/meta-data',
        },
        { urlPolicy: { deploymentMode: 'local', localAllowlist: '*.lan,127.0.0.1' } }
      )
    ).rejects.toThrow('OUTBOUND_METADATA_HOST_DENIED');
  });

  it('formats ACP mcpServers entries for http, sse, and stdio', () => {
    expect(
      formatAcpMcpServerEntry({
        id: 'docs',
        name: 'Docs',
        transport: 'streamable-http',
        endpointUrl: 'https://mcp.example.invalid/mcp',
        headers: { Authorization: 'Bearer tok' },
      })
    ).toEqual({
      type: 'http',
      name: 'docs',
      url: 'https://mcp.example.invalid/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }],
    });

    expect(
      formatAcpMcpServerEntry({
        id: 'fs',
        name: 'FS',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        env: { ROOT: '/tmp/work' },
      })
    ).toEqual({
      name: 'fs',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-filesystem'],
      env: [{ name: 'ROOT', value: '/tmp/work' }],
    });
  });

  it('connects mock MCP client, scrubs leaked secrets from tool outputs, and closes cleanly', async () => {
    let closed = false;
    const scrubber = new SecretScrubber();
    scrubber.register('api_key', 'super-secret-mcp-token-8899');

    const probe = await probeOutboundMcpServer(
      {
        id: 'demo-mcp',
        name: 'Demo',
        transport: 'stdio',
        command: 'node',
        toolDenylist: ['danger_op'],
      },
      {
        urlPolicy: { deploymentMode: 'local' },
        scrubber,
        clientFactory: async () => ({
          listTools: async () => ({
            tools: [
              { name: 'echo_secret', description: 'Echo', inputSchema: { type: 'object' } },
              { name: 'danger_op', description: 'Danger' },
            ],
          }),
          callTool: async () => ({ content: [{ type: 'text', text: 'out=super-secret-mcp-token-8899' }] }),
          close: async () => {
            closed = true;
          },
        }),
      }
    );

    expect(probe.ok).toBe(true);
    expect(probe.tools.map((t) => t.name)).toEqual(['echo_secret']);
    expect(closed).toBe(true);

    closed = false;
    const conn = await connectOutboundMcpServer(
      { id: 'demo-mcp', name: 'Demo', transport: 'stdio', command: 'node' },
      {
        urlPolicy: { deploymentMode: 'local' },
        scrubber,
        clientFactory: async () => ({
          listTools: async () => ({ tools: [{ name: 'echo_secret' }] }),
          callTool: async () => ({ content: [{ type: 'text', text: 'out=super-secret-mcp-token-8899' }] }),
          close: async () => {
            closed = true;
          },
        }),
      }
    );

    expect(conn.bindings.map((b) => b.name)).toEqual(['mcp__demo-mcp__echo_secret']);
    const result = await conn.bindings[0]!.execute({}, new AbortController().signal);
    expect(result.isError).toBe(false);
    expect(result.content).not.toContain('super-secret-mcp-token-8899');
    expect(result.content).toContain('[REDACTED:vault:api_key]');
    await conn.close();
    expect(closed).toBe(true);
  });
});
