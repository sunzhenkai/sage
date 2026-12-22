import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import {
  RuntimeEnvValidationError,
  computeSkillDigest,
  parseSkillFrontmatter,
  parseVaultTemplateRefs,
  resolveRuntimeEnv,
  resolveVaultTemplates,
  validateSkillAssetPath,
} from './runtime-env.js';

describe('015_runtime_vault_and_profiles migration', () => {
  it('is additive, rerunnable, and creates vault, profile, binding, and standalone tables', async () => {
    const sql = await readFile(new URL('../migrations/015_runtime_vault_and_profiles.sql', import.meta.url), 'utf8');
    expect(sql.startsWith('BEGIN;')).toBe(true);
    expect(sql.endsWith('COMMIT;\n')).toBe(true);
    for (const table of [
      'vault_secrets',
      'vault_secret_values',
      'runtime_profiles',
      'app_runtime_bindings',
      'schedule_runtime_bindings',
      'task_standalone_inputs',
    ]) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    }
    expect(sql).toContain('ADD COLUMN IF NOT EXISTS resolved_runtime_env jsonb');
    expect(sql).toContain('ON DELETE CASCADE');
    expect(sql).not.toMatch(/DROP\s+TABLE/i);
    expect(sql).not.toMatch(/DROP\s+COLUMN/i);
    expect(sql).not.toMatch(/\bDELETE\s+FROM\b/i);
  });
});

describe('resolveRuntimeEnv', () => {
  it('merges four layers deterministically: global -> profile -> binding -> run', () => {
    const snapshot = resolveRuntimeEnv({
      globalDefaults: {
        harnessKind: 'native',
        providerConnectionId: 'conn-global',
        modelId: 'model-global',
      },
      profile: {
        id: 'prof-ops',
        config: {
          harness: { kind: 'pi' },
          provider: { connectionId: 'conn-prof', modelId: 'model-prof' },
          skillSlugs: ['skill-a', 'skill-b'],
          mcpServerIds: ['mcp-1'],
          vaultSecretNames: ['SECRET_A'],
          envVars: { REGION: 'us-east', MODE: 'profile' },
          executionPolicy: { permissionMode: 'readonly', maxTurns: 10 },
        },
      },
      bindingOverride: {
        skillSlugs: ['skill-c'],
        envVars: { MODE: 'app', APP_FLAG: '1' },
        notify: { channelIds: ['ch-hela'], onEvents: ['failed'], enableAgentTool: true, maxAgentAlerts: 3 },
      },
      runOverride: {
        harness: { kind: 'acp', acpAgentId: 'codex' },
        executionPolicy: { maxTurns: 16 },
      },
    });

    expect(snapshot).toEqual({
      schemaVersion: 'RuntimeEnvSnapshot.v1',
      profileId: 'prof-ops',
      harness: { kind: 'acp', acpAgentId: 'codex' },
      provider: { connectionId: 'conn-prof', modelId: 'model-prof' },
      skillSlugs: ['skill-c'],
      mcpServerIds: ['mcp-1'],
      vaultSecretNames: ['SECRET_A'],
      notify: {
        channelIds: ['ch-hela'],
        onEvents: ['failed'],
        enableAgentTool: true,
        maxAgentAlerts: 3,
      },
      capabilities: [],
      envVars: { REGION: 'us-east', MODE: 'app', APP_FLAG: '1' },
      executionPolicy: { permissionMode: 'readonly', maxTurns: 16 },
    });
  });

  it('merges five layers losslessly via overrideLayers (global -> profile -> app -> schedule -> run)', () => {
    const snapshot = resolveRuntimeEnv({
      globalDefaults: { harnessKind: 'native', providerConnectionId: 'conn-global', modelId: 'model-global' },
      profile: {
        id: 'prof-base',
        config: {
          harness: { kind: 'acp', acpAgentId: 'kimi' },
          vaultSecretNames: ['BASE_SECRET'],
          envVars: { BASE: '1', SHARED: 'profile' },
          executionPolicy: { permissionMode: 'allow_all', maxTurns: 20, timeoutMs: 300_000 },
        },
      },
      overrideLayers: [
        {
          vaultSecretNames: ['AGENT_API_KEY', 'MARKET_API_KEY'],
          skillSlugs: ['market-skill'],
          mcpServerIds: ['mcp-data'],
          capabilities: ['capability://web-tools/v1'],
          notify: { channelIds: ['ch-feishu'], onEvents: ['failed', 'timeout'], enableAgentTool: true, maxAgentAlerts: 4 },
          envVars: { SHARED: 'app', MARKET_API_URL: 'https://market.example.invalid' },
          executionPolicy: { maxToolCalls: 40, maxTokens: 2_000_000 },
        },
        {
          envVars: { TASK_WINDOW: 'premarket' },
          notify: { onEvents: ['succeeded', 'failed'] },
          executionPolicy: { maxTurns: 12 },
        },
      ],
      runOverride: {
        envVars: { RUN_TAG: 'manual-check' },
      },
    });

    expect(snapshot).toEqual({
      schemaVersion: 'RuntimeEnvSnapshot.v1',
      profileId: 'prof-base',
      harness: { kind: 'acp', acpAgentId: 'kimi' },
      provider: { connectionId: 'conn-global', modelId: 'model-global' },
      skillSlugs: ['market-skill'],
      mcpServerIds: ['mcp-data'],
      vaultSecretNames: ['AGENT_API_KEY', 'MARKET_API_KEY'],
      capabilities: ['capability://web-tools/v1'],
      notify: {
        channelIds: ['ch-feishu'],
        onEvents: ['succeeded', 'failed'],
        enableAgentTool: true,
        maxAgentAlerts: 4,
      },
      envVars: {
        BASE: '1',
        SHARED: 'app',
        MARKET_API_URL: 'https://market.example.invalid',
        TASK_WINDOW: 'premarket',
        RUN_TAG: 'manual-check',
      },
      executionPolicy: {
        permissionMode: 'allow_all',
        maxTurns: 12,
        maxToolCalls: 40,
        maxTokens: 2_000_000,
        timeoutMs: 300_000,
      },
    });
  });

  it('clears lower modelId when overriding provider connectionId without explicit modelId', () => {
    const snapshot = resolveRuntimeEnv({
      globalDefaults: { providerConnectionId: 'conn-1', modelId: 'gpt-4o' },
      runOverride: { provider: { connectionId: 'conn-2' } },
    });
    expect(snapshot.provider).toEqual({ connectionId: 'conn-2' });
  });

  it('rejects sensitive envVar names and credential-like values', () => {
    expect(() =>
      resolveRuntimeEnv({
        runOverride: { envVars: { OPENAI_API_KEY: 'placeholder-value' } },
      })
    ).toThrow(RuntimeEnvValidationError);

    expect(() =>
      resolveRuntimeEnv({
        runOverride: { envVars: { CUSTOM_ENDPOINT_HEADER: 'ghp_example_token_value' } },
      })
    ).toThrow(RuntimeEnvValidationError);
  });
});

