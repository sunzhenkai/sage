import { Pool, type PoolConfig, type QueryResultRow } from 'pg';
import { loadApiStatsMigration } from './migrations.js';
import type {
  ApiAccessLogEntry,
  ApiStatsAuthOutcome,
  ApiStatsAuthType,
  ApiStatsErrorItem,
  ApiStatsKeyDetailResponse,
  ApiStatsKeyItem,
  ApiStatsKeysResponse,
  ApiStatsOverviewResponse,
  ApiStatsQueryFilter,
  ApiStatsRouteItem,
  ApiStatsRouteSort,
  ApiStatsStatusClass,
  ApiStatsStore,
  ApiStatsWindow,
} from './types.js';

const RANGE_MS: Record<NonNullable<ApiStatsQueryFilter['range']>, number> = {
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

export function resolveStatsWindow(filter: ApiStatsQueryFilter, now: Date = new Date()): ApiStatsWindow {
  const parsedTo = filter.to ? new Date(filter.to) : now;
  const to = Number.isNaN(parsedTo.getTime()) ? now : parsedTo;
  let from: Date;
  if (filter.from) {
    const parsedFrom = new Date(filter.from);
    from = Number.isNaN(parsedFrom.getTime()) ? new Date(to.getTime() - RANGE_MS['24h']) : parsedFrom;
  } else {
    const range = filter.range ?? '24h';
    from = new Date(to.getTime() - (RANGE_MS[range] ?? RANGE_MS['24h']));
  }
  if (from.getTime() > to.getTime()) {
    from = new Date(to.getTime() - RANGE_MS['24h']);
  }
  const spanMs = Math.max(1, to.getTime() - from.getTime());
  const bucketSeconds = spanMs <= 2 * 3_600_000 ? 60 : spanMs <= 48 * 3_600_000 ? 3_600 : 86_400;
  return { from, to, bucketSeconds };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = p * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return round2(sorted[lo]!);
  return round2(sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo));
}

function statusClassOf(code: number): ApiStatsStatusClass {
  if (code >= 500) return '5xx';
  if (code >= 400) return '4xx';
  if (code >= 300) return '3xx';
  return '2xx';
}

function bucketIso(tsMs: number, bucketSeconds: number): string {
  const bucketMs = bucketSeconds * 1000;
  return new Date(Math.floor(tsMs / bucketMs) * bucketMs).toISOString();
}

function withoutKeyFilter(filter: ApiStatsQueryFilter): ApiStatsQueryFilter {
  const { auth_type: _a, api_key_id: _k, ...rest } = filter;
  void _a;
  void _k;
  return rest;
}

function matchesFilter(entry: ApiAccessLogEntry, filter: ApiStatsQueryFilter, window: ApiStatsWindow): boolean {
  const t = entry.occurredAt.getTime();
  if (t < window.from.getTime() || t > window.to.getTime()) return false;
  if (filter.method && entry.method.toUpperCase() !== filter.method.toUpperCase()) return false;
  if (filter.route && entry.routeTemplate !== filter.route) return false;
  if (filter.status_class && statusClassOf(entry.statusCode) !== filter.status_class) return false;
  if (filter.auth_type && entry.authType !== filter.auth_type) return false;
  if (filter.api_key_id && entry.apiKeyId !== filter.api_key_id) return false;
  return true;
}

interface StoredMemoryRow extends ApiAccessLogEntry {
  readonly id: number;
}

function buildSeries(rows: readonly ApiAccessLogEntry[], bucketSeconds: number) {
  const map = new Map<string, { total: number; error4xx: number; error5xx: number; durations: number[] }>();
  for (const row of rows) {
    const key = bucketIso(row.occurredAt.getTime(), bucketSeconds);
    let b = map.get(key);
    if (!b) {
      b = { total: 0, error4xx: 0, error5xx: 0, durations: [] };
      map.set(key, b);
    }
    b.total += 1;
    if (row.statusCode >= 400 && row.statusCode < 500) b.error4xx += 1;
    if (row.statusCode >= 500) b.error5xx += 1;
    b.durations.push(row.durationMs);
  }
  return [...map.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, b]) => {
      b.durations.sort((x, y) => x - y);
      return {
        bucket,
        total: b.total,
        error_4xx: b.error4xx,
        error_5xx: b.error5xx,
        p95_ms: percentile(b.durations, 0.95),
      };
    });
}

