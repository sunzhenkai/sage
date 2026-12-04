import { describe, expect, it } from 'vitest';
import { findHarnessBoundaryViolations } from './check-harness-boundaries.mjs';

const manifest = { dependencies: {}, devDependencies: {}, peerDependencies: {} };

const violations = (text: string, packageName = 'agent-runtime-conformance'): string[] =>
  findHarnessBoundaryViolations({
    packageName,
    normalized: `packages/${packageName}/src/fixture.ts`,
    text,
    manifest,
  });

describe('Harness dependency/import boundary scanner', () => {
  it('forbids direct Pi SDK imports across all packages including harness-harnix', () => {
    expect(violations("import type { Agent } from '@mariozechner/pi-agent-core';")).toHaveLength(1);
    expect(violations("import type { Agent } from '@mariozechner/pi-agent-core';", 'harness-harnix')).toHaveLength(1);
  });

  it('allows harnix SDK imports only inside harness-harnix', () => {
    expect(violations("import { createHarness } from 'harnix';")).toEqual([
      'packages/agent-runtime-conformance/src/fixture.ts: Harnix SDK import is restricted to packages/harness-harnix: harnix',
    ]);
    expect(violations("import { createHarness } from 'harnix';", 'harness-harnix')).toEqual([]);
  });

  it.each([
    ['provider SDK', "import { Client } from '@aws-sdk/client-bedrock-runtime';"],
    ['MCP SDK', "import { Client } from '@modelcontextprotocol/sdk/client/index.js';"],
    ['database driver', "import { Pool } from 'pg';"],
    ['authority package', "import { InMemoryConsumptionLedger } from '@sage/local-fakes';"],
  ])('rejects direct %s from the Harnix adapter', (_name, source) => {
    expect(violations(source, 'harness-harnix')).toHaveLength(1);
  });

  it('rejects authority-shaped serialized fields from the Harnix adapter', () => {
    expect(violations('export const proposal = { providerClient: undefined };', 'harness-harnix')).toEqual([
      'packages/harness-harnix/src/fixture.ts: Harnix adapter exposes forbidden authority field providerClient',
    ]);
  });

  it('restricts harnix manifest dependencies to harness-harnix', () => {
    expect(
      findHarnessBoundaryViolations({
        packageName: 'agent-lib',
        normalized: 'packages/agent-lib/package.json',
        text: '{}',
        manifest: { dependencies: { harnix: 'file:../../vendor/harnix/harnix.tgz' } },
        isManifest: true,
      })
    ).toEqual([
      'packages/agent-lib/package.json: Harnix SDK dependency is restricted to @sage/harness-harnix: harnix',
    ]);
    expect(
      findHarnessBoundaryViolations({
        packageName: 'harness-harnix',
        normalized: 'packages/harness-harnix/package.json',
        text: '{}',
        manifest: { dependencies: { harnix: 'file:../../vendor/harnix/harnix.tgz' } },
        isManifest: true,
      })
    ).toEqual([]);
  });
});
