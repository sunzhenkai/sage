import * as z from 'zod';
import type { ToolDef } from './types.js';

/** vault_secret / runtime_profile 控制面 MCP 工具组。 */

export const vaultSecretTools: readonly ToolDef[] = [
  {
    name: 'vault_secret_list',
    description: 'List managed Vault secret metadata (never returns plaintext or ciphertext).',
    schema: {},
    build: () => ({ method: 'GET', path: '/v1/vault/secrets' }),
  },
  {
    name: 'vault_secret_upsert',
    description: 'Create or rotate a sealed Vault secret by name (write-only value).',
    schema: {
      name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
      value: z.string().min(1).max(32_768).optional(),
      description: z.string().max(512).optional(),
      tags: z.array(z.string().min(1).max(64)).max(16).optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/vault/secrets/${encodeURIComponent(String(a.name ?? ''))}`,
      body: {
        ...(a.value === undefined ? {} : { value: a.value }),
        ...(a.description === undefined ? {} : { description: a.description }),
        ...(a.tags === undefined ? {} : { tags: a.tags }),
      },
    }),
  },
  {
    name: 'vault_secret_delete',
    description: 'Delete a Vault secret and its encrypted value by name.',
    schema: {
      name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/),
    },
    build: (a) => ({
      method: 'DELETE',
      path: `/v1/vault/secrets/${encodeURIComponent(String(a.name ?? ''))}`,
    }),
  },
];

export const runtimeProfileTools: readonly ToolDef[] = [
  {
    name: 'runtime_profile_list',
    description: 'List reusable Runtime Profiles.',
    schema: {},
    build: () => ({ method: 'GET', path: '/v1/runtime-profiles' }),
  },
  {
    name: 'runtime_profile_create',
    description: 'Create a reusable Runtime Profile.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().min(1).max(128),
      description: z.string().max(512).optional(),
      isDefault: z.boolean().optional(),
      config: z.record(z.string(), z.unknown()),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/runtime-profiles',
      body: {
        id: a.id,
        name: a.name,
        ...(a.description === undefined ? {} : { description: a.description }),
        ...(a.isDefault === undefined ? {} : { isDefault: a.isDefault }),
        config: a.config,
      },
    }),
  },
  {
    name: 'runtime_profile_update',
    description: 'Update an existing Runtime Profile.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().min(1).max(128),
      description: z.string().max(512).optional(),
      isDefault: z.boolean().optional(),
      config: z.record(z.string(), z.unknown()),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/runtime-profiles/${encodeURIComponent(String(a.id ?? ''))}`,
      body: {
        name: a.name,
        ...(a.description === undefined ? {} : { description: a.description }),
        ...(a.isDefault === undefined ? {} : { isDefault: a.isDefault }),
        config: a.config,
      },
    }),
  },
  {
    name: 'runtime_profile_delete',
    description: 'Delete a Runtime Profile by id.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    },
    build: (a) => ({
      method: 'DELETE',
      path: `/v1/runtime-profiles/${encodeURIComponent(String(a.id ?? ''))}`,
    }),
  },
  {
    name: 'runtime_profile_preview',
    description: 'Preview merged ResolvedRuntimeEnvSnapshot and resource availability for a profile.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      override: z.record(z.string(), z.unknown()).optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: `/v1/runtime-profiles/${encodeURIComponent(String(a.id ?? ''))}/resolve-preview`,
      body: a.override === undefined ? {} : { override: a.override },
    }),
  },
];