function toErrorItem(row: StoredMemoryRow): ApiStatsErrorItem {
  return {
    id: row.id,
    occurred_at: row.occurredAt.toISOString(),
    method: row.method,
    route_template: row.routeTemplate,
    status_code: row.statusCode,
    duration_ms: row.durationMs,
    auth_type: row.authType,
    api_key_id: row.apiKeyId,
    api_key_prefix: row.apiKeyPrefix,
    auth_outcome: row.authOutcome,
    client_ip: row.clientIp,
    error_code: row.errorCode,
  };
}

export class InMemoryApiStatsStore implements ApiStatsStore {
  #seq = 0;
  #rows: StoredMemoryRow[] = [];

  async migrate(): Promise<void> {}

  async insertBatch(entries: readonly ApiAccessLogEntry[]): Promise<void> {
    for (const entry of entries) {
      this.#seq += 1;
      this.#rows.push({ ...entry, id: this.#seq });
    }
  }

  async deleteExpiredBefore(cutoff: Date, limit = 5000): Promise<number> {
    const cutoffMs = cutoff.getTime();
    let deleted = 0;
    const kept: StoredMemoryRow[] = [];
    for (const row of this.#rows) {
      if (deleted < limit && row.occurredAt.getTime() < cutoffMs) {
        deleted += 1;
      } else {
        kept.push(row);
      }
    }
    this.#rows = kept;
    return deleted;
  }

  get allRows(): readonly StoredMemoryRow[] {
    return this.#rows;
  }

  async getOverview(filter: ApiStatsQueryFilter, window: ApiStatsWindow): Promise<ApiStatsOverviewResponse> {
    const rows = this.#rows.filter((r) => matchesFilter(r, filter, window));
    const total = rows.length;
    const spanSeconds = Math.max(1, (window.to.getTime() - window.from.getTime()) / 1000);
    let okCount = 0;
    let err4xx = 0;
    let err5xx = 0;
    let durSum = 0;
    const durations: number[] = [];
    const routes = new Set<string>();
    const statusDist = new Map<ApiStatsStatusClass, number>([
      ['2xx', 0],
      ['3xx', 0],
      ['4xx', 0],
      ['5xx', 0],
    ]);
    const authDist = new Map<ApiStatsAuthType, number>([
      ['session', 0],
      ['api_key', 0],
      ['anonymous', 0],
      ['invalid_key', 0],
    ]);

    for (const row of rows) {
      if (row.statusCode < 400) okCount += 1;
      if (row.statusCode >= 400 && row.statusCode < 500) err4xx += 1;
      if (row.statusCode >= 500) err5xx += 1;
      durSum += row.durationMs;
      durations.push(row.durationMs);
      routes.add(`${row.method} ${row.routeTemplate}`);
      const sc = statusClassOf(row.statusCode);
      statusDist.set(sc, (statusDist.get(sc) ?? 0) + 1);
      authDist.set(row.authType, (authDist.get(row.authType) ?? 0) + 1);
    }
    durations.sort((a, b) => a - b);

    return {
      capabilities: { has_api_keys: true, scope: 'global' },
      summary: {
        total_requests: total,
        rps: round2(total / spanSeconds),
        success_rate: total === 0 ? 1 : round2(okCount / total),
        error_4xx_rate: total === 0 ? 0 : round2(err4xx / total),
        error_5xx_rate: total === 0 ? 0 : round2(err5xx / total),
        avg_duration_ms: total === 0 ? 0 : round2(durSum / total),
        p50_ms: percentile(durations, 0.5),
        p95_ms: percentile(durations, 0.95),
        p99_ms: percentile(durations, 0.99),
        active_routes: routes.size,
      },
      series: buildSeries(rows, window.bucketSeconds),
      status_distribution: (['2xx', '3xx', '4xx', '5xx'] as const).map((sc) => ({
        status_class: sc,
        count: statusDist.get(sc) ?? 0,
      })),
      auth_sources: (['session', 'api_key', 'anonymous', 'invalid_key'] as const).map((at) => ({
        auth_type: at,
        count: authDist.get(at) ?? 0,
      })),
    };
  }

