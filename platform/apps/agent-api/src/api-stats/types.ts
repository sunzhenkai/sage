export type ApiStatsRange = '1h' | '24h' | '7d' | '30d';
export type ApiStatsStatusClass = '2xx' | '3xx' | '4xx' | '5xx';
export type ApiStatsAuthType = 'session' | 'api_key' | 'anonymous' | 'invalid_key';
export type ApiStatsAuthOutcome =
  | 'ok'
  | 'unauthorized_401'
  | 'forbidden_403'
  | 'rate_limited_429'
  | 'error_5xx';
export type ApiStatsRouteSort = 'count' | 'error_rate' | 'p95';

export interface ApiAccessLogEntry {
  readonly occurredAt: Date;
  readonly method: string;
  readonly routeTemplate: string;
  readonly statusCode: number;
  readonly durationMs: number;
  readonly authType: ApiStatsAuthType;
  readonly userId: string | null;
  readonly apiKeyId: string | null;
  readonly apiKeyPrefix: string | null;
  readonly apiKeyName: string | null;
  readonly authOutcome: ApiStatsAuthOutcome;
  readonly clientIp: string | null;
  readonly userAgent: string | null;
  readonly errorCode: string | null;
}

export interface ApiStatsQueryFilter {
  readonly range?: ApiStatsRange;
  readonly from?: string;
  readonly to?: string;
  readonly method?: string;
  readonly route?: string;
  readonly status_class?: ApiStatsStatusClass;
  readonly auth_type?: ApiStatsAuthType;
  readonly api_key_id?: string;
}

export interface ApiStatsWindow {
  readonly from: Date;
  readonly to: Date;
  readonly bucketSeconds: number;
}

export interface ApiStatsOverviewResponse {
  readonly capabilities: {
    readonly has_api_keys: true;
    readonly scope: 'global' | 'user';
  };
  readonly summary: {
    readonly total_requests: number;
    readonly rps: number;
    readonly success_rate: number;
    readonly error_4xx_rate: number;
    readonly error_5xx_rate: number;
    readonly avg_duration_ms: number;
    readonly p50_ms: number;
    readonly p95_ms: number;
    readonly p99_ms: number;
    readonly active_routes: number;
  };
  readonly series: readonly {
    readonly bucket: string;
    readonly total: number;
    readonly error_4xx: number;
    readonly error_5xx: number;
    readonly p95_ms: number;
  }[];
  readonly status_distribution: readonly {
    readonly status_class: ApiStatsStatusClass;
    readonly count: number;
  }[];
  readonly auth_sources: readonly {
    readonly auth_type: ApiStatsAuthType;
    readonly count: number;
  }[];
}

export interface ApiStatsRouteItem {
  readonly method: string;
  readonly route_template: string;
  readonly count: number;
  readonly error_4xx: number;
  readonly error_5xx: number;
  readonly error_rate: number;
  readonly avg_ms: number;
  readonly p95_ms: number;
  readonly p99_ms: number;
}

export interface ApiStatsErrorItem {
  readonly id: number;
  readonly occurred_at: string;
  readonly method: string;
  readonly route_template: string;
  readonly status_code: number;
  readonly duration_ms: number;
  readonly auth_type: ApiStatsAuthType;
  readonly api_key_id: string | null;
  readonly api_key_prefix: string | null;
  readonly auth_outcome: ApiStatsAuthOutcome;
  readonly client_ip: string | null;
  readonly error_code: string | null;
}

export interface ApiStatsKeyItem {
  readonly api_key_id: string;
  readonly api_key_prefix: string;
  readonly api_key_name: string;
  readonly user_id: string | null;
  readonly status: 'active' | 'revoked';
  readonly total_requests: number;
  readonly share_rate: number;
  readonly error_4xx: number;
  readonly error_5xx: number;
  readonly p95_ms: number;
  readonly last_seen_at: string;
}

export interface ApiStatsKeysResponse {
  readonly summary: {
    readonly total_key_requests: number;
    readonly active_key_count: number;
    readonly unauthorized_401_count: number;
    readonly forbidden_403_count: number;
  };
  readonly items: readonly ApiStatsKeyItem[];
}

export interface ApiStatsKeyDetailResponse {
  readonly key: {
    readonly api_key_id: string;
    readonly api_key_prefix: string;
    readonly api_key_name: string;
    readonly status: 'active' | 'revoked' | 'invalid';
    readonly total_requests: number;
    readonly error_4xx: number;
    readonly error_5xx: number;
    readonly p95_ms: number;
    readonly last_seen_at: string | null;
  };
  readonly series: readonly {
    readonly bucket: string;
    readonly total: number;
    readonly error_4xx: number;
    readonly error_5xx: number;
    readonly p95_ms: number;
  }[];
  readonly top_routes: readonly {
    readonly method: string;
    readonly route_template: string;
    readonly count: number;
    readonly error_rate: number;
    readonly p95_ms: number;
  }[];
  readonly error_routes: readonly {
    readonly method: string;
    readonly route_template: string;
    readonly count: number;
    readonly error_4xx: number;
    readonly error_5xx: number;
  }[];
  readonly recent_errors: readonly ApiStatsErrorItem[];
}

export interface ApiStatsStore {
  migrate(): Promise<void>;
  insertBatch(entries: readonly ApiAccessLogEntry[]): Promise<void>;
  deleteExpiredBefore(cutoff: Date, limit?: number): Promise<number>;
  getOverview(filter: ApiStatsQueryFilter, window: ApiStatsWindow): Promise<ApiStatsOverviewResponse>;
  getRoutes(filter: ApiStatsQueryFilter, window: ApiStatsWindow, sort: ApiStatsRouteSort, limit: number): Promise<readonly ApiStatsRouteItem[]>;
  getErrors(filter: ApiStatsQueryFilter, window: ApiStatsWindow, limit: number): Promise<readonly ApiStatsErrorItem[]>;
  getApiKeys(filter: ApiStatsQueryFilter, window: ApiStatsWindow, activeKeyIds: ReadonlySet<string>): Promise<ApiStatsKeysResponse>;
  getApiKeyDetail(keyId: string, filter: ApiStatsQueryFilter, window: ApiStatsWindow, activeKeyIds: ReadonlySet<string>): Promise<ApiStatsKeyDetailResponse>;
  close(): Promise<void>;
}
