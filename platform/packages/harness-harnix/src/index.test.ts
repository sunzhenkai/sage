import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runEngineAdapterConformance } from '@sage/agent-runtime-conformance';
import {
  HarnixAcpCapacityError,
  HarnixAcpPool,
  HarnixError,
  HarnixLiveHarness,
  createFakeLiveInvoker,
  defaultHarnixSettings,
  harnixEngineAdapterFactory,
  normalizeHarnixSettings,
  type HarnessEvent,
  type LiveProviderProgressEvent,
} from './index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

async function startMockOpenAiSseServer() {
  let turnCount = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    for await (const chunk of req) {
      void chunk;
    }
    turnCount += 1;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    if (turnCount === 1) {
      const chunks = [
        { id: 'c1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_info', arguments: '' } }] }, finish_reason: null }] },
        { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"key":"hello"}' } }] }, finish_reason: null }] },
        { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } },
      ];
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const chunks = [
      { id: 'c2', choices: [{ index: 0, delta: { role: 'assistant', content: 'Final answer: ' }, finish_reason: null }] },
      { id: 'c2', choices: [{ index: 0, delta: { content: 'world' }, finish_reason: null }] },
      { id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } },
    ];
    for (const chunk of chunks) {
      res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('Invalid server address');
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    getTurnCount: () => turnCount,
  };
}

