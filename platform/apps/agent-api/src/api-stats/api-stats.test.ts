import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { ServiceTokenAuthenticator } from '../service-token.js';
import {
  API_STATS_QUEUE_CAPACITY,
  ApiStatsCollector,
  isApiStatsEnabled,
} from './collector.js';
import { loadApiStatsMigration } from './migrations.js';
import { registerApiStatsRoutes } from './routes.js';
import { InMemoryApiStatsStore, resolveStatsWindow } from './store.js';

const RAW_TOKEN_A = 'sage-svc-token-alpha-secret-value';
const RAW_TOKEN_B = 'sage-svc-token-beta-secret-value';
const RAW_TOKEN_REVOKED = 'sage-svc-token-revoked-secret-value';
const RAW_TOKEN_INVALID = 'sage-svc-token-invalid-secret-value';

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const HASH_A = sha256(RAW_TOKEN_A);
const HASH_B = sha256(RAW_TOKEN_B);
const HASH_REVOKED = sha256(RAW_TOKEN_REVOKED);
const HASH8_A = HASH_A.slice(0, 8);
const HASH8_REVOKED = HASH_REVOKED.slice(0, 8);

describe('api-stats', () => {
  it('verifies migration SQL loads with valid checksum', async () => {
    const loaded = await loadApiStatsMigration();
    expect(loaded.version).toBe('001_api_access_logs');
    expect(loaded.sql).toContain('CREATE TABLE IF NOT EXISTS api_access_logs');
    expect(loaded.sql).not.toContain('FOREIGN KEY');
  });

  it('enforces bounded queue capacity 2048, drops overflow without blocking, and respects API_STATS_ENABLED', async () => {
    expect(API_STATS_QUEUE_CAPACITY).toBe(2048);
    expect(isApiStatsEnabled({ API_STATS_ENABLED: 'false' })).toBe(false);
    expect(isApiStatsEnabled({ API_STATS_ENABLED: 'true' })).toBe(true);
    expect(isApiStatsEnabled({})).toBe(true);

    const store = new InMemoryApiStatsStore();
    const warnings: string[] = [];
    const collector = new ApiStatsCollector({
      store,
      maxQueueSize: 3,
      batchSize: 10,
      flushIntervalMs: 60_000,
      onWarn: (msg) => warnings.push(msg),
    });

    const baseEntry = {
      occurredAt: new Date('2026-11-28T10:00:00.000Z'),
      method: 'GET',
      routeTemplate: '/v1/tasks',
      statusCode: 200,
      durationMs: 12,
      authType: 'session' as const,
      userId: 'u-1',
      apiKeyId: null,
      apiKeyPrefix: null,
      apiKeyName: null,
      authOutcome: 'ok' as const,
      clientIp: '127.0.0.1',
      userAgent: 'vitest',
      errorCode: null,
    };

    expect(collector.enqueue(baseEntry)).toBe(true);
    expect(collector.enqueue(baseEntry)).toBe(true);
    expect(collector.enqueue(baseEntry)).toBe(true);
    expect(collector.enqueue(baseEntry)).toBe(false);
    expect(collector.enqueue(baseEntry)).toBe(false);
    expect(collector.droppedCount).toBe(2);
    expect(warnings.length).toBe(1);

    await collector.flush();
    expect(store.allRows.length).toBe(3);
    await collector.stop();
  });

  it('normalizes route templates, folds 404 to /_unmatched, filters noise, and redacts secrets', async () => {
    const store = new InMemoryApiStatsStore();
    const serviceToken = new ServiceTokenAuthenticator({
      hashes: [`mcp-prod:${HASH_A}`],
      tenantId: 'tenant-local',
    });
    const fixedNow = new Date('2026-11-28T10:00:00.000Z');
    const collector = new ApiStatsCollector({
      store,
      serviceToken,
      syncWrite: true,
      now: () => fixedNow,
    });

    const app = Fastify({ logger: false });
    collector.attach(app);

    app.get('/livez', async () => ({ status: 'alive' }));
    app.get('/assets/app.js', async () => 'console.log(1)');
    app.get('/v1/tasks/:taskId', async (req) => ({ id: (req.params as { taskId: string }).taskId }));
    app.post('/mcp', async (req, reply) => {
      const verified = serviceToken.authenticateRequest(req);
      if (!verified) return reply.code(401).send({ error: { code: 'MCP_AUTHENTICATION_REQUIRED', message: 'bad token' } });
      return { ok: true };
    });

    await app.inject({ method: 'GET', url: '/livez' });
    await app.inject({ method: 'GET', url: '/assets/app.js' });
    await app.inject({ method: 'GET', url: '/v1/tasks/task-999?token=secret_query_val&password=pw123' });
    await app.inject({ method: 'GET', url: '/wp-login.php?secret=topsecret' });
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        authorization: `Bearer ${RAW_TOKEN_A}`,
        'user-agent': `agent\n\r${'x'.repeat(250)}`,
        'x-forwarded-for': '10.0.0.5\r\n, 10.0.0.6',
      },
      payload: { sensitiveBodyField: 'must-not-appear' },
    });
    await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { authorization: `Bearer ${RAW_TOKEN_INVALID}` },
    });

    await app.close();

    expect(store.allRows.map((r) => [r.method, r.routeTemplate, r.statusCode, r.authType])).toEqual([
      ['GET', '/v1/tasks/:taskId', 200, 'session'],
      ['GET', '/_unmatched', 404, 'anonymous'],
      ['POST', '/mcp', 200, 'api_key'],
      ['POST', '/mcp', 401, 'invalid_key'],
    ]);

    const mcpRow = store.allRows[2]!;
    expect(mcpRow.apiKeyId).toBe(HASH8_A);
    expect(mcpRow.apiKeyPrefix).toBe(`tok_${HASH8_A}`);
    expect(mcpRow.apiKeyName).toBe(`mcp-prod#${HASH8_A}`);
    expect(mcpRow.clientIp).toBe('10.0.0.5');
    expect(mcpRow.userAgent?.length).toBe(200);
    expect(mcpRow.userAgent).not.toContain('\n');

    const serialized = JSON.stringify(store.allRows);
    expect(serialized).not.toContain(RAW_TOKEN_A);
    expect(serialized).not.toContain(RAW_TOKEN_INVALID);
    expect(serialized).not.toContain('secret_query_val');
    expect(serialized).not.toContain('pw123');
    expect(serialized).not.toContain('topsecret');
    expect(serialized).not.toContain('must-not-appear');
  });

  it('serves 5 stats endpoints with exact percentiles, filters, key drilldown, and blocks Service Token with 403', async () => {
    const store = new InMemoryApiStatsStore();
    const serviceToken = new ServiceTokenAuthenticator({
      hashes: [`mcp-prod:${HASH_A}`, `worker:${HASH_B}`],
      tenantId: 'tenant-local',
    });
    const now = new Date('2026-11-28T12:00:00.000Z');
    const t = (minsAgo: number) => new Date(now.getTime() - minsAgo * 60_000);

    await store.insertBatch([
      {
        occurredAt: t(50),
        method: 'GET',
        routeTemplate: '/v1/tasks',
        statusCode: 200,
        durationMs: 10,
        authType: 'session',
        userId: 'local-dev-principal',
        apiKeyId: null,
        apiKeyPrefix: null,
        apiKeyName: null,
        authOutcome: 'ok',
        clientIp: '127.0.0.1',
        userAgent: 'web',
        errorCode: null,
      },
      {
        occurredAt: t(40),
        method: 'GET',
        routeTemplate: '/v1/tasks',
        statusCode: 200,
        durationMs: 20,
        authType: 'session',
        userId: 'local-dev-principal',
        apiKeyId: null,
        apiKeyPrefix: null,
        apiKeyName: null,
        authOutcome: 'ok',
        clientIp: '127.0.0.1',
        userAgent: 'web',
        errorCode: null,
      },
      {
        occurredAt: t(30),
        method: 'GET',
        routeTemplate: '/v1/tasks',
        statusCode: 500,
        durationMs: 100,
        authType: 'session',
        userId: 'local-dev-principal',
        apiKeyId: null,
        apiKeyPrefix: null,
        apiKeyName: null,
        authOutcome: 'error_5xx',
        clientIp: '127.0.0.1',
        userAgent: 'web',
        errorCode: 'INTERNAL_ERROR',
      },
      {
        occurredAt: t(20),
        method: 'POST',
        routeTemplate: '/mcp',
        statusCode: 200,
        durationMs: 40,
        authType: 'api_key',
        userId: null,
        apiKeyId: HASH8_A,
        apiKeyPrefix: `tok_${HASH8_A}`,
        apiKeyName: `mcp-prod#${HASH8_A}`,
        authOutcome: 'ok',
        clientIp: '10.0.0.2',
        userAgent: 'claude-code',
        errorCode: null,
      },
      {
        occurredAt: t(15),
        method: 'POST',
        routeTemplate: '/mcp',
        statusCode: 200,
        durationMs: 80,
        authType: 'api_key',
        userId: null,
        apiKeyId: HASH8_REVOKED,
        apiKeyPrefix: `tok_${HASH8_REVOKED}`,
        apiKeyName: `old-key#${HASH8_REVOKED}`,
        authOutcome: 'ok',
        clientIp: '10.0.0.3',
        userAgent: 'cli',
        errorCode: null,
      },
      {
        occurredAt: t(10),
        method: 'GET',
        routeTemplate: '/v1/api-stats/overview',
        statusCode: 403,
        durationMs: 5,
        authType: 'api_key',
        userId: null,
        apiKeyId: HASH8_A,
        apiKeyPrefix: `tok_${HASH8_A}`,
        apiKeyName: `mcp-prod#${HASH8_A}`,
        authOutcome: 'forbidden_403',
        clientIp: '10.0.0.2',
        userAgent: 'claude-code',
        errorCode: 'API_STATS_SERVICE_TOKEN_FORBIDDEN',
      },
      {
        occurredAt: t(5),
        method: 'POST',
        routeTemplate: '/mcp',
        statusCode: 401,
        durationMs: 3,
        authType: 'invalid_key',
        userId: null,
        apiKeyId: null,
        apiKeyPrefix: null,
        apiKeyName: null,
        authOutcome: 'unauthorized_401',
        clientIp: '10.0.0.99',
        userAgent: 'scanner',
        errorCode: 'MCP_AUTHENTICATION_REQUIRED',
      },
    ]);

    let consoleAuthed = true;
    const app = Fastify({ logger: false });
    registerApiStatsRoutes(app, {
      tenantId: 'tenant-local',
      store,
      serviceToken,
      now: () => now,
      authenticator: {
        authenticateRequest: () =>
          consoleAuthed ? { principalId: 'local-dev-principal', tenantId: 'tenant-local' } : undefined,
      },
    });

    // 1. Service Token must get 403 on all 5 endpoints
    for (const path of [
      '/v1/api-stats/overview',
      '/v1/api-stats/routes',
      '/v1/api-stats/errors',
      '/v1/api-stats/api-keys',
      `/v1/api-stats/api-keys/${HASH8_A}`,
    ]) {
      const res = await app.inject({
        method: 'GET',
        url: path,
        headers: { authorization: `Bearer ${RAW_TOKEN_A}` },
      });
      expect(res.statusCode, path).toBe(403);
    }

    // 2. Unauthenticated console gets 401
    consoleAuthed = false;
    const unauthRes = await app.inject({ method: 'GET', url: '/v1/api-stats/overview' });
    expect(unauthRes.statusCode).toBe(401);
    consoleAuthed = true;

    // 3. Overview + exact percentiles
    const overviewRes = await app.inject({ method: 'GET', url: '/v1/api-stats/overview?range=1h' });
    expect(overviewRes.statusCode).toBe(200);
    const overview = overviewRes.json();
    expect(overview.capabilities).toEqual({ has_api_keys: true, scope: 'global' });
    expect(overview.summary.total_requests).toBe(7);
    // Durations sorted: [3, 5, 10, 20, 40, 80, 100] -> p50 = 20, p95 = 94 (idx 5.7: 80 + 0.7*(100-80) = 94)
    expect(overview.summary.p50_ms).toBe(20);
    expect(overview.summary.p95_ms).toBe(94);

    // 4. Routes sorting
    const routesRes = await app.inject({ method: 'GET', url: '/v1/api-stats/routes?range=1h&sort=p95' });
    expect(routesRes.statusCode).toBe(200);
    const routes = routesRes.json().items;
    expect(routes[0].route_template).toBe('/v1/tasks');

    // 5. Errors endpoint
    const errorsRes = await app.inject({ method: 'GET', url: '/v1/api-stats/errors?range=1h' });
    expect(errorsRes.statusCode).toBe(200);
    expect(errorsRes.json().items.length).toBe(3);

    // 6. API keys summary & active/revoked status
    const keysRes = await app.inject({ method: 'GET', url: '/v1/api-stats/api-keys?range=1h' });
    expect(keysRes.statusCode).toBe(200);
    const keysBody = keysRes.json();
    expect(keysBody.summary).toEqual({
      total_key_requests: 3,
      active_key_count: 2,
      unauthorized_401_count: 1,
      forbidden_403_count: 1,
    });
    const itemA = keysBody.items.find((i: { api_key_id: string }) => i.api_key_id === HASH8_A);
    const itemRevoked = keysBody.items.find((i: { api_key_id: string }) => i.api_key_id === HASH8_REVOKED);
    expect(itemA.status).toBe('active');
    expect(itemRevoked.status).toBe('revoked');

    // 7. Single key drill-down + __invalid__ drill-down
    const detailA = await app.inject({ method: 'GET', url: `/v1/api-stats/api-keys/${HASH8_A}?range=1h` });
    expect(detailA.statusCode).toBe(200);
    expect(detailA.json().key.total_requests).toBe(2);
    expect(detailA.json().recent_errors.length).toBe(1);

    const detailInvalid = await app.inject({ method: 'GET', url: '/v1/api-stats/api-keys/__invalid__?range=1h' });
    expect(detailInvalid.statusCode).toBe(200);
    expect(detailInvalid.json().key.status).toBe('invalid');
    expect(detailInvalid.json().key.total_requests).toBe(1);

    await app.close();
  });

  it('deletes expired rows beyond 30-day TTL while keeping recent rows', async () => {
    const store = new InMemoryApiStatsStore();
    const now = new Date('2026-11-28T12:00:00.000Z');
    const oldDate = new Date(now.getTime() - 31 * 86_400_000);
    const recentDate = new Date(now.getTime() - 5 * 86_400_000);

    await store.insertBatch([
      {
        occurredAt: oldDate,
        method: 'GET',
        routeTemplate: '/v1/tasks',
        statusCode: 200,
        durationMs: 10,
        authType: 'session',
        userId: 'u1',
        apiKeyId: null,
        apiKeyPrefix: null,
        apiKeyName: null,
        authOutcome: 'ok',
        clientIp: '127.0.0.1',
        userAgent: 'ua',
        errorCode: null,
      },
      {
        occurredAt: recentDate,
        method: 'GET',
        routeTemplate: '/v1/tasks',
        statusCode: 200,
        durationMs: 15,
        authType: 'session',
        userId: 'u1',
        apiKeyId: null,
        apiKeyPrefix: null,
        apiKeyName: null,
        authOutcome: 'ok',
        clientIp: '127.0.0.1',
        userAgent: 'ua',
        errorCode: null,
      },
    ]);

    const collector = new ApiStatsCollector({ store, retentionDays: 30, now: () => now });
    const deleted = await collector.cleanupExpired(now);
    expect(deleted).toBe(1);
    expect(store.allRows.length).toBe(1);
    expect(store.allRows[0]!.occurredAt.toISOString()).toBe(recentDate.toISOString());

    const win = resolveStatsWindow({ range: '7d' }, now);
    expect(win.bucketSeconds).toBe(86_400);
  });
});
