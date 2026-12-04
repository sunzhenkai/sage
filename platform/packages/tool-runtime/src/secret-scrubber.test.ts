import { describe, expect, it } from 'vitest';
import { SecretScrubber } from './secret-scrubber.js';

describe('SecretScrubber', () => {
  it('redacts raw, url-encoded, and base64-encoded secret variants', () => {
    const scrubber = new SecretScrubber();
    const secret = 'demo-secret-alpha+987654/xyz';
    scrubber.register('api_token', secret);

    const urlEncoded = encodeURIComponent(secret);
    const b64 = Buffer.from(secret, 'utf8').toString('base64');

    const text = `raw=${secret} url=${urlEncoded} b64=${b64}`;
    const scrubbed = scrubber.scrub(text);
    expect(scrubbed).toBe('raw=[REDACTED:vault:api_token] url=[REDACTED:vault:api_token] b64=[REDACTED:vault:api_token]');
  });

  it('prefers longer secrets first to avoid partial truncation', () => {
    const scrubber = new SecretScrubber();
    scrubber.register('short_key', 'demo-token-123');
    scrubber.register('long_key', 'demo-token-123-extended');

    expect(scrubber.scrub('using demo-token-123-extended')).toBe('using [REDACTED:vault:long_key]');
  });

  it('ignores overly short values and recursively scrubs objects', () => {
    const scrubber = new SecretScrubber();
    scrubber.register('tiny', 'abc');
    scrubber.register('webhook_secret', 'demo-webhook-secret-999');

    // 'demo-webhook-secret-999' has no URL-special chars, so plaintext + base64 = 2 distinct variants
    expect(scrubber.size).toBe(2);
    const cleaned = scrubber.scrubUnknown({
      url: 'https://example.invalid?token=demo-webhook-secret-999',
      nested: [{ msg: 'tiny abc stays, demo-webhook-secret-999 goes' }],
    });
    expect(cleaned).toEqual({
      url: 'https://example.invalid?token=[REDACTED:vault:webhook_secret]',
      nested: [{ msg: 'tiny abc stays, [REDACTED:vault:webhook_secret] goes' }],
    });
  });
});
