import * as z from 'zod';
import type { ToolDef } from './types.js';

/** provider_catalog / provider_connection / schedule / effect / run_agent_settings 组。 */

export const providerCatalogTools: readonly ToolDef[] = [
  {
    name: 'provider_catalog_get_status',
    description: 'Get provider catalog sync status.',
    schema: {},
    build: () => ({ method: 'GET', path: '/v1/provider-catalog/status' }),
  },
  {
    name: 'provider_catalog_list_providers',
    description: 'List providers from the catalog.',
    schema: {
      limit: z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/).optional(),
      q: z.string().max(100).optional(),
      cursor: z.string().optional(),
    },
    build: (a) => ({ method: 'GET', path: '/v1/provider-catalog/providers', query: omitUndefined(a) }),
  },
  {
    name: 'provider_catalog_list_models',
    description: 'List models from the catalog.',
    schema: {
      limit: z.string().regex(/^(?:[1-9]|[1-9][0-9]|100)$/).optional(),
      q: z.string().max(100).optional(),
      providerId: z.string().optional(),
      status: z.string().optional(),
      capability: z.string().min(1).max(100).optional(),
      cursor: z.string().optional(),
    },
    build: (a) => ({
      method: 'GET',
      path: '/v1/provider-catalog/models',
      query: omitUndefined({ limit: a.limit, q: a.q, providerId: a.providerId, status: a.status, capability: a.capability, cursor: a.cursor }),
    }),
  },
  {
    name: 'provider_catalog_get_sync_attempt',
    description: 'Get a provider catalog sync attempt by id.',
    schema: { attemptId: z.string().min(1) },
    build: (a) => ({ method: 'GET', path: `/v1/provider-catalog/sync/${a.attemptId}` }),
  },
  {
    name: 'provider_catalog_check_connection',
    description: 'Probe a provider connection (baseUrl + adapterKind + modelId + optional apiKey).',
    schema: {
      adapterKind: z.string().min(1),
      baseUrl: z.string().min(1).max(2048),
      modelId: z.string().min(1).max(256),
      apiKey: z.string().max(4096).optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/provider-catalog/check-connection',
      body: {
        adapterKind: a.adapterKind,
        baseUrl: a.baseUrl,
        modelId: a.modelId,
        ...(a.apiKey === undefined ? {} : { apiKey: a.apiKey }),
      },
    }),
  },
  {
    name: 'provider_catalog_sync',
    description: 'Trigger a manual provider catalog sync (admin, returns 202).',
    schema: {},
    build: () => ({ method: 'POST', path: '/v1/provider-catalog/sync', body: {} }),
  },
];

