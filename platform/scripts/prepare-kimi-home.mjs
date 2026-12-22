#!/usr/bin/env node
/**
 * Ephemeral KIMI_CODE_HOME builder for stateless API-key execution of `kimi acp`.
 *
 * When KIMI_API_KEY is present in the process environment (typically injected from
 * Sage Vault into an isolated per-task acpWorkDir with TMPDIR), creates a private
 * directory under TMPDIR containing:
 *   - config.toml referencing api_key_env = "KIMI_API_KEY" (never embeds the key)
 *   - credentials/<name>.json (0600) so pre-installed kimi-datasource MCP reads the
 *     same Bearer token without an interactive `/login` OAuth flow
 *   - plugins/installed.json referencing the image-baked kimi-datasource plugin
 *
 * When KIMI_API_KEY is absent, returns undefined so callers fall back to the
 * pre-configured KIMI_CODE_HOME (e.g., interactive OAuth login).
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_KIMI_BASE_URL = 'https://api.kimi.com/coding/v1';
export const DEFAULT_KIMI_OAUTH_HOST = 'https://auth.kimi.com';
export const DEFAULT_KIMI_MODEL = 'k3';
export const DEFAULT_KIMI_MAX_CONTEXT_SIZE = 262_144;
export const DEFAULT_KIMI_DATASOURCE_PLUGIN_DIR = '/opt/kimi-plugins/kimi-datasource';

const PROVIDER_ID = 'kimi-for-coding';

function normalizeEndpoint(value) {
  return value.trim().replace(/\/+$/u, '');
}

/**
 * Matches kimi-datasource.mjs's resolveKimiCodeCredentialName() so the stdio MCP
 * server locates the credential file regardless of region/base_url overrides.
 */
export function resolveKimiCredentialName(baseUrl, oauthHost) {
  const normalizedBase = normalizeEndpoint(baseUrl);
  const normalizedOAuth = normalizeEndpoint(oauthHost);
  if (normalizedBase === DEFAULT_KIMI_BASE_URL && normalizedOAuth === DEFAULT_KIMI_OAUTH_HOST) {
    return 'kimi-code';
  }
  const digest = createHash('sha256')
    .update(JSON.stringify({ oauthHost: normalizedOAuth, baseUrl: normalizedBase }))
    .digest('hex')
    .slice(0, 16);
  return `kimi-code-env-${digest}`;
}

function parsePositiveInt(raw, fallback) {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function prepareKimiHome(env = process.env) {
  const apiKey = env.KIMI_API_KEY?.trim() ?? '';
  if (apiKey.length === 0) return undefined;

  const baseTmp = env.TMPDIR?.trim() || tmpdir();
  mkdirSync(baseTmp, { recursive: true });
  const homeDir = mkdtempSync(join(baseTmp, 'kimi-home-'));
  chmodSync(homeDir, 0o700);

  const baseUrl = normalizeEndpoint(env.KIMI_BASE_URL?.trim() || DEFAULT_KIMI_BASE_URL);
  const oauthHost = normalizeEndpoint(
    env.KIMI_CODE_OAUTH_HOST?.trim() || env.KIMI_OAUTH_HOST?.trim() || DEFAULT_KIMI_OAUTH_HOST
  );
  const model = env.KIMI_MODEL?.trim() || DEFAULT_KIMI_MODEL;
  const maxContextSize = parsePositiveInt(env.KIMI_MODEL_MAX_CONTEXT_SIZE, DEFAULT_KIMI_MAX_CONTEXT_SIZE);
  const modelKey = `${PROVIDER_ID}/${model}`;

  const configToml = [
    `default_model = ${JSON.stringify(modelKey)}`,
    '',
    `[providers.${JSON.stringify(PROVIDER_ID)}]`,
    'type = "kimi"',
    `base_url = ${JSON.stringify(baseUrl)}`,
    'api_key_env = "KIMI_API_KEY"',
    '',
    `[models.${JSON.stringify(modelKey)}]`,
    `provider = ${JSON.stringify(PROVIDER_ID)}`,
    `model = ${JSON.stringify(model)}`,
    `max_context_size = ${maxContextSize}`,
    '',
  ].join('\n');
  writeFileSync(join(homeDir, 'config.toml'), configToml, { encoding: 'utf8', mode: 0o600 });

  const credsDir = join(homeDir, 'credentials');
  mkdirSync(credsDir, { recursive: true, mode: 0o700 });
  const credFile = join(credsDir, `${resolveKimiCredentialName(baseUrl, oauthHost)}.json`);
  writeFileSync(credFile, JSON.stringify({ access_token: apiKey }), { encoding: 'utf8', mode: 0o600 });
  chmodSync(credFile, 0o600);

  const pluginDir = env.KIMI_DATASOURCE_PLUGIN_DIR?.trim() || DEFAULT_KIMI_DATASOURCE_PLUGIN_DIR;
  if (existsSync(join(pluginDir, 'kimi.plugin.json'))) {
    const pluginsDir = join(homeDir, 'plugins');
    mkdirSync(pluginsDir, { recursive: true, mode: 0o700 });
    const installed = {
      version: 1,
      plugins: [
        {
          id: 'kimi-datasource',
          root: resolve(pluginDir),
          source: 'zip-url',
          origin: 'marketplace',
          catalogId: 'kimi-datasource',
          enabled: true,
          installedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    };
    writeFileSync(join(pluginsDir, 'installed.json'), `${JSON.stringify(installed, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  return homeDir;
}

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const prepared = prepareKimiHome(process.env);
  if (prepared !== undefined) {
    process.stdout.write(`${prepared}\n`);
  }
}