export const runtimeBindingTools: readonly ToolDef[] = [
  {
    name: 'app_runtime_env_get',
    description: 'Get default runtime environment binding for an App.',
    schema: { appId: z.string().min(1).max(128) },
    build: (a) => ({ method: 'GET', path: `/v1/apps/${encodeURIComponent(String(a.appId ?? ''))}/runtime-env` }),
  },
  {
    name: 'app_runtime_env_put',
    description: 'Set default runtime environment binding (profileId and/or override) for an App.',
    schema: {
      appId: z.string().min(1).max(128),
      profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
      override: z.record(z.string(), z.unknown()).optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/apps/${encodeURIComponent(String(a.appId ?? ''))}/runtime-env`,
      body: {
        ...(a.profileId === undefined ? {} : { profileId: a.profileId }),
        ...(a.override === undefined ? {} : { override: a.override }),
      },
    }),
  },
  {
    name: 'app_runtime_env_delete',
    description: 'Remove default runtime environment binding for an App.',
    schema: { appId: z.string().min(1).max(128) },
    build: (a) => ({ method: 'DELETE', path: `/v1/apps/${encodeURIComponent(String(a.appId ?? ''))}/runtime-env` }),
  },
  {
    name: 'schedule_runtime_env_get',
    description: 'Get runtime environment binding for a Schedule.',
    schema: { scheduleId: z.string().min(1).max(128) },
    build: (a) => ({ method: 'GET', path: `/v1/schedules/${encodeURIComponent(String(a.scheduleId ?? ''))}/runtime-env` }),
  },
  {
    name: 'schedule_runtime_env_put',
    description: 'Set runtime environment binding for a Schedule.',
    schema: {
      scheduleId: z.string().min(1).max(128),
      profileId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
      override: z.record(z.string(), z.unknown()).optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/schedules/${encodeURIComponent(String(a.scheduleId ?? ''))}/runtime-env`,
      body: {
        ...(a.profileId === undefined ? {} : { profileId: a.profileId }),
        ...(a.override === undefined ? {} : { override: a.override }),
      },
    }),
  },
  {
    name: 'schedule_runtime_env_delete',
    description: 'Remove runtime environment override for a Schedule so it inherits App and Profile defaults.',
    schema: { scheduleId: z.string().min(1).max(128) },
    build: (a) => ({ method: 'DELETE', path: `/v1/schedules/${encodeURIComponent(String(a.scheduleId ?? ''))}/runtime-env` }),
  },
  {
    name: 'task_create_adhoc',
    description: 'Create and start a standalone one-off background task with optional runtimeEnv.',
    schema: {
      title: z.string().min(1).max(200),
      prompt: z.string().min(1).max(65_536),
      taskId: z.string().min(1).max(128).optional(),
      runtimeEnv: z.record(z.string(), z.unknown()).optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/tasks/adhoc',
      body: {
        title: a.title,
        prompt: a.prompt,
        ...(a.taskId === undefined ? {} : { taskId: a.taskId }),
        ...(a.runtimeEnv === undefined ? {} : { runtimeEnv: a.runtimeEnv }),
      },
    }),
  },
];