export const providerConnectionTools: readonly ToolDef[] = [
  {
    name: 'provider_connection_list',
    description: 'List workspace provider connections.',
    schema: {},
    build: () => ({ method: 'GET', path: '/v1/provider-connections' }),
  },
  {
    name: 'provider_connection_create',
    description: 'Create a provider connection (apiKey sealed server-side). modelId is the default model; optional models lists every allowed model id.',
    schema: {
      name: z.string().min(1),
      adapterKind: z.string().min(1),
      baseUrl: z.string().min(1),
      modelId: z.string().min(1),
      models: z.array(z.string().min(1).max(256)).max(64).optional(),
      apiKey: z.string().min(1),
      providerName: z.string().optional(),
      modelName: z.string().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/provider-connections',
      body: {
        name: a.name, adapterKind: a.adapterKind, baseUrl: a.baseUrl, modelId: a.modelId, apiKey: a.apiKey,
        ...(a.models === undefined ? {} : { models: a.models }),
        ...(a.providerName === undefined ? {} : { providerName: a.providerName }),
        ...(a.modelName === undefined ? {} : { modelName: a.modelName }),
      },
    }),
  },
  {
    name: 'provider_connection_update',
    description: 'Update a provider connection by id.',
    schema: {
      id: z.string().min(1),
      name: z.string().optional(),
      adapterKind: z.string().optional(),
      baseUrl: z.string().optional(),
      modelId: z.string().optional(),
      models: z.array(z.string().min(1).max(256)).max(64).optional(),
      apiKey: z.string().optional(),
      providerName: z.string().optional(),
      modelName: z.string().optional(),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/provider-connections/${a.id}`,
      body: {
        ...omitUndefined({
          name: a.name, adapterKind: a.adapterKind, baseUrl: a.baseUrl, modelId: a.modelId,
          apiKey: a.apiKey, providerName: a.providerName, modelName: a.modelName,
        }),
        ...(a.models === undefined ? {} : { models: a.models }),
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'provider_connection_delete',
    description: 'Delete a provider connection by id.',
    schema: { id: z.string().min(1) },
    build: (a) => ({ method: 'DELETE', path: `/v1/provider-connections/${a.id}` }),
  },
];

export const scheduleTools: readonly ToolDef[] = [
  {
    name: 'schedule_list',
    description: 'List schedules with optional appId, task, or state (ACTIVE|PAUSED) filters.',
    schema: {
      appId: z.string().min(1).optional(),
      task: z.string().min(1).optional(),
      state: z.enum(['ACTIVE', 'PAUSED']).optional(),
    },
    build: (a) => {
      const query = omitUndefined({ appId: a.appId, task: a.task, state: a.state });
      return {
        method: 'GET',
        path: '/v1/schedules',
        ...(Object.keys(query).length === 0 ? {} : { query }),
      };
    },
  },
  {
    name: 'schedule_create',
    description: 'Create a schedule bound to a release with optional runtimeEnv.',
    schema: {
      definition: z.unknown().describe('ApiScheduleDefinition payload'),
      releaseId: z.string().min(1),
      runtimeEnv: z.record(z.string(), z.unknown()).optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/schedules',
      body: {
        definition: a.definition,
        releaseId: a.releaseId,
        ...(a.runtimeEnv === undefined ? {} : { runtimeEnv: a.runtimeEnv }),
      },
    }),
  },
  {
    name: 'schedule_update',
    description: 'Update a schedule definition (trigger, invocation/params, policies, budget, preflight, displayName) and/or runtimeEnv binding, syncing the scheduler facility atomically.',
    schema: {
      scheduleId: z.string().min(1),
      displayName: z.union([z.string(), z.null()]).optional(),
      trigger: z.unknown().optional(),
      invocation: z.unknown().optional(),
      params: z.union([z.record(z.string(), z.union([z.string(), z.number()])), z.null()]).optional(),
      overlapPolicy: z.enum(['SKIP', 'ALLOW', 'BUFFER_ONE']).optional(),
      misfirePolicy: z.enum(['SKIP', 'CATCH_UP_ONE']).optional(),
      releaseBinding: z.unknown().optional(),
      releaseId: z.string().min(1).optional(),
      targetConstraints: z.unknown().optional(),
      budget: z.unknown().optional(),
      preflight: z.unknown().optional(),
      runtimeEnv: z.union([z.record(z.string(), z.unknown()), z.null()]).optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/schedules/${encodeURIComponent(String(a.scheduleId ?? ''))}`,
      body: {
        ...(a.displayName === undefined ? {} : { displayName: a.displayName }),
        ...(a.trigger === undefined ? {} : { trigger: a.trigger }),
        ...(a.invocation === undefined ? {} : { invocation: a.invocation }),
        ...(a.params === undefined ? {} : { params: a.params }),
        ...(a.overlapPolicy === undefined ? {} : { overlapPolicy: a.overlapPolicy }),
        ...(a.misfirePolicy === undefined ? {} : { misfirePolicy: a.misfirePolicy }),
        ...(a.releaseBinding === undefined ? {} : { releaseBinding: a.releaseBinding }),
        ...(a.releaseId === undefined ? {} : { releaseId: a.releaseId }),
        ...(a.targetConstraints === undefined ? {} : { targetConstraints: a.targetConstraints }),
        ...(a.budget === undefined ? {} : { budget: a.budget }),
        ...(a.preflight === undefined ? {} : { preflight: a.preflight }),
        ...(a.runtimeEnv === undefined ? {} : { runtimeEnv: a.runtimeEnv }),
      },
    }),
  },
  {
    name: 'schedule_get',
    description: 'Get a schedule by id.',
    schema: { scheduleId: z.string().min(1) },
    build: (a) => ({ method: 'GET', path: `/v1/schedules/${a.scheduleId}` }),
  },
  {
    name: 'schedule_get_triggers',
    description: 'Get a schedule\'s trigger history.',
    schema: { scheduleId: z.string().min(1), limit: z.string().optional() },
    build: (a) => ({
      method: 'GET',
      path: `/v1/schedules/${a.scheduleId}/triggers`,
      ...(a.limit === undefined ? {} : { query: { limit: a.limit } }),
    }),
  },
  {
    name: 'schedule_trigger',
    description: 'Manually trigger an immediate run for an ACTIVE schedule.',
    schema: { scheduleId: z.string().min(1) },
    build: (a) => ({ method: 'POST', path: `/v1/schedules/${encodeURIComponent(String(a.scheduleId ?? ''))}/trigger` }),
  },
  {
    name: 'schedule_pause',
    description: 'Pause a schedule.',
    schema: { scheduleId: z.string().min(1) },
    build: (a) => ({ method: 'POST', path: `/v1/schedules/${a.scheduleId}/pause` }),
  },
  {
    name: 'schedule_resume',
    description: 'Resume a schedule.',
    schema: { scheduleId: z.string().min(1) },
    build: (a) => ({ method: 'POST', path: `/v1/schedules/${a.scheduleId}/resume` }),
  },
  {
    name: 'schedule_delete',
    description: 'Delete a schedule.',
    schema: { scheduleId: z.string().min(1) },
    build: (a) => ({ method: 'DELETE', path: `/v1/schedules/${a.scheduleId}` }),
  },
];