describe('vault templates', () => {
  it('extracts sorted unique vault refs recursively', () => {
    const refs = parseVaultTemplateRefs({
      url: 'https://example.invalid/hook',
      headers: { Authorization: 'Bearer {{vault:api_token}}', 'X-Org': '{{vault:org.id}}' },
      nested: ['{{vault:api_token}}', '{{vault:extra-key}}'],
    });
    expect(refs).toEqual(['api_token', 'extra-key', 'org.id']);
  });

  it('resolves templates and returns used plaintext secrets', async () => {
    const resolved = await resolveVaultTemplates(
      { headers: { Authorization: 'Bearer {{vault:demo_token}}' } },
      (name) => (name === 'demo_token' ? 'demo-secret-value-123456' : undefined)
    );
    expect(resolved.value).toEqual({ headers: { Authorization: 'Bearer demo-secret-value-123456' } });
    expect(resolved.usedSecrets).toEqual([{ name: 'demo_token', plaintext: 'demo-secret-value-123456' }]);
  });

  it('fails closed when a referenced vault secret is missing', async () => {
    await expect(
      resolveVaultTemplates('{{vault:missing_key}}', () => undefined)
    ).rejects.toMatchObject({ code: 'VAULT_SECRET_MISSING' });
  });
});

describe('runtime skills helpers', () => {
  it('validates asset relative paths strictly', () => {
    expect(validateSkillAssetPath('references/guide.md')).toBeUndefined();
    expect(validateSkillAssetPath('scripts/run.sh')).toBeUndefined();
    expect(validateSkillAssetPath('../etc/passwd')).toBeDefined();
    expect(validateSkillAssetPath('/abs/path')).toBeDefined();
    expect(validateSkillAssetPath('a\\b')).toBeDefined();
    expect(validateSkillAssetPath('a/./b')).toBeDefined();
    expect(validateSkillAssetPath('')).toBeDefined();
  });

  it('parses SKILL.md YAML frontmatter and computes deterministic digest', () => {
    const md = `---
name: "Ops Runbook"
description: Check cluster health
version: 1.2.0
tags: [ops, k8s]
---

# Body`;
    expect(parseSkillFrontmatter(md)).toEqual({
      name: 'Ops Runbook',
      description: 'Check cluster health',
      version: '1.2.0',
      tags: ['ops', 'k8s'],
    });
    const d1 = computeSkillDigest(md, [
      { path: 'b.txt', content: '2' },
      { path: 'a.txt', content: '1' },
    ]);
    const d2 = computeSkillDigest(md, [
      { path: 'a.txt', content: '1' },
      { path: 'b.txt', content: '2' },
    ]);
    expect(d1).toBe(d2);
    expect(d1).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});