export const skillTools: readonly ToolDef[] = [
  {
    name: 'skill_list',
    description: 'List managed runtime skills.',
    schema: {
      enabled: z.enum(['true', 'false']).optional(),
    },
    build: (a) => ({
      method: 'GET',
      path: '/v1/skills',
      ...(a.enabled === undefined ? {} : { query: { enabled: a.enabled } }),
    }),
  },
  {
    name: 'skill_create',
    description: 'Create a managed runtime skill.',
    schema: {
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      skillMd: z.string().min(1),
      name: z.string().optional(),
      description: z.string().optional(),
      version: z.string().optional(),
      tags: z.array(z.string()).optional(),
      assets: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/skills',
      body: {
        slug: a.slug,
        skillMd: a.skillMd,
        ...(a.name === undefined ? {} : { name: a.name }),
        ...(a.description === undefined ? {} : { description: a.description }),
        ...(a.version === undefined ? {} : { version: a.version }),
        ...(a.tags === undefined ? {} : { tags: a.tags }),
        ...(a.assets === undefined ? {} : { assets: a.assets }),
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'skill_get',
    description: 'Get a managed runtime skill by slug.',
    schema: { slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    build: (a) => ({ method: 'GET', path: `/v1/skills/${encodeURIComponent(String(a.slug ?? ''))}` }),
  },
  {
    name: 'skill_update',
    description: 'Update an existing managed runtime skill by slug.',
    schema: {
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().optional(),
      description: z.string().optional(),
      version: z.string().optional(),
      skillMd: z.string().optional(),
      tags: z.array(z.string()).optional(),
      assets: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/skills/${encodeURIComponent(String(a.slug ?? ''))}`,
      body: {
        ...(a.name === undefined ? {} : { name: a.name }),
        ...(a.description === undefined ? {} : { description: a.description }),
        ...(a.version === undefined ? {} : { version: a.version }),
        ...(a.skillMd === undefined ? {} : { skillMd: a.skillMd }),
        ...(a.tags === undefined ? {} : { tags: a.tags }),
        ...(a.assets === undefined ? {} : { assets: a.assets }),
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'skill_delete',
    description: 'Delete a managed runtime skill by slug.',
    schema: { slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    build: (a) => ({ method: 'DELETE', path: `/v1/skills/${encodeURIComponent(String(a.slug ?? ''))}` }),
  },
  {
    name: 'skill_import',
    description: 'Import a runtime skill from SKILL.md + assets bundle or base64 ZIP archive.',
    schema: {
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/).optional(),
      skillMd: z.string().optional(),
      archiveBase64: z.string().optional(),
      assets: z.array(z.object({ path: z.string(), content: z.string() })).optional(),
      overwrite: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/skills/import',
      body: {
        ...(a.slug === undefined ? {} : { slug: a.slug }),
        ...(a.skillMd === undefined ? {} : { skillMd: a.skillMd }),
        ...(a.archiveBase64 === undefined ? {} : { archiveBase64: a.archiveBase64 }),
        ...(a.assets === undefined ? {} : { assets: a.assets }),
        ...(a.overwrite === undefined ? {} : { overwrite: a.overwrite }),
      },
    }),
  },
];

export const mcpServerTools: readonly ToolDef[] = [
  {
    name: 'mcp_server_list',
    description: 'List configured external MCP servers.',
    schema: {
      enabled: z.enum(['true', 'false']).optional(),
    },
    build: (a) => ({
      method: 'GET',
      path: '/v1/mcp-servers',
      ...(a.enabled === undefined ? {} : { query: { enabled: a.enabled } }),
    }),
  },
  {
    name: 'mcp_server_create',
    description: 'Create an external MCP server configuration (supports {{vault:key}} templates).',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().min(1),
      transport: z.enum(['streamable-http', 'sse', 'stdio']),
      endpointUrl: z.string().optional(),
      command: z.string().optional(),
      args: z.array(z.string()).optional(),
      headersTemplate: z.record(z.string(), z.string()).optional(),
      envTemplate: z.record(z.string(), z.string()).optional(),
      toolAllowlist: z.array(z.string()).optional(),
      toolDenylist: z.array(z.string()).optional(),
      timeoutMs: z.number().int().min(1000).max(120000).optional(),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/mcp-servers',
      body: {
        id: a.id,
        name: a.name,
        transport: a.transport,
        ...(a.endpointUrl === undefined ? {} : { endpointUrl: a.endpointUrl }),
        ...(a.command === undefined ? {} : { command: a.command }),
        ...(a.args === undefined ? {} : { args: a.args }),
        ...(a.headersTemplate === undefined ? {} : { headersTemplate: a.headersTemplate }),
        ...(a.envTemplate === undefined ? {} : { envTemplate: a.envTemplate }),
        ...(a.toolAllowlist === undefined ? {} : { toolAllowlist: a.toolAllowlist }),
        ...(a.toolDenylist === undefined ? {} : { toolDenylist: a.toolDenylist }),
        ...(a.timeoutMs === undefined ? {} : { timeoutMs: a.timeoutMs }),
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'mcp_server_update',
    description: 'Update an external MCP server configuration by id.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().optional(),
      transport: z.enum(['streamable-http', 'sse', 'stdio']).optional(),
      endpointUrl: z.string().optional(),
      command: z.string().optional(),
      args: z.array(z.string()).optional(),
      headersTemplate: z.record(z.string(), z.string()).optional(),
      envTemplate: z.record(z.string(), z.string()).optional(),
      toolAllowlist: z.array(z.string()).optional(),
      toolDenylist: z.array(z.string()).optional(),
      timeoutMs: z.number().int().min(1000).max(120000).optional(),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/mcp-servers/${encodeURIComponent(String(a.id ?? ''))}`,
      body: {
        ...(a.name === undefined ? {} : { name: a.name }),
        ...(a.transport === undefined ? {} : { transport: a.transport }),
        ...(a.endpointUrl === undefined ? {} : { endpointUrl: a.endpointUrl }),
        ...(a.command === undefined ? {} : { command: a.command }),
        ...(a.args === undefined ? {} : { args: a.args }),
        ...(a.headersTemplate === undefined ? {} : { headersTemplate: a.headersTemplate }),
        ...(a.envTemplate === undefined ? {} : { envTemplate: a.envTemplate }),
        ...(a.toolAllowlist === undefined ? {} : { toolAllowlist: a.toolAllowlist }),
        ...(a.toolDenylist === undefined ? {} : { toolDenylist: a.toolDenylist }),
        ...(a.timeoutMs === undefined ? {} : { timeoutMs: a.timeoutMs }),
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'mcp_server_delete',
    description: 'Delete an external MCP server by id.',
    schema: { id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    build: (a) => ({ method: 'DELETE', path: `/v1/mcp-servers/${encodeURIComponent(String(a.id ?? ''))}` }),
  },
  {
    name: 'mcp_server_probe',
    description: 'Probe an external MCP server, resolving {{vault:key}} in memory and caching discovered tools.',
    schema: { id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    build: (a) => ({ method: 'POST', path: `/v1/mcp-servers/${encodeURIComponent(String(a.id ?? ''))}/probe` }),
  },
];

export const notifyTools: readonly ToolDef[] = [
  {
    name: 'notify_channel_list',
    description: 'List configured notification channels.',
    schema: { enabled: z.enum(['true', 'false']).optional() },
    build: (a) => ({
      method: 'GET',
      path: '/v1/notify-channels',
      ...(a.enabled === undefined ? {} : { query: { enabled: a.enabled } }),
    }),
  },
  {
    name: 'notify_channel_create',
    description: 'Create a notification channel (webhook, hela, feishu, or dingtalk).',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().min(1),
      kind: z.enum(['webhook', 'hela', 'feishu', 'dingtalk']),
      config: z.record(z.string(), z.unknown()),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: '/v1/notify-channels',
      body: {
        id: a.id,
        name: a.name,
        kind: a.kind,
        config: a.config,
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'notify_channel_update',
    description: 'Update an existing notification channel.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      name: z.string().optional(),
      kind: z.enum(['webhook', 'hela', 'feishu', 'dingtalk']).optional(),
      config: z.record(z.string(), z.unknown()).optional(),
      enabled: z.boolean().optional(),
    },
    build: (a) => ({
      method: 'PUT',
      path: `/v1/notify-channels/${encodeURIComponent(String(a.id ?? ''))}`,
      body: {
        ...(a.name === undefined ? {} : { name: a.name }),
        ...(a.kind === undefined ? {} : { kind: a.kind }),
        ...(a.config === undefined ? {} : { config: a.config }),
        ...(a.enabled === undefined ? {} : { enabled: a.enabled }),
      },
    }),
  },
  {
    name: 'notify_channel_delete',
    description: 'Delete a notification channel by id.',
    schema: { id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) },
    build: (a) => ({ method: 'DELETE', path: `/v1/notify-channels/${encodeURIComponent(String(a.id ?? ''))}` }),
  },
  {
    name: 'notify_channel_test',
    description: 'Send a test notification to a channel and record delivery history.',
    schema: {
      id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
      title: z.string().optional(),
      message: z.string().optional(),
    },
    build: (a) => ({
      method: 'POST',
      path: `/v1/notify-channels/${encodeURIComponent(String(a.id ?? ''))}/test`,
      body: {
        ...(a.title === undefined ? {} : { title: a.title }),
        ...(a.message === undefined ? {} : { message: a.message }),
      },
    }),
  },
  {
    name: 'notify_delivery_list',
    description: 'List notification delivery records.',
    schema: {
      taskId: z.string().optional(),
      channelId: z.string().optional(),
      limit: z.string().optional(),
    },
    build: (a) => ({
      method: 'GET',
      path: '/v1/notify-deliveries',
      ...(a.taskId || a.channelId || a.limit
        ? {
            query: {
              ...(a.taskId === undefined ? {} : { taskId: a.taskId }),
              ...(a.channelId === undefined ? {} : { channelId: a.channelId }),
              ...(a.limit === undefined ? {} : { limit: a.limit }),
            },
          }
        : {}),
    }),
  },
];
