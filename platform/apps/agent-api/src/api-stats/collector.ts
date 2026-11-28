import { performance } from 'node:perf_hooks';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServiceTokenAuthenticator } from '../service-token.js';
import type {
  ApiAccessLogEntry,
  ApiStatsAuthOutcome,
  ApiStatsAuthType,
  ApiStatsStore,
} from './types.js';

export const API_STATS_QUEUE_CAPACITY = 2048;
export const API_STATS_DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_FLUSH_INTERVAL_MS = 1500;
const DEFAULT_TTL_INTERVAL_MS = 3_600_000;
const WARN_THROTTLE_MS = 30_000;

const STATIC_EXT_RE = /\.(?:js|css|png|svg|ico|woff2|woff|ttf|map)$/i;
const HEALTH_PATHS = new Set(['/health', '/healthz', '/readyz', '/livez']);
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{1,64}$/;

export interface ApiStatsCollectorOptions {
  readonly store: ApiStatsStore;
  readonly serviceToken?: ServiceTokenAuthenticator | undefined;
  readonly enabled?: boolean;
  readonly maxQueueSize?: number;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
  readonly retentionDays?: number;
  readonly ttlIntervalMs?: number;
  /** 测试钩子：同步直写存储，跳过内存缓冲队列，便于单测确定性断言。 */
  readonly syncWrite?: boolean;
  readonly defaultSessionPrincipalId?: string;
  readonly now?: () => Date;
  readonly onWarn?: (message: string) => void;
}

export function isApiStatsEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env.API_STATS_ENABLED;
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return normalized !== 'false' && normalized !== '0' && normalized !== 'no';
}

export function getApiStatsRetentionDays(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.API_STATS_RETENTION_DAYS;
  if (!raw) return API_STATS_DEFAULT_RETENTION_DAYS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : API_STATS_DEFAULT_RETENTION_DAYS;
}

function stripControlChars(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\x00-\x1f\x7f]/g, '').trim();
}

export function sanitizeClientIp(request: Pick<FastifyRequest, 'headers' | 'ip'>): string | null {
  const xff = request.headers['x-forwarded-for'];
  const xffFirst = typeof xff === 'string' ? xff.split(',')[0] : Array.isArray(xff) ? xff[0]?.split(',')[0] : undefined;
  const xri = request.headers['x-real-ip'];
  const xriStr = typeof xri === 'string' ? xri : Array.isArray(xri) ? xri[0] : undefined;
  const raw = xffFirst ?? xriStr ?? request.ip;
  if (!raw) return null;
  const cleaned = stripControlChars(raw).slice(0, 64);
  return cleaned.length > 0 ? cleaned : null;
}

export function sanitizeUserAgent(request: Pick<FastifyRequest, 'headers'>): string | null {
  const raw = request.headers['user-agent'];
  const str = typeof raw === 'string' ? raw : Array.isArray(raw) ? raw[0] : undefined;
  if (!str) return null;
  const cleaned = stripControlChars(str).slice(0, 200);
  return cleaned.length > 0 ? cleaned : null;
}

export function normalizeRouteTemplate(request: Pick<FastifyRequest, 'routeOptions'>): string {
  const tpl = request.routeOptions?.url;
  if (typeof tpl === 'string' && tpl.length > 0) return tpl;
  return '/_unmatched';
}

export function shouldSkipAccessLog(rawUrl: string, statusCode: number): boolean {
  const pathOnly = rawUrl.split('?')[0] ?? rawUrl;
  if (HEALTH_PATHS.has(pathOnly)) return true;
  if (pathOnly.startsWith('/_next/static/') || pathOnly.startsWith('/assets/')) return true;
  if (STATIC_EXT_RE.test(pathOnly)) return true;
  const isStatsPath =
    pathOnly === '/v1/api-stats' ||
    pathOnly.startsWith('/v1/api-stats/') ||
    pathOnly === '/api-stats' ||
    pathOnly.startsWith('/api-stats/') ||
    pathOnly.startsWith('/stats/api');
  if (isStatsPath && statusCode !== 401 && statusCode !== 403) return true;
  return false;
}

