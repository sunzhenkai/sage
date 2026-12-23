import { describe, expect, it } from 'vitest';

import { checkWorkspaceTestScripts, findWorkspaceTestScriptViolations } from './check-test-scripts.mjs';

describe('workspace test script gate', () => {
  it('accepts vitest auto-discovery with dist exclusions', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/agent-package-release',
        packageJson: {
          scripts: {
            test: "vitest run --exclude '**/dist/**' --exclude '**/dist-types/**'",
          },
        },
        testFiles: ['src/index.test.ts', 'src/source-manifest.v2.test.ts'],
      }),
    ).toEqual([]);
  });

  it('accepts vitest scoped to src directory', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/example',
        packageJson: { scripts: { test: 'vitest run src' } },
        testFiles: ['src/index.test.ts'],
      }),
    ).toEqual([]);
  });

  it('accepts composed test:unit and test:integration scripts without hardcoded file lists', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/example',
        packageJson: {
          scripts: {
            'test:unit': "vitest run --exclude '**/dist/**' --exclude '**/*.integration.test.ts'",
            'test:integration': "vitest run --exclude '**/dist/**' src/integration",
            test: 'pnpm test:unit && pnpm test:integration',
          },
        },
        testFiles: ['src/index.test.ts', 'src/integration/db.integration.test.ts'],
      }),
    ).toEqual([]);
  });

  it('ignores workspace packages without test files', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/types-only',
        packageJson: { scripts: {} },
        testFiles: [],
      }),
    ).toEqual([]);
  });

  it('rejects packages that have test files but omit scripts.test', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/harness-harnix',
        packageJson: { scripts: { build: 'tsc -p tsconfig.json' } },
        testFiles: ['src/index.test.ts'],
      }),
    ).toEqual(['packages/harness-harnix: missing scripts.test (found 1 test file(s))']);
  });

  it('rejects hardcoded single-file or glob test lists in scripts.test', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/agent-package-release',
        packageJson: {
          scripts: {
            test: 'vitest run src/index.test.ts src/compiler.test.ts',
          },
        },
        testFiles: ['src/index.test.ts', 'src/compiler.test.ts', 'src/source-manifest.v2.test.ts'],
      }),
    ).toEqual([
      'packages/agent-package-release: scripts.test hardcodes test file filter(s): src/index.test.ts, src/compiler.test.ts',
      "packages/agent-package-release: scripts.test must exclude dist artifacts (e.g. --exclude '**/dist/**' --exclude '**/dist-types/**') or scope vitest to src",
    ]);
  });

  it('rejects hardcoded file lists hidden inside referenced test:* scripts', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/example',
        packageJson: {
          scripts: {
            'test:unit': "vitest run --exclude '**/dist/**' src/index.test.ts",
            test: 'pnpm test:unit',
          },
        },
        testFiles: ['src/index.test.ts', 'src/other.test.ts'],
      }),
    ).toEqual([
      'packages/example: scripts.test:unit hardcodes test file filter(s): src/index.test.ts',
    ]);
  });

  it('rejects bare vitest run without dist exclusion or src scoping', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/example',
        packageJson: { scripts: { test: 'vitest run' } },
        testFiles: ['src/index.test.ts'],
      }),
    ).toEqual([
      "packages/example: scripts.test must exclude dist artifacts (e.g. --exclude '**/dist/**' --exclude '**/dist-types/**') or scope vitest to src",
    ]);
  });

  it('rejects placeholder scripts.test that does not invoke vitest', () => {
    expect(
      findWorkspaceTestScriptViolations({
        workspacePackageDir: 'packages/example',
        packageJson: { scripts: { test: 'echo ok' } },
        testFiles: ['src/index.test.ts'],
      }),
    ).toEqual(['packages/example: scripts.test must invoke vitest to execute discovered test files']);
  });

  it('passes for all workspace packages in the current repository', async () => {
    expect(await checkWorkspaceTestScripts()).toEqual([]);
  });
});
