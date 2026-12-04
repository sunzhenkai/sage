import {
  AcpHarness,
  HarnixError,
  validateHarnixSettings,
  type AcpAgentEntry,
  type HarnixSettings,
} from 'harnix';

export class HarnixAcpCapacityError extends Error {
  readonly code = 'ACP_SESSION_CAPACITY_EXCEEDED' as const;
  readonly retryAfterSeconds: number;

  constructor(agentId: string, retryAfterSeconds = 5) {
    super(`ACP agent '${agentId}' has reached maximum concurrent session capacity`);
    this.name = 'HarnixAcpCapacityError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

interface PoolEntry {
  readonly key: string;
  readonly fingerprint: string;
  readonly harness: AcpHarness;
}

function resolveAcpEntry(settings: HarnixSettings, acpAgentId?: string): AcpAgentEntry {
  const id = (acpAgentId ?? settings.acp.defaultAgentId).trim();
  if (!id) {
    throw new HarnixError('INVALID_REQUEST', 'ACP agent id is required');
  }
  const entry = settings.acp.agents[id];
  if (!entry) {
    throw new HarnixError('INVALID_REQUEST', `Unknown ACP agent '${id}'`, { details: { acpAgentId: id } });
  }
  if (!entry.enabled) {
    throw new HarnixError('INVALID_REQUEST', `ACP agent '${id}' is disabled`, { details: { acpAgentId: id } });
  }
  return entry;
}

function fingerprintEntry(entry: AcpAgentEntry, maxConcurrentSessions: number, cwd?: string): string {
  return JSON.stringify({
    id: entry.id,
    command: entry.command,
    args: entry.args,
    envPassthrough: entry.envPassthrough,
    envOverrides: entry.envOverrides ?? null,
    cwdPolicy: entry.cwdPolicy,
    initTimeoutMs: entry.initTimeoutMs,
    promptTimeoutMs: entry.promptTimeoutMs,
    idleTimeoutMs: entry.idleTimeoutMs,
    maxConcurrentSessions,
    cwd: cwd ?? null,
  });
}

/**
 * 宿主侧常驻 AcpHarness 进程池：按 agentId + 配置指纹复用外部 ACP 子进程，
 * 并统一处理容量检查、单会话清理与停服回收。
 */
export class HarnixAcpPool {
  readonly #pool = new Map<string, PoolEntry>();

  getOrCreate(settings: HarnixSettings, acpAgentId?: string, cwd?: string): { readonly harness: AcpHarness; readonly entry: AcpAgentEntry } {
    validateHarnixSettings(settings);
    const entry = resolveAcpEntry(settings, acpAgentId);
    const effectiveCwd = cwd ?? process.cwd();
    const fingerprint = fingerprintEntry(entry, settings.acp.maxConcurrentSessions, effectiveCwd);
    const existing = this.#pool.get(entry.id);
    if (existing !== undefined) {
      if (existing.fingerprint === fingerprint) {
        return { harness: existing.harness, entry };
      }
      void existing.harness.close().catch(() => undefined);
      this.#pool.delete(entry.id);
    }

    const harness = new AcpHarness({
      maxConcurrentSessions: settings.acp.maxConcurrentSessions,
      agent: {
        command: entry.command,
        args: entry.args,
        envPassthrough: entry.envPassthrough,
        ...(entry.envOverrides ? { envOverrides: entry.envOverrides } : {}),
        cwd: effectiveCwd,
        initTimeoutMs: entry.initTimeoutMs,
        promptTimeoutMs: entry.promptTimeoutMs,
        idleTimeoutMs: entry.idleTimeoutMs,
      },
    });
    this.#pool.set(entry.id, { key: entry.id, fingerprint, harness });
    return { harness, entry };
  }

  hasSessionCapacity(sessionId: string, settings: HarnixSettings, acpAgentId?: string, cwd?: string): boolean {
    const { harness } = this.getOrCreate(settings, acpAgentId, cwd);
    return harness.hasSessionCapacity(sessionId);
  }

  assertSessionCapacity(sessionId: string, settings: HarnixSettings, acpAgentId?: string, cwd?: string): AcpAgentEntry {
    const { harness, entry } = this.getOrCreate(settings, acpAgentId, cwd);
    if (!harness.hasSessionCapacity(sessionId)) {
      throw new HarnixAcpCapacityError(entry.id);
    }
    return entry;
  }

  async closeSession(sessionId: string): Promise<void> {
    await Promise.allSettled([...this.#pool.values()].map((item) => item.harness.closeSession(sessionId)));
  }

  async close(): Promise<void> {
    const entries = [...this.#pool.values()];
    this.#pool.clear();
    await Promise.allSettled(entries.map((item) => item.harness.close()));
  }
}