function authOutcomeOf(statusCode: number): ApiStatsAuthOutcome {
  if (statusCode === 401) return 'unauthorized_401';
  if (statusCode === 403) return 'forbidden_403';
  if (statusCode === 429) return 'rate_limited_429';
  if (statusCode >= 500) return 'error_5xx';
  return 'ok';
}

function extractSafeErrorCode(payload: unknown): string | undefined {
  if (typeof payload !== 'string') return undefined;
  if (!payload.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(payload) as { error?: { code?: unknown }; code?: unknown };
    const candidate = parsed?.error?.code ?? parsed?.code;
    if (typeof candidate === 'string' && SAFE_ERROR_CODE_RE.test(candidate)) {
      return candidate;
    }
  } catch {
    // ignore non-JSON payloads
  }
  return undefined;
}

export class ApiStatsCollector {
  readonly #store: ApiStatsStore;
  readonly #serviceToken: ServiceTokenAuthenticator | undefined;
  readonly #enabled: boolean;
  readonly #maxQueueSize: number;
  readonly #batchSize: number;
  readonly #flushIntervalMs: number;
  readonly #retentionDays: number;
  readonly #ttlIntervalMs: number;
  readonly #syncWrite: boolean;
  readonly #defaultSessionPrincipalId: string;
  readonly #now: () => Date;
  readonly #onWarn: (message: string) => void;

  readonly #queue: ApiAccessLogEntry[] = [];
  #droppedCount = 0;
  #lastWarnAt = 0;
  #flushing: Promise<void> | undefined;
  #flushTimer: ReturnType<typeof setInterval> | undefined;
  #ttlTimer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;

