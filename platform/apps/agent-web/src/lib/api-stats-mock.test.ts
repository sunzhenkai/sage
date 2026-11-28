import { describe, expect, it } from 'vitest';
import { mockSend } from './mock';
import type {
  ApiStatsKeyDetailResponse,
  ApiStatsKeysResponse,
  ApiStatsOverview,
  ApiStatsRouteItem,
} from './types';

describe('api-stats mock endpoints', () => {
  it('returns overview, routes, errors, api-keys, and __invalid__ drilldown', () => {
    const overview = mockSend('GET', '/v1/api-stats/overview') as ApiStatsOverview;
    expect(overview.capabilities.has_api_keys).toBe(true);
    expect(overview.summary.total_requests).toBeGreaterThan(0);
    expect(overview.series.length).toBeGreaterThan(0);

    const routes = mockSend('GET', '/v1/api-stats/routes', undefined, { sort: 'p95' }) as { items: ApiStatsRouteItem[] };
    expect(routes.items.length).toBeGreaterThan(0);
    expect(routes.items[0]!.p95_ms).toBeGreaterThanOrEqual(routes.items[1]!.p95_ms);

    const keys = mockSend('GET', '/v1/api-stats/api-keys') as ApiStatsKeysResponse;
    expect(keys.summary.active_key_count).toBeGreaterThan(0);
    expect(keys.items.some((i) => i.status === 'active')).toBe(true);
    expect(keys.items.some((i) => i.status === 'revoked')).toBe(true);

    const invalid = mockSend('GET', '/v1/api-stats/api-keys/__invalid__') as ApiStatsKeyDetailResponse;
    expect(invalid.key.status).toBe('invalid');
    expect(invalid.recent_errors.length).toBeGreaterThan(0);
  });
});
