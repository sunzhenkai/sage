import { describe, expect, it } from 'vitest';
import {
  evaluateSchedulePreflight,
  extractJsonDotPath,
  PREFLIGHT_MAX_BODY_BYTES,
} from './schedule-preflight.js';

const publicPolicy = {
  deploymentMode: 'production' as const,
  dns: { resolve: async () => ['93.184.216.34'] },
};

const localPolicy = {
  deploymentMode: 'local' as const,
  localAllowlist: '*.example.internal,127.0.0.1',
  allowHttpInLocal: true,
  dns: { resolve: async () => ['127.0.0.1'] },
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('extractJsonDotPath', () => {
  it('reads nested objects, array indices, and static key-match selectors safely while blocking prototype traversal', () => {
    const payload = {
      markets: { CN: { day_type: 'trading', sessions: ['am', 'pm'] } },
      globalMarkets: [
        { market: 'US', day_type: 'holiday', phase: 'closed' },
        { market: 'CN', day_type: 'trading', phase: 'open' },
      ],
    };
    expect(extractJsonDotPath(payload, 'markets.CN.day_type')).toEqual({ found: true, value: 'trading' });
    expect(extractJsonDotPath(payload, 'markets.CN.sessions.1')).toEqual({ found: true, value: 'pm' });
    expect(extractJsonDotPath(payload, 'globalMarkets[market=CN].day_type')).toEqual({ found: true, value: 'trading' });
    expect(extractJsonDotPath(payload, 'globalMarkets[market=US].phase')).toEqual({ found: true, value: 'closed' });
    expect(extractJsonDotPath(payload, 'globalMarkets[market=HK].day_type')).toEqual({ found: false, value: undefined });
    expect(extractJsonDotPath(payload, 'globalMarkets[__proto__=x].day_type')).toEqual({ found: false, value: undefined });
    expect(extractJsonDotPath(payload, 'markets.US.day_type')).toEqual({ found: false, value: undefined });
    expect(extractJsonDotPath(payload, '__proto__.polluted')).toEqual({ found: false, value: undefined });
    expect(extractJsonDotPath(payload, 'markets.constructor')).toEqual({ found: false, value: undefined });
  });
});

describe('evaluateSchedulePreflight', () => {
  it('matches equals and in predicates after expanding env url and vault headers', async () => {
    let seenUrl = '';
    let seenAuth = '';
    const outcome = await evaluateSchedulePreflight({
      preflight: {
        kind: 'http-json',
        url: '{{env:MARKET_API_BASE}}/api/market/global',
        headers: { Authorization: 'Bearer {{vault:API_TOKEN}}' },
        jsonPath: 'markets.CN.day_type',
        equals: 'trading',
      },
      envVars: { MARKET_API_BASE: 'http://market.example.internal:8045/' },
      resolveVaultSecret: (name) => (name === 'API_TOKEN' ? 'secret-token-value-999999' : undefined),
      outboundPolicy: localPolicy,
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenAuth = String((init?.headers as Record<string, string>)['Authorization'] ?? '');
        return jsonResponse({ markets: { CN: { day_type: 'trading' } } });
      },
    });
    expect(seenUrl).toBe('http://market.example.internal:8045/api/market/global');
    expect(seenAuth).toBe('Bearer secret-token-value-999999');
    expect(outcome).toMatchObject({ decision: 'run', matched: true, actualValue: 'trading' });

    const inOutcome = await evaluateSchedulePreflight({
      preflight: {
        kind: 'http-json',
        url: 'https://api.example.com/status',
        jsonPath: 'phase',
        in: ['premarket', 'open'],
      },
      outboundPolicy: publicPolicy,
      fetchImpl: async () => jsonResponse({ phase: 'open' }),
    });
    expect(inOutcome).toMatchObject({ decision: 'run', matched: true, actualValue: 'open' });
  });

  it('skips with PREFLIGHT_CONDITION_UNMET when predicate does not match', async () => {
    const outcome = await evaluateSchedulePreflight({
      preflight: {
        kind: 'http-json',
        url: 'https://api.example.com/status',
        jsonPath: 'markets.CN.day_type',
        equals: 'trading',
      },
      outboundPolicy: publicPolicy,
      fetchImpl: async () => jsonResponse({ markets: { CN: { day_type: 'holiday' } } }),
    });
    expect(outcome).toMatchObject({
      decision: 'skip',
      errorCode: 'PREFLIGHT_CONDITION_UNMET',
      actualValue: 'holiday',
    });
    if (outcome.decision === 'skip') {
      expect(outcome.detail).toContain('markets.CN.day_type="holiday"');
    }
  });

  it('honors onError default run, skip, and fail while scrubbing secrets from error details', async () => {
    const secret = 'super-secret-preflight-value';
    const basePreflight = {
      kind: 'http-json' as const,
      url: 'https://api.example.com/status',
      headers: { Authorization: 'Bearer {{vault:API_TOKEN}}' },
      jsonPath: 'ok',
      equals: true,
    };
    const failingFetch: typeof fetch = async () => {
      throw new Error(`network failure leaking ${secret}`);
    };

    // Default onError = 'run'
    const defRun = await evaluateSchedulePreflight({
      preflight: basePreflight,
      resolveVaultSecret: () => secret,
      outboundPolicy: publicPolicy,
      fetchImpl: failingFetch,
    });
    expect(defRun.decision).toBe('run');
    if (defRun.decision === 'run') {
      expect(defRun.matched).toBe(false);
      expect(defRun.reason).not.toContain(secret);
      expect(defRun.reason).toContain('[REDACTED:vault:API_TOKEN]');
    }

    const onErrSkip = await evaluateSchedulePreflight({
      preflight: { ...basePreflight, onError: 'skip' },
      resolveVaultSecret: () => secret,
      outboundPolicy: publicPolicy,
      fetchImpl: failingFetch,
    });
    expect(onErrSkip.decision).toBe('skip');
    if (onErrSkip.decision === 'skip') {
      expect(onErrSkip.errorCode).toBe('PREFLIGHT_PROBE_FAILED');
      expect(onErrSkip.detail).not.toContain(secret);
    }

    const onErrFail = await evaluateSchedulePreflight({
      preflight: { ...basePreflight, onError: 'fail' },
      resolveVaultSecret: () => secret,
      outboundPolicy: publicPolicy,
      fetchImpl: failingFetch,
    });
    expect(onErrFail.decision).toBe('fail');
    if (onErrFail.decision === 'fail') {
      expect(onErrFail.errorCode).toBe('PREFLIGHT_PROBE_FAILED');
      expect(onErrFail.detail).not.toContain(secret);
    }
  });

  it('fails closed on SSRF policy violations even when onError=run', async () => {
    let fetchCalled = false;
    const outcome = await evaluateSchedulePreflight({
      preflight: {
        kind: 'http-json',
        url: 'http://169.254.169.254/latest/meta-data',
        jsonPath: 'ok',
        equals: true,
        onError: 'run',
      },
      outboundPolicy: localPolicy,
      fetchImpl: async () => {
        fetchCalled = true;
        return jsonResponse({ ok: true });
      },
    });
    expect(fetchCalled).toBe(false);
    expect(outcome).toMatchObject({ decision: 'fail', errorCode: 'PREFLIGHT_SSRF_DENIED' });
  });

  it('rejects redirects and oversized response bodies', async () => {
    const redirected = await evaluateSchedulePreflight({
      preflight: {
        kind: 'http-json',
        url: 'https://api.example.com/status',
        jsonPath: 'ok',
        equals: true,
        onError: 'fail',
      },
      outboundPolicy: publicPolicy,
      fetchImpl: async () => new Response(null, { status: 302, headers: { location: 'https://other.example.com' } }),
    });
    expect(redirected).toMatchObject({ decision: 'fail', errorCode: 'PREFLIGHT_PROBE_FAILED' });

    const oversized = await evaluateSchedulePreflight({
      preflight: {
        kind: 'http-json',
        url: 'https://api.example.com/status',
        jsonPath: 'ok',
        equals: true,
        onError: 'fail',
      },
      outboundPolicy: publicPolicy,
      fetchImpl: async () => new Response('x'.repeat(PREFLIGHT_MAX_BODY_BYTES + 10), { status: 200 }),
    });
    expect(oversized).toMatchObject({ decision: 'fail', errorCode: 'PREFLIGHT_PROBE_FAILED' });
  });
});