  constructor(options: ApiStatsCollectorOptions) {
    this.#store = options.store;
    this.#serviceToken = options.serviceToken;
    this.#enabled = options.enabled ?? isApiStatsEnabled();
    this.#maxQueueSize = options.maxQueueSize ?? API_STATS_QUEUE_CAPACITY;
    this.#batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.#flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.#retentionDays = options.retentionDays ?? getApiStatsRetentionDays();
    this.#ttlIntervalMs = options.ttlIntervalMs ?? DEFAULT_TTL_INTERVAL_MS;
    this.#syncWrite = options.syncWrite ?? false;
    this.#defaultSessionPrincipalId = options.defaultSessionPrincipalId ?? 'local-dev-principal';
    this.#now = options.now ?? (() => new Date());
    this.#onWarn = options.onWarn ?? ((msg) => process.stderr.write(`[api-stats] WARN: ${msg}\n`));
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get droppedCount(): number {
    return this.#droppedCount;
  }

  get queueLength(): number {
    return this.#queue.length;
  }

  start(): void {
    if (!this.#enabled || this.#stopped) return;
    if (!this.#syncWrite && this.#flushTimer === undefined) {
      this.#flushTimer = setInterval(() => {
        void this.flush();
      }, this.#flushIntervalMs);
      this.#flushTimer.unref();
    }
    if (this.#ttlTimer === undefined) {
      this.#ttlTimer = setInterval(() => {
        void this.cleanupExpired().catch(() => undefined);
      }, this.#ttlIntervalMs);
      this.#ttlTimer.unref();
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#flushTimer !== undefined) {
      clearInterval(this.#flushTimer);
      this.#flushTimer = undefined;
    }
    if (this.#ttlTimer !== undefined) {
      clearInterval(this.#ttlTimer);
      this.#ttlTimer = undefined;
    }
    await this.flush();
  }

  enqueue(entry: ApiAccessLogEntry): boolean {
    if (!this.#enabled || this.#stopped) return false;
    if (this.#queue.length >= this.#maxQueueSize) {
      this.#droppedCount += 1;
      const nowMs = Date.now();
      if (nowMs - this.#lastWarnAt >= WARN_THROTTLE_MS) {
        this.#lastWarnAt = nowMs;
        this.#onWarn(`api_access_logs queue full (capacity=${this.#maxQueueSize}, dropped=${this.#droppedCount})`);
      }
      return false;
    }
    this.#queue.push(entry);
    if (this.#queue.length >= this.#batchSize) {
      void this.flush();
    }
    return true;
  }

  async flush(): Promise<void> {
    if (this.#flushing !== undefined) return this.#flushing;
    this.#flushing = (async () => {
      try {
        while (this.#queue.length > 0) {
          const batch = this.#queue.splice(0, this.#batchSize);
          try {
            await this.#store.insertBatch(batch);
          } catch (cause) {
            this.#onWarn(`failed to flush ${batch.length} access log(s): ${cause instanceof Error ? cause.message : 'unknown error'}`);
          }
        }
      } finally {
        this.#flushing = undefined;
      }
    })();
    return this.#flushing;
  }

  async cleanupExpired(now: Date = this.#now()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.#retentionDays * 86_400_000);
    let totalDeleted = 0;
    for (;;) {
      const deleted = await this.#store.deleteExpiredBefore(cutoff, 5000);
      totalDeleted += deleted;
      if (deleted < 5000) break;
    }
    return totalDeleted;
  }

  buildEntry(
    request: FastifyRequest,
    reply: FastifyReply,
    durationMs: number,
    capturedErrorCode?: string
  ): ApiAccessLogEntry {
    const routeTemplate = normalizeRouteTemplate(request);
    const statusCode = reply.statusCode;
    const authHeader = request.headers.authorization;
    const authValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;

    let authType: ApiStatsAuthType = 'anonymous';
    let userId: string | null = null;
    let apiKeyId: string | null = null;
    let apiKeyPrefix: string | null = null;
    let apiKeyName: string | null = null;

    if (typeof authValue === 'string' && authValue.toLowerCase().startsWith('bearer ')) {
      const token = authValue.slice(7).trim();
      const verified = this.#serviceToken?.verify(token);
      if (verified !== undefined) {
        authType = 'api_key';
        apiKeyId = verified.hash8;
        apiKeyPrefix = `tok_${verified.hash8}`;
        apiKeyName = verified.label;
      } else if (statusCode === 401 || this.#serviceToken !== undefined) {
        authType = 'invalid_key';
      } else {
        authType = 'api_key';
        apiKeyId = 'dev-stub';
        apiKeyPrefix = 'tok_devstub';
        apiKeyName = 'dev-stub';
      }
    } else if (routeTemplate.startsWith('/v1/') && statusCode !== 401) {
      authType = 'session';
      userId = this.#defaultSessionPrincipalId;
    }

    const errorCode =
      statusCode >= 400
        ? (capturedErrorCode ?? `HTTP_${statusCode}`)
        : null;

    return {
      occurredAt: this.#now(),
      method: request.method.toUpperCase(),
      routeTemplate,
      statusCode,
      durationMs: Math.max(0, Math.round(durationMs)),
      authType,
      userId,
      apiKeyId,
      apiKeyPrefix,
      apiKeyName,
      authOutcome: authOutcomeOf(statusCode),
      clientIp: sanitizeClientIp(request),
      userAgent: sanitizeUserAgent(request),
      errorCode,
    };
  }

  attach(app: FastifyInstance): void {
    if (!this.#enabled) return;
    const startTimes = new WeakMap<FastifyRequest, number>();
    const errorCodes = new WeakMap<FastifyRequest, string>();

    app.addHook('onRequest', async (request) => {
      startTimes.set(request, performance.now());
    });

    app.addHook('onSend', async (request, reply, payload) => {
      if (reply.statusCode >= 400) {
        const code = extractSafeErrorCode(payload);
        if (code !== undefined) errorCodes.set(request, code);
      }
      return payload;
    });

    app.addHook('onResponse', async (request, reply) => {
      if (shouldSkipAccessLog(request.url, reply.statusCode)) return;
      const started = startTimes.get(request);
      const durationMs = started === undefined ? 0 : performance.now() - started;
      const entry = this.buildEntry(request, reply, durationMs, errorCodes.get(request));
      if (this.#syncWrite) {
        await this.#store.insertBatch([entry]);
      } else {
        this.enqueue(entry);
      }
    });

    app.addHook('onClose', async () => {
      await this.stop();
    });

    this.start();
  }
}
