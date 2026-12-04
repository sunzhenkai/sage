import { lookup as defaultDnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isBlockedEgressAddress, type TrustedDnsResolverPort } from './egress.js';

export const LOCAL_EGRESS_ALLOWLIST_ENV = 'SAGE_LOCAL_EGRESS_ALLOWLIST';

export type OutboundDeploymentMode = 'local' | 'pilot' | 'production';

export interface OutboundUrlPolicyOptions {
  readonly deploymentMode: OutboundDeploymentMode;
  readonly localAllowlist?: string;
  readonly allowHttpInLocal?: boolean;
}

export interface OutboundTargetValidation {
  readonly url: URL;
  readonly scheme: 'http' | 'https';
  readonly hostname: string;
  readonly port: number;
  readonly allowlistedPrivateTarget: boolean;
}

const METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'instance-data',
  '169.254.169.254',
]);

const systemDnsResolver: TrustedDnsResolverPort = {
  async resolve(hostname: string): Promise<readonly string[]> {
    const records = await defaultDnsLookup(hostname, { all: true, verbatim: true });
    return records.map((r) => r.address);
  },
};

function isMetadataIp(address: string): boolean {
  const normalized = address.toLowerCase().split('%')[0]!;
  return normalized === '169.254.169.254' || normalized.startsWith('169.254.') || normalized.startsWith('fe80:');
}

function parseAllowlistEntries(raw: string | undefined): readonly string[] {
  if (raw === undefined || raw.trim().length === 0) return [];
  return raw
    .split(/[\s,]+/)
    .map((item) => item.trim().toLowerCase())
    .filter((item) => item.length > 0);
}

function matchAllowlistPattern(hostname: string, pattern: string): boolean {
  if (pattern === hostname) return true;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // '.lan'
    return hostname.endsWith(suffix) && hostname.length > suffix.length;
  }
  return false;
}

export function isLocalAllowlistedHost(hostname: string, localAllowlist?: string): boolean {
  const normalized = hostname.toLowerCase();
  if (METADATA_HOSTS.has(normalized) || (isIP(normalized) !== 0 && isMetadataIp(normalized))) {
    return false;
  }
  const entries = parseAllowlistEntries(localAllowlist);
  return entries.some((pattern) => matchAllowlistPattern(normalized, pattern));
}

/**
 * 按部署模式分档校验出站 HTTP(S) URL：
 * - pilot/production：强制 HTTPS，阻断 localhost、.local、.internal 及所有私网/回环/链路本地 IP。
 * - local：允许通过 `SAGE_LOCAL_EGRESS_ALLOWLIST`（如 `*.lan,127.0.0.1`）显式放行内网 MCP/Notify 目标；云元数据地址始终禁止。
 */
export function validateOutboundUrl(rawUrl: string, options: OutboundUrlPolicyOptions): OutboundTargetValidation {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('OUTBOUND_URL_INVALID');
  }
  if (url.username || url.password || url.hash) {
    throw new Error('OUTBOUND_URL_CREDENTIAL_OR_FRAGMENT');
  }
  const scheme = url.protocol.slice(0, -1);
  if (scheme !== 'http' && scheme !== 'https') {
    throw new Error('OUTBOUND_SCHEME_DENIED');
  }

  const hostname = url.hostname.toLowerCase();
  if (METADATA_HOSTS.has(hostname) || (isIP(hostname) !== 0 && isMetadataIp(hostname))) {
    throw new Error('OUTBOUND_METADATA_HOST_DENIED');
  }

  const allowlistedPrivateTarget =
    options.deploymentMode === 'local' && isLocalAllowlistedHost(hostname, options.localAllowlist);

  if (scheme === 'http' && !(options.deploymentMode === 'local' && (options.allowHttpInLocal ?? true) && allowlistedPrivateTarget)) {
    throw new Error('OUTBOUND_HTTPS_REQUIRED');
  }

  if (!allowlistedPrivateTarget) {
    if (
      hostname === 'localhost' ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      (isIP(hostname) !== 0 && isBlockedEgressAddress(hostname))
    ) {
      throw new Error('OUTBOUND_PRIVATE_HOST_DENIED');
    }
  }

  const port = url.port ? Number(url.port) : scheme === 'https' ? 443 : 80;
  return { url, scheme, hostname, port, allowlistedPrivateTarget };
}

export interface AuthorizedOutboundTarget extends OutboundTargetValidation {
  readonly pinnedAddresses: readonly string[];
  reauthorizeConnection(actualAddress: string): void;
}

export async function authorizeOutboundTarget(
  rawUrl: string,
  options: OutboundUrlPolicyOptions & { readonly dns?: TrustedDnsResolverPort }
): Promise<AuthorizedOutboundTarget> {
  const base = validateOutboundUrl(rawUrl, options);
  if (isIP(base.hostname) !== 0) {
    if (!base.allowlistedPrivateTarget && isBlockedEgressAddress(base.hostname)) {
      throw new Error('OUTBOUND_ADDRESS_DENIED');
    }
    const pinned = Object.freeze([base.hostname]);
    return Object.freeze({
      ...base,
      pinnedAddresses: pinned,
      reauthorizeConnection(actualAddress: string): void {
        const normalized = actualAddress.toLowerCase().split('%')[0]!;
        if (isMetadataIp(normalized) || (!base.allowlistedPrivateTarget && isBlockedEgressAddress(normalized)) || !pinned.includes(normalized)) {
          throw new Error('OUTBOUND_DNS_REBINDING_DENIED');
        }
      },
    });
  }

  const dns = options.dns ?? systemDnsResolver;
  const resolved = await dns.resolve(base.hostname);
  if (resolved.length === 0) {
    throw new Error('OUTBOUND_DNS_RESOLUTION_EMPTY');
  }
  if (resolved.some((addr) => isMetadataIp(addr))) {
    throw new Error('OUTBOUND_METADATA_HOST_DENIED');
  }
  if (!base.allowlistedPrivateTarget && resolved.some((addr) => isBlockedEgressAddress(addr))) {
    throw new Error('OUTBOUND_ADDRESS_DENIED');
  }
  const pinnedAddresses = Object.freeze([...new Set(resolved.map((addr) => addr.toLowerCase()))]);
  return Object.freeze({
    ...base,
    pinnedAddresses,
    reauthorizeConnection(actualAddress: string): void {
      const normalized = actualAddress.toLowerCase().split('%')[0]!;
      if (isMetadataIp(normalized) || (!base.allowlistedPrivateTarget && isBlockedEgressAddress(normalized)) || !pinnedAddresses.includes(normalized)) {
        throw new Error('OUTBOUND_DNS_REBINDING_DENIED');
      }
    },
  });
}