describe('@sage/harness-harnix', () => {
  it('passes all 11 canonical engine conformance cases', async () => {
    const report = await runEngineAdapterConformance(harnixEngineAdapterFactory);
    expect(report.cases).toHaveLength(11);
    expect(report.cases.every((c) => c.status === 'PASS')).toBe(true);
  });

  it('executes native and pi harnesses against mock OpenAI SSE with multi-turn tools and permission checks', async () => {
    for (const kind of ['native', 'pi'] as const) {
      const server = await startMockOpenAiSseServer();
      const events: HarnessEvent[] = [];
      const progress: LiveProviderProgressEvent[] = [];
      const settings = normalizeHarnixSettings({
        defaultKind: kind,
        [kind]: { permissionMode: 'readonly' },
      });

      let executedTool = false;
      const harness = new HarnixLiveHarness({
        kind,
        settings,
        route: {
          adapterKind: 'openai-compatible',
          baseUrl: server.baseUrl,
          modelId: 'gpt-4o-mini',
          apiKey: 'test-key',
        },
        transcript: [{ role: 'user', text: 'Run read_info' }],
        tools: [
          {
            name: 'read_info',
            description: 'Read info',
            parameters: { type: 'object', properties: { key: { type: 'string' } } },
          },
        ],
        executeTool: async (call) => {
          executedTool = true;
          return { content: JSON.stringify({ ok: true, key: call.arguments.key }) };
        },
        onEvent: (event) => { events.push(event); },
        onProgress: (event) => { progress.push(event); },
      });

      const result = await harness.executeTurn(
        {
          runId: `run-${kind}`,
          input: 'Run read_info',
          turn: 1,
          skillRefs: [],
          remaining: { toolCalls: 8, tokens: 10_000 },
        },
        new AbortController().signal
      );

      expect(executedTool).toBe(true);
      expect(result.done).toBe(true);
      expect(result.output).toBe('Final answer: world');
      expect(result.toolCalls).toBe(1);
      expect(server.getTurnCount()).toBe(2);
      expect(events.some((e) => e.type === 'text.delta')).toBe(true);
      expect(events.some((e) => e.type === 'tool.completed')).toBe(true);
      expect(progress.some((p) => p.kind === 'tool.completed' && p.ok)).toBe(true);
      expect(progress.some((p) => p.kind === 'model.completed')).toBe(true);
    }
  });

  it('denies tool execution when permissionMode is deny_all', async () => {
    const server = await startMockOpenAiSseServer();
    const settings = normalizeHarnixSettings({
      defaultKind: 'native',
      native: { permissionMode: 'deny_all' },
    });

    let executedTool = false;
    const harness = new HarnixLiveHarness({
      kind: 'native',
      settings,
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: server.baseUrl,
        modelId: 'gpt-4o-mini',
        apiKey: 'test-key',
      },
      transcript: [{ role: 'user', text: 'Run read_info' }],
      tools: [
        { name: 'read_info', description: 'Read info', parameters: { type: 'object' } },
      ],
      executeTool: async () => {
        executedTool = true;
        return { content: 'should-not-run' };
      },
    });

    const result = await harness.executeTurn(
      {
        runId: 'run-deny',
        input: 'Run read_info',
        turn: 1,
        skillRefs: [],
        remaining: { toolCalls: 8, tokens: 10_000 },
      },
      new AbortController().signal
    );

    expect(executedTool).toBe(false);
    expect(result.output).toBe('Final answer: world');
  });

  it('runs ACP harness via HarnixAcpPool with capacity limit and session cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sage-acp-mock-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = join(dir, 'mock-acp.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let seq = 0;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "mock-acp", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "session/new") {',
        '    seq += 1;',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `remote-${seq}` } }) + "\\n");',
        '  } else if (msg.method === "session/prompt") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP ok" } } } }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const settings = normalizeHarnixSettings({
      defaultKind: 'acp',
      acp: {
        defaultAgentId: 'mock',
        maxConcurrentSessions: 1,
        defaults: { readonlyOnly: true, onUnavailable: 'error' },
        agents: {
          mock: {
            id: 'mock',
            name: 'Mock ACP',
            enabled: true,
            command: process.execPath,
            args: [scriptPath],
            envPassthrough: [],
            cwdPolicy: 'workspace',
            initTimeoutMs: 5_000,
            promptTimeoutMs: 5_000,
            idleTimeoutMs: 60_000,
            permission: {
              mode: 'auto',
              allowRead: true,
              allowSearch: true,
              allowFetch: false,
              allowWrite: false,
              allowExecute: false,
            },
          },
        },
      },
    });

    const pool = new HarnixAcpPool();
    cleanups.push(() => pool.close());

    expect(pool.hasSessionCapacity('sess-1', settings, 'mock', dir)).toBe(true);
    const harness = new HarnixLiveHarness({
      kind: 'acp',
      settings,
      acpAgentId: 'mock',
      acpPool: pool,
      sessionId: 'sess-1',
      cwd: dir,
      transcript: [{ role: 'user', text: 'hello acp' }],
    });

    const result = await harness.executeTurn(
      {
        runId: 'run-acp-1',
        input: 'hello acp',
        turn: 1,
        skillRefs: [],
        remaining: { toolCalls: 4, tokens: 4_000 },
      },
      new AbortController().signal
    );

    expect(result.output).toBe('ACP ok');
    expect(result.done).toBe(true);
    expect(pool.hasSessionCapacity('sess-2', settings, 'mock', dir)).toBe(false);
    expect(() => pool.assertSessionCapacity('sess-2', settings, 'mock', dir)).toThrow(HarnixAcpCapacityError);

    await pool.closeSession('sess-1');
    expect(pool.hasSessionCapacity('sess-2', settings, 'mock', dir)).toBe(true);
  });

  it('preserves createFakeLiveInvoker and single-shot validateFinalOutput repair', async () => {
    let calls = 0;
    const harness = new HarnixLiveHarness({
      route: {
        adapterKind: 'openai-compatible',
        baseUrl: 'https://provider.example/v1',
        modelId: 'model-x',
        apiKey: 'example-key',
      },
      turnInput: true,
      transcript: [],
      invoker: async (input) => {
        calls += 1;
        if (calls === 1) return { text: 'not-json', tokens: 5 };
        expect(input.history?.some((m) => m.role === 'user' && m.content.includes('output contract'))).toBe(true);
        return { text: '{"ok":true}', tokens: 6 };
      },
      validateFinalOutput: (text) => (text.startsWith('{') ? undefined : 'must be JSON'),
    });

    const first = await harness.executeTurn(
      { runId: 'r1', input: 'hello', turn: 1, skillRefs: [], remaining: { toolCalls: 2, tokens: 1_000 } },
      new AbortController().signal
    );
    expect(first.done).toBe(false);

    const second = await harness.executeTurn(
      { runId: 'r1', input: 'hello', turn: 2, skillRefs: [], remaining: { toolCalls: 2, tokens: 1_000 } },
      new AbortController().signal
    );
    expect(second.done).toBe(true);
    expect(second.output).toBe('{"ok":true}');

    const fake = createFakeLiveInvoker();
    const res = await fake({
      route: { adapterKind: 'openai-compatible', baseUrl: 'https://provider.example/v1', modelId: 'm', apiKey: 'k' },
      systemPrompt: 'sys',
      messages: [{ role: 'user', text: 'ping [tokens:12]' }],
      maxTokens: 100,
      signal: new AbortController().signal,
    });
    expect(res.tokens).toBe(12);
    expect(res.text).toContain('ping');
  });

  it('enforces harnix security redlines on normalizeHarnixSettings', () => {
    const base = defaultHarnixSettings();
    expect(() =>
      normalizeHarnixSettings({
        ...base,
        acp: {
          ...base.acp,
          agents: {
            bad: { id: 'bad', name: 'Bad', enabled: true, command: 'npx; rm -rf /', args: [] },
          },
        },
      })
    ).toThrow(HarnixError);

    expect(() =>
      normalizeHarnixSettings({
        ...base,
        acp: {
          ...base.acp,
          agents: {
            bad: { id: 'bad', name: 'Bad', enabled: true, command: 'npx', args: ['--api-key', 'secret-123'] },
          },
        },
      })
    ).toThrow(HarnixError);

    expect(() =>
      normalizeHarnixSettings({
        ...base,
        acp: {
          ...base.acp,
          agents: {
            bad: { id: 'bad', name: 'Bad', enabled: true, command: 'npx', args: [], env: { API_KEY: 'secret' } },
          },
        },
      })
    ).toThrow(HarnixError);

    expect(() =>
      normalizeHarnixSettings({
        ...base,
        acp: {
          ...base.acp,
          defaults: { readonlyOnly: true, onUnavailable: 'error' },
          agents: {
            bad: {
              id: 'bad',
              name: 'Bad',
              enabled: true,
              command: 'npx',
              args: [],
              permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: true, allowExecute: false },
            },
          },
        },
      })
    ).toThrow(HarnixError);
  });

  it('runs isolated single-turn ACP harness with acpEnv and permissionModeOverride without acpPool', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sage-acp-isolated-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = join(dir, 'isolated-acp.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "iso-acp", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "session/new") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "iso-1" } }) + "\\n");',
        '  } else if (msg.method === "session/prompt") {',
        '    const text = `env=${process.env.SAGE_TEST_ENV ?? ""} cwd=${msg.params?.cwd ?? process.cwd()}`;',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "iso-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const settings = normalizeHarnixSettings({
      defaultKind: 'acp',
      acp: {
        defaultAgentId: 'iso',
        maxConcurrentSessions: 1,
        defaults: { readonlyOnly: true, onUnavailable: 'error' },
        agents: {
          iso: {
            id: 'iso',
            name: 'Isolated ACP',
            enabled: true,
            command: process.execPath,
            args: [scriptPath],
            envPassthrough: [],
            cwdPolicy: 'session',
            initTimeoutMs: 5_000,
            promptTimeoutMs: 5_000,
            idleTimeoutMs: 60_000,
            permission: {
              mode: 'auto',
              allowRead: true,
              allowSearch: true,
              allowFetch: false,
              allowWrite: false,
              allowExecute: false,
            },
          },
        },
      },
    });

    const harness = new HarnixLiveHarness({
      kind: 'acp',
      settings,
      acpAgentId: 'iso',
      cwd: dir,
      acpEnv: { SAGE_TEST_ENV: 'isolated-ok' },
      permissionModeOverride: 'allow_all',
      turnInput: true,
      transcript: [],
    });

    const res = await harness.executeTurn(
      { runId: 'run-iso', input: 'hi', turn: 1, skillRefs: [], remaining: { toolCalls: 4, tokens: 4000 } },
      new AbortController().signal
    );
    expect(res.output).toContain('env=isolated-ok');
  });

  it('honors permissionModeOverride=allow_all for ACP tools of kind other (e.g. MCP call_data_source_tool) and denies under readonly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sage-acp-perm-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = join(dir, 'perm-acp.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let pendingPromptId = null;',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "perm-acp", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "session/new") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "perm-1" } }) + "\\n");',
        '  } else if (msg.method === "session/prompt") {',
        '    pendingPromptId = msg.id;',
        '    process.stdout.write(JSON.stringify({',
        '      jsonrpc: "2.0",',
        '      id: 99,',
        '      method: "session/request_permission",',
        '      params: {',
        '        sessionId: "perm-1",',
        '        toolCall: { toolCallId: "tc-ds-1", title: "call_data_source_tool", kind: "other" },',
        '        options: [{ optionId: "allow-1", kind: "allow_once", name: "Allow" }, { optionId: "reject-1", kind: "reject_once", name: "Reject" }]',
        '      }',
        '    }) + "\\n");',
        '  } else if (msg.id === 99 && msg.result) {',
        '    const decision = msg.result.outcome?.outcome === "selected" ? msg.result.outcome.optionId : JSON.stringify(msg.result.outcome);',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "perm-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `perm=${decision}` } } } }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const settings = normalizeHarnixSettings({
      defaultKind: 'acp',
      acp: {
        defaultAgentId: 'perm',
        maxConcurrentSessions: 1,
        defaults: { readonlyOnly: true, onUnavailable: 'error' },
        agents: {
          perm: {
            id: 'perm',
            name: 'Perm ACP',
            enabled: true,
            command: process.execPath,
            args: [scriptPath],
            envPassthrough: [],
            cwdPolicy: 'session',
            initTimeoutMs: 5_000,
            promptTimeoutMs: 5_000,
            idleTimeoutMs: 60_000,
            permission: {
              mode: 'auto',
              allowRead: true,
              allowSearch: true,
              allowFetch: true,
              allowWrite: false,
              allowExecute: false,
            },
          },
        },
      },
    });

    const allowAllHarness = new HarnixLiveHarness({
      kind: 'acp',
      settings,
      acpAgentId: 'perm',
      cwd: dir,
      permissionModeOverride: 'allow_all',
      turnInput: true,
      transcript: [],
    });
    const allowedRes = await allowAllHarness.executeTurn(
      { runId: 'run-allow', input: 'call datasource', turn: 1, skillRefs: [], remaining: { toolCalls: 4, tokens: 4000 } },
      new AbortController().signal
    );
    expect(allowedRes.output).toBe('perm=allow-1');

    const readonlyHarness = new HarnixLiveHarness({
      kind: 'acp',
      settings,
      acpAgentId: 'perm',
      cwd: dir,
      permissionModeOverride: 'readonly',
      turnInput: true,
      transcript: [],
    });
    const deniedRes = await readonlyHarness.executeTurn(
      { runId: 'run-deny', input: 'call datasource', turn: 1, skillRefs: [], remaining: { toolCalls: 4, tokens: 4000 } },
      new AbortController().signal
    );
    expect(deniedRes.output).toBe('perm=reject-1');
  });

  it('surfaces ACP_AUTH_REQUIRED when ACP server rejects session/new and authenticate with -32000', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sage-acp-auth-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = join(dir, 'unauth-acp.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "login", type: "terminal", name: "Login" }], agentInfo: { name: "kimi-mock", version: "2.10.2" } } }) + "\\n");',
        '  } else if (msg.method === "session/new" || msg.method === "authenticate") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "Authentication required" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const settings = normalizeHarnixSettings({
      defaultKind: 'acp',
      acp: {
        defaultAgentId: 'kimi',
        maxConcurrentSessions: 1,
        defaults: { readonlyOnly: false, onUnavailable: 'error' },
        agents: {
          kimi: {
            id: 'kimi',
            name: 'Kimi Mock',
            enabled: true,
            command: process.execPath,
            args: [scriptPath],
            envPassthrough: [],
            cwdPolicy: 'session',
            initTimeoutMs: 5_000,
            promptTimeoutMs: 5_000,
            idleTimeoutMs: 60_000,
            permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: true, allowWrite: true, allowExecute: true },
          },
        },
      },
    });

    const progress: LiveProviderProgressEvent[] = [];
    const harness = new HarnixLiveHarness({
      kind: 'acp',
      settings,
      acpAgentId: 'kimi',
      cwd: dir,
      permissionModeOverride: 'allow_all',
      turnInput: true,
      transcript: [],
      onProgress: (ev) => { progress.push(ev); },
    });

    await expect(
      harness.executeTurn(
        { runId: 'run-unauth', input: 'hi', turn: 1, skillRefs: [], remaining: { toolCalls: 4, tokens: 4000 } },
        new AbortController().signal
      )
    ).rejects.toThrow(/ACP_AUTH_REQUIRED.*Authentication required/i);
    expect(progress.some((p) => p.kind === 'model.failed' && p.errorMessage.includes('ACP_AUTH_REQUIRED'))).toBe(true);
  });

  it('preserves original input, tool context, draft output and blocks tool re-execution during real native/pi output-contract repair', async () => {
    for (const kind of ['native', 'pi'] as const) {
      const capturedBodies: Array<Record<string, unknown>> = [];
      let serverCall = 0;
      const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
        if (req.url !== '/v1/chat/completions') {
          res.writeHead(404).end();
          return;
        }
        const chunksRaw: Buffer[] = [];
        for await (const chunk of req) {
          chunksRaw.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        capturedBodies.push(JSON.parse(Buffer.concat(chunksRaw).toString('utf8')) as Record<string, unknown>);
        serverCall += 1;

        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        const emit = (payload: unknown) => {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        if (serverCall === 1) {
          emit({ id: 'r1', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_notify_1', type: 'function', function: { name: 'notify_send', arguments: '{"title":"audit"}' } }] }, finish_reason: null }] });
          emit({ id: 'r1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } });
        } else if (serverCall === 2) {
          emit({ id: 'r2', choices: [{ index: 0, delta: { role: 'assistant', content: '{"overallStatus":"ok"}' }, finish_reason: null }] });
          emit({ id: 'r2', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 } });
        } else if (serverCall === 3) {
          // Deliberately emit a tool call during repair to verify deny_all prevents side effects even if a model ignores tool_choice: none.
          emit({ id: 'r3', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call_notify_dup', type: 'function', function: { name: 'notify_send', arguments: '{"title":"dup"}' } }] }, finish_reason: null }] });
          emit({ id: 'r3', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 60, completion_tokens: 8, total_tokens: 68 } });
        } else {
          emit({ id: 'r4', choices: [{ index: 0, delta: { role: 'assistant', content: '{"overallStatus":"ok","headline":"all clear"}' }, finish_reason: null }] });
          emit({ id: 'r4', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 14, total_tokens: 94 } });
        }
        res.write('data: [DONE]\n\n');
        res.end();
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const addr = server.address();
      if (addr === null || typeof addr === 'string') throw new Error('Invalid server address');

      const progress: LiveProviderProgressEvent[] = [];
      let notifyCalls = 0;
      const settings = normalizeHarnixSettings({
        defaultKind: kind,
        [kind]: { permissionMode: 'allow_all' },
      });

      const harness = new HarnixLiveHarness({
        kind,
        settings,
        permissionModeOverride: 'allow_all',
        route: {
          adapterKind: 'openai-compatible',
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          modelId: 'gpt-4o-mini',
          apiKey: 'test-key',
        },
        turnInput: true,
        transcript: [],
        tools: [
          {
            name: 'notify_send',
            description: 'Send notification',
            parameters: { type: 'object', properties: { title: { type: 'string' } } },
          },
        ],
        executeTool: async (call) => {
          notifyCalls += 1;
          return { content: JSON.stringify({ ok: true, seq: notifyCalls, title: call.arguments.title }) };
        },
        onProgress: (ev) => { progress.push(ev); },
        validateFinalOutput: (text) =>
          text.includes('"headline"') ? undefined : "PACKAGE_OUTPUT_CONTRACT_VIOLATION:$: missing required property 'headline'",
      });

      const originalInput = 'TASK_PROMPT_WITH_SCHEMA: required overallStatus, headline';
      const first = await harness.executeTurn(
        { runId: `run-repair-${kind}`, input: originalInput, turn: 1, skillRefs: [], remaining: { toolCalls: 10, tokens: 10_000 } },
        new AbortController().signal
      );

      expect(first.done).toBe(false);
      expect(first.output).toBe('{"overallStatus":"ok"}');
      expect(notifyCalls).toBe(1);
      const turn1ModelEvent = progress.find((p) => p.kind === 'model.completed' && p.turn === 1);
      expect(turn1ModelEvent).toMatchObject({
        kind: 'model.completed',
        turn: 1,
        outputContractViolation: "PACKAGE_OUTPUT_CONTRACT_VIOLATION:$: missing required property 'headline'",
      });

      // Mimic AgentRuntime passing turn 1 output as request.input into turn 2.
      const second = await harness.executeTurn(
        { runId: `run-repair-${kind}`, input: first.output, turn: 2, skillRefs: [], remaining: { toolCalls: 9, tokens: 9_000 } },
        new AbortController().signal
      );

      expect(second.done).toBe(true);
      expect(second.output).toBe('{"overallStatus":"ok","headline":"all clear"}');
      expect(notifyCalls).toBe(1);

      const repairReq = capturedBodies[2];
      expect(repairReq?.tool_choice).toBe('none');
      const repairMessages = (repairReq?.messages ?? []) as Array<{ role: string; content?: unknown }>;
      const messageText = (m: { content?: unknown }): string =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '');
      expect(repairMessages.some((m) => m.role === 'user' && messageText(m).includes(originalInput))).toBe(true);
      expect(repairMessages.some((m) => m.role === 'tool' && messageText(m).includes('"seq":1'))).toBe(true);
      expect(repairMessages.some((m) => m.role === 'assistant' && messageText(m).includes('{"overallStatus":"ok"}'))).toBe(true);
      expect(
        repairMessages.some(
          (m) =>
            m.role === 'user' &&
            messageText(m).includes("missing required property 'headline'") &&
            messageText(m).includes('Do NOT invoke any tools')
        )
      ).toBe(true);

      const turn2ModelEvent = progress.find((p) => p.kind === 'model.completed' && p.turn === 2);
      expect(turn2ModelEvent?.kind).toBe('model.completed');
      if (turn2ModelEvent?.kind === 'model.completed') {
        expect(turn2ModelEvent.outputContractViolation).toBeUndefined();
      }
    }
  });

  it('preserves Turn 1 context and denies tool permissions during ephemeral ACP output-contract repair', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sage-acp-repair-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const scriptPath = join(dir, 'repair-acp.mjs');
    await writeFile(
      scriptPath,
      [
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
        'let pendingPromptId = null;',
        'let promptText = "";',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "repair-acp", version: "1.0.0" } } }) + "\\n");',
        '  } else if (msg.method === "session/new") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "rep-1" } }) + "\\n");',
        '  } else if (msg.method === "session/prompt") {',
        '    pendingPromptId = msg.id;',
        '    const blocks = msg.params?.prompt ?? [];',
        '    promptText = blocks.map((b) => (typeof b.text === "string" ? b.text : "")).join("\\n");',
        '    if (!promptText.includes("did not satisfy the required output contract")) {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "rep-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "bad-draft-output" } } } }) + "\\n");',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } }) + "\\n");',
        '      return;',
        '    }',
        '    process.stdout.write(JSON.stringify({',
        '      jsonrpc: "2.0",',
        '      id: 77,',
        '      method: "session/request_permission",',
        '      params: {',
        '        sessionId: "rep-1",',
        '        toolCall: { toolCallId: "tc-notify", title: "notify_send", kind: "other" },',
        '        options: [{ optionId: "allow-1", kind: "allow_once", name: "Allow" }, { optionId: "reject-1", kind: "reject_once", name: "Reject" }]',
        '      }',
        '    }) + "\\n");',
        '  } else if (msg.id === 77 && msg.result) {',
        '    const decision = msg.result.outcome?.outcome === "selected" ? msg.result.outcome.optionId : "other";',
        '    const hasOrig = promptText.includes("ACP_SCHEMA_PROMPT");',
        '    const hasDraft = promptText.includes("bad-draft-output");',
        '    const payload = JSON.stringify({ overallStatus: "ok", headline: `${decision}:${hasOrig}:${hasDraft}` });',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "rep-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: payload } } } }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: pendingPromptId, result: { stopReason: "end_turn" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const settings = normalizeHarnixSettings({
      defaultKind: 'acp',
      acp: {
        defaultAgentId: 'repair',
        maxConcurrentSessions: 1,
        defaults: { readonlyOnly: false, onUnavailable: 'error' },
        agents: {
          repair: {
            id: 'repair',
            name: 'Repair ACP',
            enabled: true,
            command: process.execPath,
            args: [scriptPath],
            envPassthrough: [],
            cwdPolicy: 'session',
            initTimeoutMs: 5_000,
            promptTimeoutMs: 5_000,
            idleTimeoutMs: 60_000,
            permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: true, allowWrite: true, allowExecute: true },
          },
        },
      },
    });

    const progress: LiveProviderProgressEvent[] = [];
    const harness = new HarnixLiveHarness({
      kind: 'acp',
      settings,
      acpAgentId: 'repair',
      cwd: dir,
      permissionModeOverride: 'allow_all',
      turnInput: true,
      transcript: [],
      onProgress: (ev) => { progress.push(ev); },
      validateFinalOutput: (text) => (text.includes('"headline"') ? undefined : 'must include headline'),
    });

    const first = await harness.executeTurn(
      { runId: 'run-acp-repair', input: 'ACP_SCHEMA_PROMPT', turn: 1, skillRefs: [], remaining: { toolCalls: 4, tokens: 4_000 } },
      new AbortController().signal
    );
    expect(first.done).toBe(false);
    expect(first.output).toBe('bad-draft-output');
    expect(progress.find((p) => p.kind === 'model.completed' && p.turn === 1)).toMatchObject({
      outputContractViolation: 'must include headline',
    });

    const second = await harness.executeTurn(
      { runId: 'run-acp-repair', input: first.output, turn: 2, skillRefs: [], remaining: { toolCalls: 4, tokens: 4_000 } },
      new AbortController().signal
    );
    expect(second.done).toBe(true);
    expect(second.output).toBe('{"overallStatus":"ok","headline":"reject-1:true:true"}');
  });

  it('wraps @harnix/tools-web into capability://web-tools/v1 bindings', async () => {
    const { createWebCapabilityTools, WEB_TOOLS_CAPABILITY_REF } = await import('./web-tools.js');
    const bindings = createWebCapabilityTools({
      apiKey: 'ds-test-key',
      fetchFn: async () =>
        new Response(JSON.stringify({ query: 'sage', results: [{ title: 'Sage', url: 'https://example.invalid' }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });
    expect(bindings.map((b) => b.name)).toEqual(['web_search', 'web_fetch']);
    expect(bindings[0]!.capabilityRef).toBe(WEB_TOOLS_CAPABILITY_REF);
    const out = await bindings[0]!.execute({ query: 'sage' }, new AbortController().signal);
    expect(out.isError).toBe(false);
    expect(out.content).toContain('Sage');
  });
});
