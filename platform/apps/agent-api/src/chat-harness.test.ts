import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from '@sage/app-contracts';
import type { ChatStore } from '@sage/chat-domain';
import { HarnixAcpPool, normalizeHarnixSettings } from '@sage/local-runtime';
import type { RunAgentSettingsRecord, RunAgentSettingsStore } from '@sage/task-domain';
import { createChatApi } from './index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function createFakeChatStoreWithSessions() {
  const sessions = new Map<string, Session>();
  const runs = new Map<string, { runId: string; sessionId: string; status: string; attempt: number; userMessageId: string; startedAt: string }>();
  const messages: Array<{ messageId: string; sessionId: string; role: 'user' | 'assistant'; parts: Array<{ kind: 'text'; text: string }> }> = [];
  const completed = new Map<string, string>();

  const store = {
    async migrate() {},
    async markActiveRunsFailed() { return []; },
    async createSession(_tenantId: string, sessionId: string, title?: string, now = new Date().toISOString(), opts?: { harnessKind?: Session['harnessKind']; acpAgentId?: string }) {
      const session: Session = {
        schemaVersion: '1',
        sessionId,
        status: 'open',
        ...(title ? { title } : {}),
        ...(opts?.harnessKind ? { harnessKind: opts.harnessKind } : {}),
        ...(opts?.acpAgentId ? { acpAgentId: opts.acpAgentId } : {}),
        createdAt: now,
        updatedAt: now,
      };
      sessions.set(sessionId, session);
      return session;
    },
    async getSession(_tenantId: string, sessionId: string) { return sessions.get(sessionId); },
    async updateSessionHarness(_tenantId: string, sessionId: string, input: { harnessKind: NonNullable<Session['harnessKind']>; acpAgentId?: string | null }, now = new Date().toISOString()) {
      const existing = sessions.get(sessionId);
      if (!existing) throw new Error('not found');
      const next: Session = {
        ...existing,
        harnessKind: input.harnessKind,
        ...(input.harnessKind === 'acp' && input.acpAgentId ? { acpAgentId: input.acpAgentId } : {}),
        updatedAt: now,
      };
      if (input.harnessKind !== 'acp') delete (next as { acpAgentId?: string }).acpAgentId;
      sessions.set(sessionId, next);
      return next;
    },
    async archiveSession(_tenantId: string, sessionId: string, now = new Date().toISOString()) {
      const existing = sessions.get(sessionId);
      if (!existing) throw new Error('not found');
      const next = { ...existing, archivedAt: now };
      sessions.set(sessionId, next);
      return next;
    },
    async deleteSession(_tenantId: string, sessionId: string) {
      sessions.delete(sessionId);
    },
    async acceptUserMessage(input: { sessionId: string; messageId: string; runId: string; parts: Array<{ kind: 'text'; text: string }> }) {
      messages.push({ messageId: input.messageId, sessionId: input.sessionId, role: 'user', parts: input.parts });
      runs.set(input.runId, { runId: input.runId, sessionId: input.sessionId, status: 'active', attempt: 1, userMessageId: input.messageId, startedAt: new Date().toISOString() });
      return {
        message: { schemaVersion: '1', messageId: input.messageId, sessionId: input.sessionId, role: 'user', parts: input.parts, createdAt: new Date().toISOString() },
        run: { schemaVersion: '1', runId: input.runId, sessionId: input.sessionId, status: 'active', attempt: 1, startedAt: new Date().toISOString() },
      };
    },
    async getMessage(_tenantId: string, messageId: string) { return messages.find((m) => m.messageId === messageId); },
    async getRun(_tenantId: string, runId: string) { return runs.get(runId); },
    async listMessages(_tenantId: string, sessionId: string) { return messages.filter((m) => m.sessionId === sessionId); },
    async completeRun(_tenantId: string, runId: string, part: { kind: 'text'; text: string }) {
      completed.set(runId, part.text);
      const run = runs.get(runId);
      if (run) runs.set(runId, { ...run, status: 'succeeded' });
    },
    async failRun(_tenantId: string, runId: string) {
      const run = runs.get(runId);
      if (run) runs.set(runId, { ...run, status: 'failed' });
    },
    async createSummaryIfThresholdReached() {},
  };
  return { store: store as unknown as ChatStore, completed, runs };
}

describe('Chat API harnix & ACP pool integration', () => {
  it('routes ACP chat without provider, enforces 503 Retry-After on capacity, and cleans up on archive/delete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sage-chat-acp-'));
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
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `r-${seq}` } }) + "\\n");',
        '  } else if (msg.method === "session/prompt") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello from ACP" } } } }) + "\\n");',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    const harnixSettings = normalizeHarnixSettings({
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
            permission: { mode: 'auto', allowRead: true, allowSearch: true, allowFetch: false, allowWrite: false, allowExecute: false },
          },
        },
      },
    });

    const settingsStore: RunAgentSettingsStore = {
      async getRunAgentSettings(): Promise<RunAgentSettingsRecord> {
        return { tenantId: 'tenant-local', harnixSettings, updatedAt: '2026-12-04T00:00:00.000Z', updatedBy: 'op' };
      },
      async upsertRunAgentSettings() { return { status: 'stored' }; },
    };

    const acpPool = new HarnixAcpPool();
    const { store, runs } = createFakeChatStoreWithSessions();
    const app = await createChatApi({ store, settingsStore, acpPool, workspaceCwd: dir });
    cleanups.push(() => app.close());

    const s1 = (await app.inject({ method: 'POST', url: '/v1/chat/sessions', payload: { harnessKind: 'acp', acpAgentId: 'mock' } })).json() as Session;
    expect(s1.harnessKind).toBe('acp');

    const msg1 = await app.inject({
      method: 'POST',
      url: `/v1/chat/sessions/${s1.sessionId}/messages`,
      payload: { parts: [{ kind: 'text', text: 'hi' }] },
    });
    expect(msg1.statusCode).toBe(202);
    const run1Id = msg1.json().run.runId as string;

    for (let i = 0; i < 60 && runs.get(run1Id)?.status === 'active'; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(runs.get(run1Id)?.status).toBe('succeeded');

    // 第 2 个并发会话超出 maxConcurrentSessions=1，返回 503 + Retry-After。
    const s2 = (await app.inject({ method: 'POST', url: '/v1/chat/sessions', payload: { harnessKind: 'acp', acpAgentId: 'mock' } })).json() as Session;
    const msg2 = await app.inject({
      method: 'POST',
      url: `/v1/chat/sessions/${s2.sessionId}/messages`,
      payload: { parts: [{ kind: 'text', text: 'hi 2' }] },
    });
    expect(msg2.statusCode).toBe(503);
    expect(msg2.headers['retry-after']).toBeDefined();
    expect(msg2.json().error.code).toBe('CHAT_ACP_CAPACITY_EXCEEDED');

    // 删除 s1 释放 ACP 会话，随后 s2 可成功发送。
    await app.inject({ method: 'DELETE', url: `/v1/chat/sessions/${s1.sessionId}` });
    const msg2Retry = await app.inject({
      method: 'POST',
      url: `/v1/chat/sessions/${s2.sessionId}/messages`,
      payload: { parts: [{ kind: 'text', text: 'hi 2 retry' }] },
    });
    expect(msg2Retry.statusCode).toBe(202);

    // 支持 PATCH 更新会话 harness。
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/v1/chat/sessions/${s2.sessionId}`,
      payload: { harnessKind: 'native' },
    });
    expect(patchRes.statusCode).toBe(200);
    expect(patchRes.json().harnessKind).toBe('native');
  });
});