  async getRoutes(
    filter: ApiStatsQueryFilter,
    window: ApiStatsWindow,
    sort: ApiStatsRouteSort,
    limit: number
  ): Promise<readonly ApiStatsRouteItem[]> {
    const rows = this.#rows.filter((r) => matchesFilter(r, filter, window));
    const grouped = new Map<string, { method: string; route: string; durations: number[]; err4: number; err5: number }>();
    for (const row of rows) {
      const key = `${row.method}\0${row.routeTemplate}`;
      let g = grouped.get(key);
      if (!g) {
        g = { method: row.method, route: row.routeTemplate, durations: [], err4: 0, err5: 0 };
        grouped.set(key, g);
      }
      g.durations.push(row.durationMs);
      if (row.statusCode >= 400 && row.statusCode < 500) g.err4 += 1;
      if (row.statusCode >= 500) g.err5 += 1;
    }
    const items: ApiStatsRouteItem[] = [...grouped.values()].map((g) => {
      g.durations.sort((a, b) => a - b);
      const count = g.durations.length;
      const sum = g.durations.reduce((acc, x) => acc + x, 0);
      return {
        method: g.method,
        route_template: g.route,
        count,
        error_4xx: g.err4,
        error_5xx: g.err5,
        error_rate: count === 0 ? 0 : round2((g.err4 + g.err5) / count),
        avg_ms: count === 0 ? 0 : round2(sum / count),
        p95_ms: percentile(g.durations, 0.95),
        p99_ms: percentile(g.durations, 0.99),
      };
    });
    items.sort((a, b) => {
      if (sort === 'error_rate') return b.error_rate - a.error_rate || b.count - a.count;
      if (sort === 'p95') return b.p95_ms - a.p95_ms || b.count - a.count;
      return b.count - a.count;
    });
    return items.slice(0, limit);
  }

