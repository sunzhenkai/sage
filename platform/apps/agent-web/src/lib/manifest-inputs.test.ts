import { describe, expect, it } from 'vitest';
import {
  formatHeaderLines,
  formStateToPreflight,
  mergeEffectiveManifestInputs,
  parseHeaderLines,
  parsePreflightScalar,
  preflightToFormState,
} from './manifest-inputs';

describe('manifest-inputs helpers', () => {
  it('merges top-level and task-level inputs with task override precedence', () => {
    const merged = mergeEffectiveManifestInputs(
      [
        { name: 'region', type: 'string', required: false, default: 'us' },
        { name: 'days', type: 'number', required: false, default: 7 },
      ],
      [
        { name: 'region', type: 'string', required: true, enum: ['asia', 'us'], default: 'asia' },
        { name: 'strict', type: 'string', required: false, default: 'yes' },
      ]
    );
    expect(merged).toEqual([
      { name: 'region', type: 'string', required: true, enum: ['asia', 'us'], default: 'asia' },
      { name: 'days', type: 'number', required: false, default: 7 },
      { name: 'strict', type: 'string', required: false, default: 'yes' },
    ]);
  });

  it('round-trips preflight equals and in forms cleanly', () => {
    const eqState = preflightToFormState({
      kind: 'http-json',
      url: '{{env:MARKET_API_URL}}/api/market/global',
      method: 'GET',
      headers: { Authorization: 'Bearer {{vault:MARKET_API_KEY}}' },
      timeoutMs: 4000,
      jsonPath: 'markets.CN.day_type',
      equals: 'trading',
      onError: 'run',
    });
    expect(eqState.enabled).toBe(true);
    expect(eqState.matchMode).toBe('equals');
    expect(formStateToPreflight(eqState)).toEqual({
      ok: true,
      value: {
        kind: 'http-json',
        url: '{{env:MARKET_API_URL}}/api/market/global',
        method: 'GET',
        headers: { Authorization: 'Bearer {{vault:MARKET_API_KEY}}' },
        timeoutMs: 4000,
        jsonPath: 'markets.CN.day_type',
        equals: 'trading',
        onError: 'run',
      },
    });

    const inState = preflightToFormState({
      kind: 'http-json',
      url: 'https://status.example.invalid/market',
      jsonPath: 'code',
      in: [1, true, 'open'],
      onError: 'skip',
    });
    expect(inState.matchMode).toBe('in');
    expect(formStateToPreflight(inState)).toEqual({
      ok: true,
      value: {
        kind: 'http-json',
        url: 'https://status.example.invalid/market',
        method: 'GET',
        timeoutMs: 5000,
        jsonPath: 'code',
        in: [1, true, 'open'],
        onError: 'skip',
      },
    });
  });

  it('rejects incomplete enabled preflight and parses headers/scalars accurately', () => {
    expect(formStateToPreflight({ ...preflightToFormState(), enabled: true })).toEqual({ ok: false });
    expect(parsePreflightScalar('true')).toBe(true);
    expect(parsePreflightScalar('42')).toBe(42);
    expect(parsePreflightScalar('000001')).toBe('000001');
    expect(parseHeaderLines(formatHeaderLines({ Authorization: 'Bearer {{vault:k}}', Accept: 'application/json' }))).toEqual({
      Authorization: 'Bearer {{vault:k}}',
      Accept: 'application/json',
    });
  });
});
