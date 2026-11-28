import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServiceTokenAuthenticator } from '../service-token.js';
import { resolveStatsWindow } from './store.js';
import type {
  ApiStatsAuthType,
  ApiStatsQueryFilter,
  ApiStatsRange,
  ApiStatsRouteSort,
  ApiStatsStatusClass,
  ApiStatsStore,
} from './types.js';

export interface ApiStatsPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterApiStatsRoutesOptions {
  readonly tenantId: string;
  readonly store: ApiStatsStore;
  readonly authenticator: ApiStatsPrincipalAuthenticator;
  readonly serviceToken?: ServiceTokenAuthenticator | undefined;
  readonly now?: () => Date;
}

const VALID_RANGES = new Set<ApiStatsRange>(['1h', '24h', '7d', '30d']);
const VALID_STATUS_CLASSES = new Set<ApiStatsStatusClass>(['2xx', '3xx', '4xx', '5xx']);
const VALID_AUTH_TYPES = new Set<ApiStatsAuthType>(['session', 'api_key', 'anonymous', 'invalid_key']);
const VALID_SORTS = new Set<ApiStatsRouteSort>(['count', 'error_rate', 'p95']);

interface StatsQueryParams {
  range?: string;
  from?: string;
  to?: string;
  method?: string;
  route?: string;
  status_class?: string;
  auth_type?: string;
  api_key_id?: string;
  sort?: string;
  limit?: string;
}

function parseFilter(query: StatsQueryParams): ApiStatsQueryFilter {
  const range = query.range && VALID_RANGES.has(query.range as ApiStatsRange) ? (query.range as ApiStatsRange) : '24h';
  const statusClass =
    query.status_class && VALID_STATUS_CLASSES.has(query.status_class as ApiStatsStatusClass)
      ? (query.status_class as ApiStatsStatusClass)
      : undefined;
  const authType =
    query.auth_type && VALID_AUTH_TYPES.has(query.auth_type as ApiStatsAuthType)
      ? (query.auth_type as ApiStatsAuthType)
      : undefined;
  return {
    range,
    ...(query.from ? { from: query.from } : {}),
    ...(query.to ? { to: query.to } : {}),
    ...(query.method ? { method: query.method.toUpperCase() } : {}),
    ...(query.route ? { route: query.route } : {}),
    ...(statusClass ? { status_class: statusClass } : {}),
    ...(authType ? { auth_type: authType } : {}),
    ...(query.api_key_id ? { api_key_id: query.api_key_id } : {}),
  };
}

function parseLimit(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(max, Math.floor(parsed));
}

function sendError(reply: FastifyReply, status: number, code: string, message: string): FastifyReply {
  return reply.code(status).send({ error: { code, message, retryable: false } });
}

export function registerApiStatsRoutes(app: FastifyInstance, options: RegisterApiStatsRoutesOptions): void {
  const now = options.now ?? (() => new Date());

  const authorizeConsole = (request: FastifyRequest, reply: FastifyReply): boolean => {
    const authHeader = request.headers.authorization;
    const authValue = Array.isArray(authHeader) ? authHeader[0] : authHeader;
    if (typeof authValue === 'string' && authValue.toLowerCase().startsWith('bearer ')) {
      void sendError(
        reply,
        403,
        'API_STATS_SERVICE_TOKEN_FORBIDDEN',
        'Service tokens are not permitted to access API statistics endpoints'
      );
      return false;
    }
    const principal = options.authenticator.authenticateRequest?.(request);
    if (!principal || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'API_STATS_AUTH_REQUIRED', 'Console authentication required');
      return false;
    }
    return true;
  };

  const activeKeyIds = (): ReadonlySet<string> => new Set(options.serviceToken?.activeKeyIds() ?? []);

  app.get<{ Querystring: StatsQueryParams }>('/v1/api-stats/overview', async (request, reply) => {
    if (!authorizeConsole(request, reply)) return;
    const filter = parseFilter(request.query);
    const window = resolveStatsWindow(filter, now());
    const data = await options.store.getOverview(filter, window);
    return reply.code(200).send(data);
  });

  app.get<{ Querystring: StatsQueryParams }>('/v1/api-stats/routes', async (request, reply) => {
    if (!authorizeConsole(request, reply)) return;
    const filter = parseFilter(request.query);
    const window = resolveStatsWindow(filter, now());
    const sort =
      request.query.sort && VALID_SORTS.has(request.query.sort as ApiStatsRouteSort)
        ? (request.query.sort as ApiStatsRouteSort)
        : 'count';
    const limit = parseLimit(request.query.limit, 50, 200);
    const items = await options.store.getRoutes(filter, window, sort, limit);
    return reply.code(200).send({ items });
  });

  app.get<{ Querystring: StatsQueryParams }>('/v1/api-stats/errors', async (request, reply) => {
    if (!authorizeConsole(request, reply)) return;
    const filter = parseFilter(request.query);
    const window = resolveStatsWindow(filter, now());
    const limit = parseLimit(request.query.limit, 50, 100);
    const items = await options.store.getErrors(filter, window, limit);
    return reply.code(200).send({ items });
  });

  app.get<{ Querystring: StatsQueryParams }>('/v1/api-stats/api-keys', async (request, reply) => {
    if (!authorizeConsole(request, reply)) return;
    const filter = parseFilter(request.query);
    const window = resolveStatsWindow(filter, now());
    const data = await options.store.getApiKeys(filter, window, activeKeyIds());
    return reply.code(200).send(data);
  });

  app.get<{ Params: { keyId: string }; Querystring: StatsQueryParams }>('/v1/api-stats/api-keys/:keyId', async (request, reply) => {
    if (!authorizeConsole(request, reply)) return;
    const filter = parseFilter(request.query);
    const window = resolveStatsWindow(filter, now());
    const data = await options.store.getApiKeyDetail(request.params.keyId, filter, window, activeKeyIds());
    return reply.code(200).send(data);
  });
}
