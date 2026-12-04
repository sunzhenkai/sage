import { expect, it } from 'vitest';
import { referenceEngineAdapterFactory, runDualEngineSuite } from '@sage/agent-platform-conformance';
import { harnixEngineAdapterFactory } from '@sage/harness-harnix';

it('compares Harnix and reference Engine with identical cases/seed', async () => {
  const report = await runDualEngineSuite(referenceEngineAdapterFactory, harnixEngineAdapterFactory);
  expect(report).toMatchObject({ status: 'PASS', seed: 'apgv-seed-v1', sharedCaseCount: 19 });
  expect(report.reference.cases.map((x) => x.id)).toEqual(report.pi.cases.map((x) => x.id));
});
