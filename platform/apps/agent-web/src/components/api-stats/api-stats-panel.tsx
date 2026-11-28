import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, KeyRound, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import { AreaTrend, BarList, GhostChart, LineTrend, useChartTheme } from '@/components/charts';
import { ViewTab, ViewTabs } from '@/components/layout/app-shell';
import { SettingsCard } from '@/components/layout/settings-shell';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type {
  ApiStatsAuthType,
  ApiStatsQuery,
  ApiStatsRange,
  ApiStatsRouteSort,
  ApiStatsStatusClass,
} from '@/lib/types';

type StatsTab = 'overview' | 'api-keys';
const RANGES: readonly ApiStatsRange[] = ['1h', '24h', '7d', '30d'];
const METHODS = ['', 'GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
const STATUS_CLASSES: readonly ('' | ApiStatsStatusClass)[] = ['', '2xx', '3xx', '4xx', '5xx'];
const AUTH_TYPES: readonly ('' | ApiStatsAuthType)[] = ['', 'session', 'api_key', 'anonymous', 'invalid_key'];

function formatBucket(isoStr: string, range: ApiStatsRange): string {
  const d = new Date(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  if (range === '1h' || range === '24h') {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function KpiCard({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-[8px] border border-line bg-panel px-3.5 py-2.5">
      <div className="text-[11.5px] text-muted">{label}</div>
      <div className="mt-1 text-[20px] font-semibold tracking-tight text-ink tabular-nums">{value}</div>
      {hint ? <div className="mt-0.5 text-[11px] text-muted tabular-nums">{hint}</div> : null}
    </div>
  );
}

export function ApiStatsPanel() {
  const t = useT();
  const theme = useChartTheme();
  const [tab, setTab] = useState<StatsTab>('overview');
  const [range, setRange] = useState<ApiStatsRange>('24h');
  const [method, setMethod] = useState('');
  const [statusClass, setStatusClass] = useState<'' | ApiStatsStatusClass>('');
  const [authType, setAuthType] = useState<'' | ApiStatsAuthType>('');
  const [routeFilter, setRouteFilter] = useState('');
  const [sort, setSort] = useState<ApiStatsRouteSort>('count');
  const [selectedKeyId, setSelectedKeyId] = useState<string | null>(null);

  const query: ApiStatsQuery = {
    range,
    ...(method ? { method } : {}),
    ...(statusClass ? { status_class: statusClass } : {}),
    ...(authType ? { auth_type: authType } : {}),
    ...(routeFilter.trim() ? { route: routeFilter.trim() } : {}),
  };

  const overviewQuery = useQuery({
    queryKey: ['api-stats', 'overview', query],
    queryFn: () => api.apiStats.overview(query),
    enabled: tab === 'overview',
  });
  const routesQuery = useQuery({
    queryKey: ['api-stats', 'routes', query, sort],
    queryFn: () => api.apiStats.routes({ ...query, sort, limit: 50 }),
    enabled: tab === 'overview',
  });
  const errorsQuery = useQuery({
    queryKey: ['api-stats', 'errors', query],
    queryFn: () => api.apiStats.errors({ ...query, limit: 50 }),
    enabled: tab === 'overview',
  });
  const keysQuery = useQuery({
    queryKey: ['api-stats', 'api-keys', range, method, statusClass, routeFilter],
    queryFn: () => api.apiStats.apiKeys(query),
    enabled: tab === 'api-keys' && selectedKeyId === null,
  });
  const keyDetailQuery = useQuery({
    queryKey: ['api-stats', 'api-key-detail', selectedKeyId, range, method, statusClass, routeFilter],
    queryFn: () => api.apiStats.apiKeyDetail(selectedKeyId!, query),
    enabled: tab === 'api-keys' && selectedKeyId !== null,
  });

  const overview = overviewQuery.data;
  const routes = routesQuery.data?.items ?? [];
  const errors = errorsQuery.data?.items ?? [];
  const keys = keysQuery.data;
  const keyDetail = keyDetailQuery.data;

  const seriesData = (overview?.series ?? []).map((b) => ({
    label: formatBucket(b.bucket, range),
    total: b.total,
    error_4xx: b.error_4xx,
    error_5xx: b.error_5xx,
    p95_ms: b.p95_ms,
  }));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <ViewTabs>
          <ViewTab active={tab === 'overview'} onClick={() => { setTab('overview'); setSelectedKeyId(null); }}>
            {t('settings.apiStats.tabs.overview')}
          </ViewTab>
          <ViewTab active={tab === 'api-keys'} onClick={() => setTab('api-keys')}>
            {t('settings.apiStats.tabs.apiKeys')}
          </ViewTab>
        </ViewTabs>

        <ViewTabs>
          {RANGES.map((r) => (
            <ViewTab key={r} active={range === r} onClick={() => setRange(r)}>
              {r}
            </ViewTab>
          ))}
        </ViewTabs>

        <div className="flex-1" />

        <select
          aria-label={t('settings.apiStats.filters.methodAll')}
          className="h-8 rounded-[7px] border border-line bg-panel px-2 text-[12px] text-ink"
          value={method}
          onChange={(e) => setMethod(e.target.value)}
        >
          {METHODS.map((m) => (
            <option key={m || 'all'} value={m}>
              {m || t('settings.apiStats.filters.methodAll')}
            </option>
          ))}
        </select>

        <select
          aria-label={t('settings.apiStats.filters.statusAll')}
          className="h-8 rounded-[7px] border border-line bg-panel px-2 text-[12px] text-ink"
          value={statusClass}
          onChange={(e) => setStatusClass(e.target.value as '' | ApiStatsStatusClass)}
        >
          {STATUS_CLASSES.map((sc) => (
            <option key={sc || 'all'} value={sc}>
              {sc || t('settings.apiStats.filters.statusAll')}
            </option>
          ))}
        </select>

        {tab === 'overview' ? (
          <select
            aria-label={t('settings.apiStats.filters.authAll')}
            className="h-8 rounded-[7px] border border-line bg-panel px-2 text-[12px] text-ink"
            value={authType}
            onChange={(e) => setAuthType(e.target.value as '' | ApiStatsAuthType)}
          >
            {AUTH_TYPES.map((at) => (
              <option key={at || 'all'} value={at}>
                {at || t('settings.apiStats.filters.authAll')}
              </option>
            ))}
          </select>
        ) : null}

        <Input
          className="h-8 w-[200px] text-[12px]"
          placeholder={t('settings.apiStats.filters.routePlaceholder')}
          value={routeFilter}
          onChange={(e) => setRouteFilter(e.target.value)}
        />
        {routeFilter ? (
          <Button size="sm" variant="ghost" onClick={() => setRouteFilter('')}>
            {t('settings.apiStats.filters.clearRoute')}
          </Button>
        ) : null}
      </div>

      {tab === 'overview' ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <KpiCard
              label={t('settings.apiStats.kpi.totalRequests')}
              value={String(overview?.summary.total_requests ?? 0)}
              hint={`${overview?.summary.rps ?? 0} req/s`}
            />
            <KpiCard
              label={t('settings.apiStats.kpi.successRate')}
              value={pct(overview?.summary.success_rate ?? 1)}
              hint={`4xx ${pct(overview?.summary.error_4xx_rate ?? 0)} · 5xx ${pct(overview?.summary.error_5xx_rate ?? 0)}`}
            />
            <KpiCard
              label={t('settings.apiStats.kpi.p95Latency')}
              value={`${overview?.summary.p95_ms ?? 0} ms`}
              hint={`P50 ${overview?.summary.p50_ms ?? 0} · P99 ${overview?.summary.p99_ms ?? 0} ms`}
            />
            <KpiCard
              label={t('settings.apiStats.kpi.activeRoutes')}
              value={String(overview?.summary.active_routes ?? 0)}
              hint={`avg ${overview?.summary.avg_duration_ms ?? 0} ms`}
            />
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SettingsCard title={t('settings.apiStats.charts.trafficTitle')}>
              <div className="p-3">
                {seriesData.length > 0 ? (
                  <AreaTrend
                    data={seriesData}
                    height={190}
                    series={[
                      { key: 'total', label: t('settings.apiStats.charts.total'), color: theme.accent },
                      { key: 'error_4xx', label: t('settings.apiStats.charts.err4xx'), color: theme.amber },
                      { key: 'error_5xx', label: t('settings.apiStats.charts.err5xx'), color: theme.red },
                    ]}
                  />
                ) : (
                  <GhostChart height={190} label={t('settings.apiStats.tables.empty')} />
                )}
              </div>
            </SettingsCard>

            <SettingsCard title={t('settings.apiStats.charts.latencyTitle')}>
              <div className="p-3">
                {seriesData.length > 0 ? (
                  <LineTrend
                    data={seriesData}
                    height={190}
                    unit="ms"
                    series={[{ key: 'p95_ms', label: t('settings.apiStats.charts.p95'), color: theme.series[1] ?? theme.accent }]}
                  />
                ) : (
                  <GhostChart height={190} label={t('settings.apiStats.tables.empty')} />
                )}
              </div>
            </SettingsCard>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SettingsCard title={t('settings.apiStats.charts.statusSplit')}>
              <div className="p-3">
                <BarList
                  color={theme.accent}
                  items={(overview?.status_distribution ?? []).map((item) => ({
                    name: item.status_class,
                    value: item.count,
                    color: item.status_class === '5xx' ? theme.red : item.status_class === '4xx' ? theme.amber : theme.green,
                  }))}
                />
              </div>
            </SettingsCard>

            <SettingsCard title={t('settings.apiStats.charts.authSources')}>
              <div className="p-3">
                <BarList
                  color={theme.accent}
                  items={(overview?.auth_sources ?? []).map((item) => ({
                    name: item.auth_type,
                    value: item.count,
                    color: item.auth_type === 'invalid_key' ? theme.red : item.auth_type === 'api_key' ? theme.amber : theme.accent,
                  }))}
                />
              </div>
            </SettingsCard>
          </div>

          <SettingsCard title={t('settings.apiStats.tables.topRoutes')}>
            <div className="flex items-center gap-2 border-b border-line px-3 py-2">
              <ViewTabs>
                <ViewTab active={sort === 'count'} onClick={() => setSort('count')}>
                  {t('settings.apiStats.tables.sortByCount')}
                </ViewTab>
                <ViewTab active={sort === 'error_rate'} onClick={() => setSort('error_rate')}>
                  {t('settings.apiStats.tables.sortByErrorRate')}
                </ViewTab>
                <ViewTab active={sort === 'p95'} onClick={() => setSort('p95')}>
                  {t('settings.apiStats.tables.sortByP95')}
                </ViewTab>
              </ViewTabs>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px] tabular-nums">
                <thead className="border-b border-line text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.route')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.count')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.errorRate')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.avgMs')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.p95Ms')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.p99Ms')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {routes.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-muted">
                        {t('settings.apiStats.tables.empty')}
                      </td>
                    </tr>
                  ) : (
                    routes.map((r) => (
                      <tr
                        key={`${r.method}:${r.route_template}`}
                        className="cursor-pointer hover:bg-hover"
                        onClick={() => setRouteFilter(r.route_template)}
                      >
                        <td className="px-3 py-2 font-mono text-ink">
                          <span className="mr-2 text-[11px] font-semibold text-muted">{r.method}</span>
                          {r.route_template}
                        </td>
                        <td className="px-3 py-2 text-right text-ink">{r.count}</td>
                        <td className="px-3 py-2 text-right text-muted">{pct(r.error_rate)}</td>
                        <td className="px-3 py-2 text-right text-muted">{r.avg_ms} ms</td>
                        <td className="px-3 py-2 text-right text-ink">{r.p95_ms} ms</td>
                        <td className="px-3 py-2 text-right text-muted">{r.p99_ms} ms</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </SettingsCard>

          <SettingsCard title={t('settings.apiStats.tables.recentErrors')}>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px] tabular-nums">
                <thead className="border-b border-line text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.time')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.route')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.status')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.source')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.errorCode')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {errors.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="px-3 py-6 text-center text-muted">
                        {t('settings.apiStats.tables.empty')}
                      </td>
                    </tr>
                  ) : (
                    errors.map((e) => (
                      <tr key={e.id}>
                        <td className="px-3 py-2 text-muted">{new Date(e.occurred_at).toLocaleString()}</td>
                        <td className="px-3 py-2 font-mono text-ink">
                          <span className="mr-2 text-[11px] font-semibold text-muted">{e.method}</span>
                          {e.route_template}
                        </td>
                        <td className="px-3 py-2 text-red">{e.status_code}</td>
                        <td className="px-3 py-2 text-muted">{e.api_key_prefix ?? e.auth_type}</td>
                        <td className="px-3 py-2 font-mono text-muted">{e.error_code ?? '-'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </SettingsCard>
        </div>
      ) : selectedKeyId === null ? (
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <KpiCard label={t('settings.apiStats.kpi.totalKeyRequests')} value={String(keys?.summary.total_key_requests ?? 0)} />
            <KpiCard label={t('settings.apiStats.kpi.activeKeys')} value={String(keys?.summary.active_key_count ?? 0)} />
            <KpiCard label={t('settings.apiStats.kpi.unauthorized401')} value={String(keys?.summary.unauthorized_401_count ?? 0)} />
            <KpiCard label={t('settings.apiStats.kpi.forbidden403')} value={String(keys?.summary.forbidden_403_count ?? 0)} />
          </div>

          <div className="flex justify-end">
            <Button size="sm" variant="secondary" onClick={() => setSelectedKeyId('__invalid__')}>
              <ShieldAlert className="size-3.5" />
              {t('settings.apiStats.tables.inspectInvalid')}
            </Button>
          </div>

          <SettingsCard title={t('settings.apiStats.tables.tokens')}>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px] tabular-nums">
                <thead className="border-b border-line text-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.token')}</th>
                    <th className="px-3 py-2 font-medium">{t('settings.apiStats.tables.status')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.count')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.share')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.p95Ms')}</th>
                    <th className="px-3 py-2 text-right font-medium">{t('settings.apiStats.tables.lastSeen')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {(keys?.items ?? []).length === 0 ? (
                    <tr>
                      <td colSpan={6} className="px-3 py-6 text-center text-muted">
                        {t('settings.apiStats.tables.empty')}
                      </td>
                    </tr>
                  ) : (
                    (keys?.items ?? []).map((item) => (
                      <tr
                        key={item.api_key_id}
                        className="cursor-pointer hover:bg-hover"
                        onClick={() => setSelectedKeyId(item.api_key_id)}
                      >
                        <td className="px-3 py-2">
                          <div className="flex items-center gap-2">
                            <KeyRound className="size-3.5 text-muted" />
                            <span className="font-mono text-ink">{item.api_key_prefix}</span>
                            <span className="text-muted">{item.api_key_name}</span>
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          <span className={item.status === 'active' ? 'text-green' : 'text-amber'}>{item.status}</span>
                        </td>
                        <td className="px-3 py-2 text-right text-ink">{item.total_requests}</td>
                        <td className="px-3 py-2 text-right text-muted">{pct(item.share_rate)}</td>
                        <td className="px-3 py-2 text-right text-ink">{item.p95_ms} ms</td>
                        <td className="px-3 py-2 text-right text-muted">{new Date(item.last_seen_at).toLocaleString()}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </SettingsCard>
        </div>
      ) : (
        <div className="space-y-4">
          <div className="flex items-center gap-3">
            <Button size="sm" variant="secondary" onClick={() => setSelectedKeyId(null)}>
              <ArrowLeft className="size-3.5" />
              {t('settings.apiStats.tables.backToList')}
            </Button>
            <span className="font-mono text-[13px] font-medium text-ink">
              {keyDetail?.key.api_key_prefix ?? selectedKeyId}
            </span>
            <span className="text-[12.5px] text-muted">{keyDetail?.key.api_key_name}</span>
          </div>

          <SettingsCard title={t('settings.apiStats.tables.drilldownTitle')}>
            <div className="p-3">
              {keyDetail && keyDetail.series.length > 0 ? (
                <AreaTrend
                  data={keyDetail.series.map((b) => ({
                    label: formatBucket(b.bucket, range),
                    total: b.total,
                    error_4xx: b.error_4xx,
                    error_5xx: b.error_5xx,
                  }))}
                  height={180}
                  series={[
                    { key: 'total', label: t('settings.apiStats.charts.total'), color: theme.accent },
                    { key: 'error_4xx', label: t('settings.apiStats.charts.err4xx'), color: theme.amber },
                    { key: 'error_5xx', label: t('settings.apiStats.charts.err5xx'), color: theme.red },
                  ]}
                />
              ) : (
                <GhostChart height={180} label={t('settings.apiStats.tables.empty')} />
              )}
            </div>
          </SettingsCard>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SettingsCard title={t('settings.apiStats.tables.topRoutesForKey')}>
              <div className="p-3">
                <BarList
                  color={theme.accent}
                  items={(keyDetail?.top_routes ?? []).map((r) => ({
                    name: `${r.method} ${r.route_template}`,
                    value: r.count,
                  }))}
                />
              </div>
            </SettingsCard>

            <SettingsCard title={t('settings.apiStats.tables.errorRoutesForKey')}>
              <div className="p-3">
                <BarList
                  color={theme.red}
                  items={(keyDetail?.error_routes ?? []).map((r) => ({
                    name: `${r.method} ${r.route_template}`,
                    value: r.error_4xx + r.error_5xx,
                  }))}
                />
              </div>
            </SettingsCard>
          </div>
        </div>
      )}
    </div>
  );
}
