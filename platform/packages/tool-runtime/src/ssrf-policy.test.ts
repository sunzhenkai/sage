import { describe, expect, it } from 'vitest';
import { authorizeOutboundTarget, validateOutboundUrl } from './ssrf-policy.js';

describe('ssrf-policy', () => {
  it('blocks http and private hosts in production mode', async () => {
    expect(() => validateOutboundUrl('http://api.example.com/mcp', { deploymentMode: 'production' })).toThrow('OUTBOUND_HTTPS_REQUIRED');
    expect(() => validateOutboundUrl('https://localhost/mcp', { deploymentMode: 'production' })).toThrow('OUTBOUND_PRIVATE_HOST_DENIED');
    expect(() => validateOutboundUrl('https://service.local/hook', { deploymentMode: 'production' })).toThrow('OUTBOUND_PRIVATE_HOST_DENIED');
    expect(() => validateOutboundUrl('https://10.0.0.5/hook', { deploymentMode: 'production' })).toThrow('OUTBOUND_PRIVATE_HOST_DENIED');

    await expect(
      authorizeOutboundTarget('https://public.example.com/hook', {
        deploymentMode: 'production',
        dns: { resolve: async () => ['192.168.1.10'] },
      })
    ).rejects.toThrow('OUTBOUND_ADDRESS_DENIED');
  });

  it('allows explicitly allowlisted local/LAN targets in local mode', async () => {
    const validated = validateOutboundUrl('http://notify.example.lan:8080/api/messages', {
      deploymentMode: 'local',
      localAllowlist: '*.example.lan,127.0.0.1',
    });
    expect(validated.allowlistedPrivateTarget).toBe(true);
    expect(validated.port).toBe(8080);

    const authorized = await authorizeOutboundTarget('http://notify.example.lan/hook', {
      deploymentMode: 'local',
      localAllowlist: '*.example.lan',
      dns: { resolve: async () => ['192.168.10.20'] },
    });
    expect(authorized.pinnedAddresses).toEqual(['192.168.10.20']);
    expect(() => authorized.reauthorizeConnection('192.168.10.20')).not.toThrow();
    expect(() => authorized.reauthorizeConnection('192.168.10.99')).toThrow('OUTBOUND_DNS_REBINDING_DENIED');
  });

  it('always blocks cloud metadata addresses even in local mode with wildcard allowlist', async () => {
    expect(() =>
      validateOutboundUrl('http://169.254.169.254/latest/meta-data', {
        deploymentMode: 'local',
        localAllowlist: '169.254.169.254,*.internal',
      })
    ).toThrow('OUTBOUND_METADATA_HOST_DENIED');

    await expect(
      authorizeOutboundTarget('http://rebind.example.lan/hook', {
        deploymentMode: 'local',
        localAllowlist: '*.example.lan',
        dns: { resolve: async () => ['169.254.169.254'] },
      })
    ).rejects.toThrow('OUTBOUND_METADATA_HOST_DENIED');
  });
});