  async getErrors(filter: ApiStatsQueryFilter, window: ApiStatsWindow, limit: number): Promise<readonly ApiStatsErrorItem[]> {
    return this.#rows
      .filter((r) => r.statusCode >= 400 && matchesFilter(r, filter, window))
      .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || b.id - a.id)
      .slice(0, limit)
      .map(toErrorItem);
  }

  async getApiKeys(
    filter: ApiStatsQueryFilter,
    window: ApiStatsWindow,
    activeKeyIds: ReadonlySet<string>
  ): Promise<ApiStatsKeysResponse> {
    const baseFilter: ApiStatsQueryFilter = withoutKeyFilter(filter);
    const rows = this.#rows.filter((r) => matchesFilter(r, baseFilter, window));
    let totalKeyRequests = 0;
    let unauthorized401 = 0;
    let forbidden403 = 0;
    const byKey = new Map<
      string,
      {
        prefix: string;
        name: string;
        userId: string | null;
        total: number;
        err4: number;
        err5: number;
        durations: number[];
        lastSeenMs: number;
      }
    >();

    for (const row of rows) {
      if (row.authOutcome === 'unauthorized_401' && (row.authType === 'invalid_key' || row.authType === 'api_key')) {
        unauthorized401 += 1;
      }
      if (row.authOutcome === 'forbidden_403' && row.authType === 'api_key') {
        forbidden403 += 1;
      }
      if (row.authType === 'api_key' && row.apiKeyId !== null) {
        totalKeyRequests += 1;
        let agg = byKey.get(row.apiKeyId);
        if (!agg) {
          agg = {
            prefix: row.apiKeyPrefix ?? `tok_${row.apiKeyId}`,
            name: row.apiKeyName ?? `service-token#${row.apiKeyId}`,
            userId: row.userId,
            total: 0,
            err4: 0,
            err5: 0,
            durations: [],
            lastSeenMs: row.occurredAt.getTime(),
          };
          byKey.set(row.apiKeyId, agg);
        }
        agg.total += 1;
        if (row.statusCode >= 400 && row.statusCode < 500) agg.err4 += 1;
        if (row.statusCode >= 500) agg.err5 += 1;
        agg.durations.push(row.durationMs);
        if (row.occurredAt.getTime() > agg.lastSeenMs) {
          agg.lastSeenMs = row.occurredAt.getTime();
          if (row.apiKeyName) agg.name = row.apiKeyName;
        }
      }
    }

    const items: ApiStatsKeyItem[] = [...byKey.entries()]
      .map(([keyId, agg]) => {
        agg.durations.sort((a, b) => a - b);
        return {
          api_key_id: keyId,
          api_key_prefix: agg.prefix,
          api_key_name: agg.name,
          user_id: agg.userId,
          status: (activeKeyIds.has(keyId) ? 'active' : 'revoked') as 'active' | 'revoked',
          total_requests: agg.total,
          share_rate: totalKeyRequests === 0 ? 0 : round2(agg.total / totalKeyRequests),
          error_4xx: agg.err4,
          error_5xx: agg.err5,
          p95_ms: percentile(agg.durations, 0.95),
          last_seen_at: new Date(agg.lastSeenMs).toISOString(),
        };
      })
      .sort((a, b) => b.total_requests - a.total_requests);

    return {
      summary: {
        total_key_requests: totalKeyRequests,
        active_key_count: activeKeyIds.size,
        unauthorized_401_count: unauthorized401,
        forbidden_403_count: forbidden403,
      },
      items,
    };
  }

  async getApiKeyDetail(
    keyId: string,
    filter: ApiStatsQueryFilter,
    window: ApiStatsWindow,
    activeKeyIds: ReadonlySet<string>
  ): Promise<ApiStatsKeyDetailResponse> {
    const isInvalid = keyId === '__invalid__';
    const baseFilter: ApiStatsQueryFilter = withoutKeyFilter(filter);
    const rows = this.#rows.filter((r) => {
      if (!matchesFilter(r, baseFilter, window)) return false;
      return isInvalid ? r.authType === 'invalid_key' : r.authType === 'api_key' && r.apiKeyId === keyId;
    });

    const durations = rows.map((r) => r.durationMs).sort((a, b) => a - b);
    let err4 = 0;
    let err5 = 0;
    let lastSeenMs = 0;
    let prefix = isInvalid ? 'invalid' : `tok_${keyId}`;
    let name = isInvalid ? 'Invalid / Revoked Bearer Attempts' : `service-token#${keyId}`;
    const routeMap = new Map<string, { method: string; route: string; durations: number[]; err4: number; err5: number }>();

    for (const row of rows) {
      if (row.statusCode >= 400 && row.statusCode < 500) err4 += 1;
      if (row.statusCode >= 500) err5 += 1;
      if (row.occurredAt.getTime() >= lastSeenMs) {
        lastSeenMs = row.occurredAt.getTime();
        if (!isInvalid && row.apiKeyPrefix) prefix = row.apiKeyPrefix;
        if (!isInvalid && row.apiKeyName) name = row.apiKeyName;
      }
      const rk = `${row.method}\0${row.routeTemplate}`;
      let rg = routeMap.get(rk);
      if (!rg) {
        rg = { method: row.method, route: row.routeTemplate, durations: [], err4: 0, err5: 0 };
        routeMap.set(rk, rg);
      }
      rg.durations.push(row.durationMs);
      if (row.statusCode >= 400 && row.statusCode < 500) rg.err4 += 1;
      if (row.statusCode >= 500) rg.err5 += 1;
    }

    const routeEntries = [...routeMap.values()].map((rg) => {
      rg.durations.sort((a, b) => a - b);
      const count = rg.durations.length;
      return {
        method: rg.method,
        route_template: rg.route,
        count,
        error_4xx: rg.err4,
        error_5xx: rg.err5,
        error_rate: count === 0 ? 0 : round2((rg.err4 + rg.err5) / count),
        p95_ms: percentile(rg.durations, 0.95),
      };
    });

    return {
      key: {
        api_key_id: keyId,
        api_key_prefix: prefix,
        api_key_name: name,
        status: isInvalid ? 'invalid' : activeKeyIds.has(keyId) ? 'active' : 'revoked',
        total_requests: rows.length,
        error_4xx: err4,
        error_5xx: err5,
        p95_ms: percentile(durations, 0.95),
        last_seen_at: lastSeenMs > 0 ? new Date(lastSeenMs).toISOString() : null,
      },
      series: buildSeries(rows, window.bucketSeconds),
      top_routes: [...routeEntries]
        .sort((a, b) => b.count - a.count)
        .slice(0, 20)
        .map(({ method, route_template, count, error_rate, p95_ms }) => ({ method, route_template, count, error_rate, p95_ms })),
      error_routes: routeEntries
        .filter((r) => r.error_4xx + r.error_5xx > 0)
        .sort((a, b) => b.error_4xx + b.error_5xx - (a.error_4xx + a.error_5xx))
        .slice(0, 20)
        .map(({ method, route_template, count, error_4xx, error_5xx }) => ({ method, route_template, count, error_4xx, error_5xx })),
      recent_errors: rows
        .filter((r) => r.statusCode >= 400)
        .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime() || b.id - a.id)
        .slice(0, 50)
        .map(toErrorItem),
    };
  }

  async close(): Promise<void> {}
}

