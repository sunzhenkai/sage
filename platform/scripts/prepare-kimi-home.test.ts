import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareKimiHome, resolveKimiCredentialName } from './prepare-kimi-home.mjs';

const createdDirs: string[] = [];

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('prepare-kimi-home', () => {
  it('returns undefined when KIMI_API_KEY is absent or blank', () => {
    expect(prepareKimiHome({})).toBeUndefined();
    expect(prepareKimiHome({ KIMI_API_KEY: '   ' })).toBeUndefined();
  });

  it('creates an ephemeral KIMI_CODE_HOME with config.toml, 0600 credentials, and installed plugin', () => {
    const baseTmp = mkdtempSync(join(tmpdir(), 'prepare-kimi-home-test-'));
    createdDirs.push(baseTmp);
    const pluginDir = join(baseTmp, 'fake-datasource');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(join(pluginDir, 'kimi.plugin.json'), '{"name":"kimi-datasource"}', 'utf8');

    const homeDir = prepareKimiHome({
      TMPDIR: baseTmp,
      KIMI_API_KEY: 'dummy-test-token-value',
      KIMI_MODEL: 'k3.1-pro',
      KIMI_DATASOURCE_PLUGIN_DIR: pluginDir,
    });

    expect(homeDir).toBeDefined();
    expect(homeDir!.startsWith(baseTmp)).toBe(true);
    expect(statSync(homeDir!).mode & 0o777).toBe(0o700);

    const configToml = readFileSync(join(homeDir!, 'config.toml'), 'utf8');
    expect(configToml).toContain('default_model = "kimi-for-coding/k3.1-pro"');
    expect(configToml).toContain('api_key_env = "KIMI_API_KEY"');
    expect(configToml).toContain('base_url = "https://api.kimi.com/coding/v1"');
    expect(configToml).not.toContain('dummy-test-token-value');

    const credPath = join(homeDir!, 'credentials', 'kimi-code.json');
    expect(statSync(credPath).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(credPath, 'utf8'))).toEqual({ access_token: 'dummy-test-token-value' });

    const installed = JSON.parse(readFileSync(join(homeDir!, 'plugins', 'installed.json'), 'utf8')) as {
      version: number;
      plugins: Array<{ id: string; root: string; enabled: boolean }>;
    };
    expect(installed.version).toBe(1);
    expect(installed.plugins).toHaveLength(1);
    expect(installed.plugins[0]).toMatchObject({
      id: 'kimi-datasource',
      root: pluginDir,
      enabled: true,
    });
  });

  it('uses hashed credential filename for custom base URLs and omits plugins when plugin dir is absent', () => {
    const baseTmp = mkdtempSync(join(tmpdir(), 'prepare-kimi-home-custom-'));
    createdDirs.push(baseTmp);

    const expectedCredName = resolveKimiCredentialName('https://api.kimi.ai/coding/v1/', 'https://auth.kimi.com');
    expect(expectedCredName).toMatch(/^kimi-code-env-[0-9a-f]{16}$/u);

    const homeDir = prepareKimiHome({
      TMPDIR: baseTmp,
      KIMI_API_KEY: 'dummy-global-token',
      KIMI_BASE_URL: 'https://api.kimi.ai/coding/v1/',
      KIMI_DATASOURCE_PLUGIN_DIR: join(baseTmp, 'missing-plugin'),
    });

    expect(homeDir).toBeDefined();
    expect(existsSync(join(homeDir!, 'credentials', `${expectedCredName}.json`))).toBe(true);
    expect(existsSync(join(homeDir!, 'plugins', 'installed.json'))).toBe(false);
  });

  it('prints only the prepared path when executed as a CLI script', () => {
    const baseTmp = mkdtempSync(join(tmpdir(), 'prepare-kimi-home-cli-'));
    createdDirs.push(baseTmp);

    const out = execFileSync(process.execPath, ['scripts/prepare-kimi-home.mjs'], {
      encoding: 'utf8',
      env: { ...process.env, TMPDIR: baseTmp, KIMI_API_KEY: 'dummy-cli-token' },
    }).trim();

    expect(out.startsWith(baseTmp)).toBe(true);
    expect(out).not.toContain('dummy-cli-token');
    expect(existsSync(join(out, 'config.toml'))).toBe(true);
  });
});
