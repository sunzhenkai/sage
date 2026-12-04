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