function buildWhereClause(filter: ApiStatsQueryFilter, window: ApiStatsWindow, extraConditions: readonly string[] = []): { whereSql: string; values: unknown[] } {
  const conditions: string[] = ['occurred_at >= $1', 'occurred_at <= $2'];
  const values: unknown[] = [window.from.toISOString(), window.to.toISOString()];
  let idx = 3;

  if (filter.method) {
    conditions.push(`UPPER(method) = UPPER($${idx++})`);
    values.push(filter.method);
  }
  if (filter.route) {
    conditions.push(`route_template = $${idx++}`);
    values.push(filter.route);
  }
  if (filter.status_class === '2xx') conditions.push('status_code >= 200 AND status_code < 300');
  else if (filter.status_class === '3xx') conditions.push('status_code >= 300 AND status_code < 400');
  else if (filter.status_class === '4xx') conditions.push('status_code >= 400 AND status_code < 500');
  else if (filter.status_class === '5xx') conditions.push('status_code >= 500');

  if (filter.auth_type) {
    conditions.push(`auth_type = $${idx++}`);
    values.push(filter.auth_type);
  }
  if (filter.api_key_id) {
    conditions.push(`api_key_id = $${idx++}`);
    values.push(filter.api_key_id);
  }
  for (const extra of extraConditions) conditions.push(extra);

  return { whereSql: conditions.join(' AND '), values };
}

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const isoStr = (v: Date | string): string => (v instanceof Date ? v.toISOString() : new Date(v).toISOString());

export class PostgresApiStatsStore implements ApiStatsStore {
  readonly pool: Pool;

  constructor(config: PoolConfig | Pool) {
    this.pool = config instanceof Pool ? config : new Pool(config);
  }

  async migrate(): Promise<void> {
    const migration = await loadApiStatsMigration();
    const client = await this.pool.connect();
    try {
      await client.query("SELECT pg_advisory_lock(hashtextextended('sage-schema-migration:api-stats', 0))");
      await client.query(migration.sql);
    } finally {
      await client.query("SELECT pg_advisory_unlock(hashtextextended('sage-schema-migration:api-stats', 0))").catch(() => undefined);
      client.release();
    }
  }