export const effectTools: readonly ToolDef[] = [
  {
    name: 'effect_resolve',
    description: 'Resolve a tool effect (idempotency-keyed).',
    schema: { body: z.unknown().describe('Effect resolution payload') },
    build: (a) => ({ method: 'POST', path: '/v1/effects/resolutions', body: a.body }),
  },
];

export const runAgentSettingsTools: readonly ToolDef[] = [
  {
    name: 'run_agent_settings_get',
    description: 'Get run agent settings (including HarnixSettings and redacted ACP status).',
    schema: {},
    build: () => ({ method: 'GET', path: '/v1/run-agent/settings' }),
  },
  {
    name: 'run_agent_settings_update',
    description: 'Update run agent settings (providerConnectionId and/or harnixSettings).',
    schema: { body: z.unknown().describe('UpdateRunAgentSettingsRequest payload') },
    build: (a) => ({ method: 'PUT', path: '/v1/run-agent/settings', body: a.body }),
  },
];

export const harnessTools: readonly ToolDef[] = [
  {
    name: 'harness_descriptors',
    description: 'List built-in Harnix harness descriptors (native, pi, acp).',
    schema: {},
    build: () => ({ method: 'GET', path: '/v1/harness/descriptors' }),
  },
  {
    name: 'harness_check',
    description: 'Probe harness configuration and connectivity for native, pi, or acp.',
    schema: {
      kind: z.enum(['native', 'pi', 'acp']).describe('Harness kind to check'),
      harnixSettings: z.unknown().optional(),
      providerConnectionId: z.string().optional(),
      modelId: z.string().optional(),
      acpAgentId: z.string().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/harness/check',
      body: {
        kind: a.kind,
        ...(a.harnixSettings === undefined ? {} : { harnixSettings: a.harnixSettings }),
        ...(a.providerConnectionId === undefined ? {} : { providerConnectionId: a.providerConnectionId }),
        ...(a.modelId === undefined ? {} : { modelId: a.modelId }),
        ...(a.acpAgentId === undefined ? {} : { acpAgentId: a.acpAgentId }),
      },
    }),
  },
];

function omitUndefined(record: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(record).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
  ) as Record<string, string>;
}