  async insertBatch(entries: readonly ApiAccessLogEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const cols = 14;
    const placeholders: string[] = [];
    const values: unknown[] = [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i]!;
      const base = i * cols;
      placeholders.push(
        `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14})`
      );
      values.push(
        e.occurredAt.toISOString(),
        e.method,
        e.routeTemplate,
        e.statusCode,
        e.durationMs,
        e.authType,
        e.userId,
        e.apiKeyId,
        e.apiKeyPrefix,
        e.apiKeyName,
        e.authOutcome,
        e.clientIp,
        e.userAgent,
        e.errorCode
      );
    }
    await this.pool.query(
      `INSERT INTO api_access_logs (
        occurred_at, method, route_template, status_code, duration_ms,
        auth_type, user_id, api_key_id, api_key_prefix, api_key_name,
        auth_outcome, client_ip, user_agent, error_code
      ) VALUES ${placeholders.join(',')}`,
      values
    );
  }

  async deleteExpiredBefore(cutoff: Date, limit = 5000): Promise<number> {
    const res = await this.pool.query(
      `DELETE FROM api_access_logs
       WHERE id IN (
         SELECT id FROM api_access_logs WHERE occurred_at < $1 ORDER BY occurred_at ASC LIMIT $2
       )`,
      [cutoff.toISOString(), limit]
    );
    return res.rowCount ?? 0;
  }

  async getOverview(filter: ApiStatsQueryFilter, window: ApiStatsWindow): Promise<ApiStatsOverviewResponse> {
    const { whereSql, values } = buildWhereClause(filter, window);
    const spanSeconds = Math.max(1, (window.to.getTime() - window.from.getTime()) / 1000);

    const summaryRes = await this.pool.query<QueryResultRow>(
      `SELECT
        COUNT(*)::int AS total_requests,
        COUNT(*) FILTER (WHERE status_code < 400)::int AS ok_count,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS err4_count,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS err5_count,
        COALESCE(AVG(duration_ms), 0)::float8 AS avg_duration_ms,
        COALESCE(PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p50_ms,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms,
        COALESCE(PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p99_ms,
        COUNT(DISTINCT (method || ' ' || route_template))::int AS active_routes
      FROM api_access_logs WHERE ${whereSql}`,
      values
    );
    const s = summaryRes.rows[0] ?? {};
    const total = num(s.total_requests);

    const seriesRes = await this.pool.query<QueryResultRow>(
      `SELECT
        to_timestamp(floor(extract(epoch from occurred_at) / $${values.length + 1}) * $${values.length + 1}) AT TIME ZONE 'UTC' AS bucket,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms
      FROM api_access_logs
      WHERE ${whereSql}
      GROUP BY 1
      ORDER BY 1 ASC`,
      [...values, window.bucketSeconds]
    );

    const statusRes = await this.pool.query<QueryResultRow>(
      `SELECT
        CASE
          WHEN status_code >= 500 THEN '5xx'
          WHEN status_code >= 400 THEN '4xx'
          WHEN status_code >= 300 THEN '3xx'
          ELSE '2xx'
        END AS status_class,
        COUNT(*)::int AS count
      FROM api_access_logs
      WHERE ${whereSql}
      GROUP BY 1`,
      values
    );
    const statusMap = new Map<string, number>(statusRes.rows.map((r) => [String(r.status_class), num(r.count)]));

    const authRes = await this.pool.query<QueryResultRow>(
      `SELECT auth_type, COUNT(*)::int AS count FROM api_access_logs WHERE ${whereSql} GROUP BY 1`,
      values
    );
    const authMap = new Map<string, number>(authRes.rows.map((r) => [String(r.auth_type), num(r.count)]));

    return {
      capabilities: { has_api_keys: true, scope: 'global' },
      summary: {
        total_requests: total,
        rps: round2(total / spanSeconds),
        success_rate: total === 0 ? 1 : round2(num(s.ok_count) / total),
        error_4xx_rate: total === 0 ? 0 : round2(num(s.err4_count) / total),
        error_5xx_rate: total === 0 ? 0 : round2(num(s.err5_count) / total),
        avg_duration_ms: round2(num(s.avg_duration_ms)),
        p50_ms: round2(num(s.p50_ms)),
        p95_ms: round2(num(s.p95_ms)),
        p99_ms: round2(num(s.p99_ms)),
        active_routes: num(s.active_routes),
      },
      series: seriesRes.rows.map((r) => ({
        bucket: new Date(String(r.bucket) + 'Z').toISOString(),
        total: num(r.total),
        error_4xx: num(r.error_4xx),
        error_5xx: num(r.error_5xx),
        p95_ms: round2(num(r.p95_ms)),
      })),
      status_distribution: (['2xx', '3xx', '4xx', '5xx'] as const).map((sc) => ({
        status_class: sc,
        count: statusMap.get(sc) ?? 0,
      })),
      auth_sources: (['session', 'api_key', 'anonymous', 'invalid_key'] as const).map((at) => ({
        auth_type: at,
        count: authMap.get(at) ?? 0,
      })),
    };
  }

  async getRoutes(
    filter: ApiStatsQueryFilter,
    window: ApiStatsWindow,
    sort: ApiStatsRouteSort,
    limit: number
  ): Promise<readonly ApiStatsRouteItem[]> {
    const { whereSql, values } = buildWhereClause(filter, window);
    const orderSql =
      sort === 'error_rate'
        ? 'error_rate DESC, count DESC'
        : sort === 'p95'
          ? 'p95_ms DESC, count DESC'
          : 'count DESC';
    const res = await this.pool.query<QueryResultRow>(
      `SELECT
        method,
        route_template,
        COUNT(*)::int AS count,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx,
        CASE WHEN COUNT(*) = 0 THEN 0 ELSE (COUNT(*) FILTER (WHERE status_code >= 400))::float8 / COUNT(*)::float8 END AS error_rate,
        COALESCE(AVG(duration_ms), 0)::float8 AS avg_ms,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms,
        COALESCE(PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p99_ms
      FROM api_access_logs
      WHERE ${whereSql}
      GROUP BY method, route_template
      ORDER BY ${orderSql}
      LIMIT $${values.length + 1}`,
      [...values, limit]
    );
    return res.rows.map((r) => ({
      method: String(r.method),
      route_template: String(r.route_template),
      count: num(r.count),
      error_4xx: num(r.error_4xx),
      error_5xx: num(r.error_5xx),
      error_rate: round2(num(r.error_rate)),
      avg_ms: round2(num(r.avg_ms)),
      p95_ms: round2(num(r.p95_ms)),
      p99_ms: round2(num(r.p99_ms)),
    }));
  }

  async getErrors(filter: ApiStatsQueryFilter, window: ApiStatsWindow, limit: number): Promise<readonly ApiStatsErrorItem[]> {
    const { whereSql, values } = buildWhereClause(filter, window, ['status_code >= 400']);
    const res = await this.pool.query<QueryResultRow>(
      `SELECT id, occurred_at, method, route_template, status_code, duration_ms, auth_type,
              api_key_id, api_key_prefix, auth_outcome, client_ip, error_code
       FROM api_access_logs
       WHERE ${whereSql}
       ORDER BY occurred_at DESC, id DESC
       LIMIT $${values.length + 1}`,
      [...values, limit]
    );
    return res.rows.map((r) => ({
      id: num(r.id),
      occurred_at: isoStr(r.occurred_at as Date | string),
      method: String(r.method),
      route_template: String(r.route_template),
      status_code: num(r.status_code),
      duration_ms: num(r.duration_ms),
      auth_type: r.auth_type as ApiStatsAuthType,
      api_key_id: r.api_key_id === null ? null : String(r.api_key_id),
      api_key_prefix: r.api_key_prefix === null ? null : String(r.api_key_prefix),
      auth_outcome: r.auth_outcome as ApiStatsAuthOutcome,
      client_ip: r.client_ip === null ? null : String(r.client_ip),
      error_code: r.error_code === null ? null : String(r.error_code),
    }));
  }

  async getApiKeys(
    filter: ApiStatsQueryFilter,
    window: ApiStatsWindow,
    activeKeyIds: ReadonlySet<string>
  ): Promise<ApiStatsKeysResponse> {
    const baseFilter: ApiStatsQueryFilter = withoutKeyFilter(filter);
    const { whereSql, values } = buildWhereClause(baseFilter, window);

    const summaryRes = await this.pool.query<QueryResultRow>(
      `SELECT
        COUNT(*) FILTER (WHERE auth_type = 'api_key' AND api_key_id IS NOT NULL)::int AS total_key_requests,
        COUNT(*) FILTER (WHERE auth_outcome = 'unauthorized_401' AND auth_type IN ('invalid_key', 'api_key'))::int AS unauthorized_401_count,
        COUNT(*) FILTER (WHERE auth_outcome = 'forbidden_403' AND auth_type = 'api_key')::int AS forbidden_403_count
      FROM api_access_logs WHERE ${whereSql}`,
      values
    );
    const sumRow = summaryRes.rows[0] ?? {};
    const totalKeyRequests = num(sumRow.total_key_requests);

    const itemsRes = await this.pool.query<QueryResultRow>(
      `SELECT
        api_key_id,
        MAX(api_key_prefix) AS api_key_prefix,
        MAX(api_key_name) AS api_key_name,
        MAX(user_id) AS user_id,
        COUNT(*)::int AS total_requests,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms,
        MAX(occurred_at) AS last_seen_at
      FROM api_access_logs
      WHERE ${whereSql} AND auth_type = 'api_key' AND api_key_id IS NOT NULL
      GROUP BY api_key_id
      ORDER BY total_requests DESC`,
      values
    );

    return {
      summary: {
        total_key_requests: totalKeyRequests,
        active_key_count: activeKeyIds.size,
        unauthorized_401_count: num(sumRow.unauthorized_401_count),
        forbidden_403_count: num(sumRow.forbidden_403_count),
      },
      items: itemsRes.rows.map((r) => {
        const keyId = String(r.api_key_id);
        const total = num(r.total_requests);
        return {
          api_key_id: keyId,
          api_key_prefix: r.api_key_prefix ? String(r.api_key_prefix) : `tok_${keyId}`,
          api_key_name: r.api_key_name ? String(r.api_key_name) : `service-token#${keyId}`,
          user_id: r.user_id === null ? null : String(r.user_id),
          status: activeKeyIds.has(keyId) ? 'active' : 'revoked',
          total_requests: total,
          share_rate: totalKeyRequests === 0 ? 0 : round2(total / totalKeyRequests),
          error_4xx: num(r.error_4xx),
          error_5xx: num(r.error_5xx),
          p95_ms: round2(num(r.p95_ms)),
          last_seen_at: isoStr(r.last_seen_at as Date | string),
        };
      }),
    };
  }

  async getApiKeyDetail(
    keyId: string,
    filter: ApiStatsQueryFilter,
    window: ApiStatsWindow,
    activeKeyIds: ReadonlySet<string>
  ): Promise<ApiStatsKeyDetailResponse> {
    const isInvalid = keyId === '__invalid__';
    const baseFilter: ApiStatsQueryFilter = withoutKeyFilter(filter);
    const { whereSql, values } = isInvalid
      ? buildWhereClause(baseFilter, window, ["auth_type = 'invalid_key'"])
      : buildWhereClause({ ...baseFilter, auth_type: 'api_key', api_key_id: keyId }, window);

    const keyRes = await this.pool.query<QueryResultRow>(
      `SELECT
        MAX(api_key_prefix) AS api_key_prefix,
        MAX(api_key_name) AS api_key_name,
        COUNT(*)::int AS total_requests,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms,
        MAX(occurred_at) AS last_seen_at
      FROM api_access_logs WHERE ${whereSql}`,
      values
    );
    const k = keyRes.rows[0] ?? {};

    const seriesRes = await this.pool.query<QueryResultRow>(
      `SELECT
        to_timestamp(floor(extract(epoch from occurred_at) / $${values.length + 1}) * $${values.length + 1}) AT TIME ZONE 'UTC' AS bucket,
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms
      FROM api_access_logs WHERE ${whereSql}
      GROUP BY 1 ORDER BY 1 ASC`,
      [...values, window.bucketSeconds]
    );

    const routesRes = await this.pool.query<QueryResultRow>(
      `SELECT
        method, route_template, COUNT(*)::int AS count,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx,
        CASE WHEN COUNT(*) = 0 THEN 0 ELSE (COUNT(*) FILTER (WHERE status_code >= 400))::float8 / COUNT(*)::float8 END AS error_rate,
        COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms), 0)::float8 AS p95_ms
      FROM api_access_logs WHERE ${whereSql}
      GROUP BY method, route_template
      ORDER BY count DESC
      LIMIT 20`,
      values
    );

    const errRoutesRes = await this.pool.query<QueryResultRow>(
      `SELECT
        method, route_template, COUNT(*)::int AS count,
        COUNT(*) FILTER (WHERE status_code >= 400 AND status_code < 500)::int AS error_4xx,
        COUNT(*) FILTER (WHERE status_code >= 500)::int AS error_5xx
      FROM api_access_logs WHERE ${whereSql} AND status_code >= 400
      GROUP BY method, route_template
      ORDER BY (COUNT(*) FILTER (WHERE status_code >= 400)) DESC
      LIMIT 20`,
      values
    );

    const recentErrorsRes = await this.pool.query<QueryResultRow>(
      `SELECT id, occurred_at, method, route_template, status_code, duration_ms, auth_type,
              api_key_id, api_key_prefix, auth_outcome, client_ip, error_code
       FROM api_access_logs WHERE ${whereSql} AND status_code >= 400
       ORDER BY occurred_at DESC, id DESC
       LIMIT 50`,
      values
    );

    return {
      key: {
        api_key_id: keyId,
        api_key_prefix: isInvalid ? 'invalid' : k.api_key_prefix ? String(k.api_key_prefix) : `tok_${keyId}`,
        api_key_name: isInvalid ? 'Invalid / Revoked Bearer Attempts' : k.api_key_name ? String(k.api_key_name) : `service-token#${keyId}`,
        status: isInvalid ? 'invalid' : activeKeyIds.has(keyId) ? 'active' : 'revoked',
        total_requests: num(k.total_requests),
        error_4xx: num(k.error_4xx),
        error_5xx: num(k.error_5xx),
        p95_ms: round2(num(k.p95_ms)),
        last_seen_at: k.last_seen_at ? isoStr(k.last_seen_at as Date | string) : null,
      },
      series: seriesRes.rows.map((r) => ({
        bucket: new Date(String(r.bucket) + 'Z').toISOString(),
        total: num(r.total),
        error_4xx: num(r.error_4xx),
        error_5xx: num(r.error_5xx),
        p95_ms: round2(num(r.p95_ms)),
      })),
      top_routes: routesRes.rows.map((r) => ({
        method: String(r.method),
        route_template: String(r.route_template),
        count: num(r.count),
        error_rate: round2(num(r.error_rate)),
        p95_ms: round2(num(r.p95_ms)),
      })),
      error_routes: errRoutesRes.rows.map((r) => ({
        method: String(r.method),
        route_template: String(r.route_template),
        count: num(r.count),
        error_4xx: num(r.error_4xx),
        error_5xx: num(r.error_5xx),
      })),
      recent_errors: recentErrorsRes.rows.map((r) => ({
        id: num(r.id),
        occurred_at: isoStr(r.occurred_at as Date | string),
        method: String(r.method),
        route_template: String(r.route_template),
        status_code: num(r.status_code),
        duration_ms: num(r.duration_ms),
        auth_type: r.auth_type as ApiStatsAuthType,
        api_key_id: r.api_key_id === null ? null : String(r.api_key_id),
        api_key_prefix: r.api_key_prefix === null ? null : String(r.api_key_prefix),
        auth_outcome: r.auth_outcome as ApiStatsAuthOutcome,
        client_ip: r.client_ip === null ? null : String(r.client_ip),
        error_code: r.error_code === null ? null : String(r.error_code),
      })),
    };
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
