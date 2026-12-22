import type { SchedulePreflightCondition } from '@sage/platform-ports';
import type { TrustedDnsResolverPort } from './egress.js';
import { SecretScrubber } from './secret-scrubber.js';
import { authorizeOutboundTarget, type OutboundUrlPolicyOptions } from './ssrf-policy.js';

export const PREFLIGHT_MAX_BODY_BYTES = 256 * 1024;

const ENV_TEMPLATE_PATTERN = /\{\{env:([A-Za-z_][A-Za-z0-9_]{0,127})\}\}/g;
const VAULT_TEMPLATE_PATTERN = /\{\{vault:([a-zA-Z][a-zA-Z0-9_.-]{0,63})\}\}/g;
const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const KEY_SELECTOR_SEGMENT_PATTERN = /^([A-Za-z0-9_-]+)\[([A-Za-z0-9_-]+)=([A-Za-z0-9_-]+)\]$/;

export interface EvaluateSchedulePreflightInput {
  readonly preflight: SchedulePreflightCondition;
  readonly envVars?: Readonly<Record<string, string>>;
  readonly resolveVaultSecret?: (name: string) => Promise<string | undefined> | string | undefined;
  readonly outboundPolicy: OutboundUrlPolicyOptions & { readonly dns?: TrustedDnsResolverPort };
  readonly fetchImpl?: typeof fetch;
}

export type SchedulePreflightOutcome =
  | { readonly decision: 'run'; readonly reason: string; readonly matched: boolean; readonly actualValue?: unknown }
  | { readonly decision: 'skip'; readonly errorCode: 'PREFLIGHT_CONDITION_UNMET' | 'PREFLIGHT_PROBE_FAILED'; readonly detail: string; readonly actualValue?: unknown }
  | { readonly decision: 'fail'; readonly errorCode: 'PREFLIGHT_PROBE_FAILED' | 'PREFLIGHT_SSRF_DENIED'; readonly detail: string };

/** 纯点路径 JSON 取值：允许对象自有属性、非负数组下标以及静态数组按键匹配 `items[key=val]`，严禁原型链访问或动态表达式。 */
export function extractJsonDotPath(root: unknown, dotPath: string): { readonly found: boolean; readonly value: unknown } {
  const segments = dotPath.split('.');
  let current: unknown = root;
  for (const segment of segments) {
    if (segment.length === 0 || FORBIDDEN_PATH_SEGMENTS.has(segment)) {
      return { found: false, value: undefined };
    }
    if (current === null || current === undefined || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    const selector = KEY_SELECTOR_SEGMENT_PATTERN.exec(segment);
    if (selector !== null) {
      const arrayProp = selector[1]!;
      const matchField = selector[2]!;
      const matchValue = selector[3]!;
      if (FORBIDDEN_PATH_SEGMENTS.has(arrayProp) || FORBIDDEN_PATH_SEGMENTS.has(matchField)) {
        return { found: false, value: undefined };
      }
      if (Array.isArray(current) || !Object.prototype.hasOwnProperty.call(current, arrayProp)) {
        return { found: false, value: undefined };
      }
      const list = (current as Record<string, unknown>)[arrayProp];
      if (!Array.isArray(list)) {
        return { found: false, value: undefined };
      }
      const matched = list.find((item) => {
        if (item === null || item === undefined || typeof item !== 'object' || Array.isArray(item)) return false;
        if (!Object.prototype.hasOwnProperty.call(item, matchField)) return false;
        const fieldVal = (item as Record<string, unknown>)[matchField];
        return (typeof fieldVal === 'string' || typeof fieldVal === 'number' || typeof fieldVal === 'boolean')
          && String(fieldVal) === matchValue;
      });
      if (matched === undefined) return { found: false, value: undefined };
      current = matched;
      continue;
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return { found: false, value: undefined };
      const idx = Number(segment);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.length) return { found: false, value: undefined };
      current = current[idx];
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function expandEnvUrl(rawUrl: string, envVars: Readonly<Record<string, string>> | undefined): string {
  let missingVar: string | undefined;
  const expanded = rawUrl.replace(ENV_TEMPLATE_PATTERN, (_match, name: string) => {
    const val = envVars?.[name];
    if (val === undefined || val.trim().length === 0) {
      missingVar = name;
      return '';
    }
    return val.trim().replace(/\/+$/, '');
  });
  if (missingVar !== undefined) {
    throw new Error(`PREFLIGHT_ENV_MISSING: env var '${missingVar}' is not defined in runtime environment`);
  }
  return expanded;
}

async function resolveHeaderTemplates(
  headers: Readonly<Record<string, string>> | undefined,
  resolveVaultSecret: EvaluateSchedulePreflightInput['resolveVaultSecret'],
  scrubber: SecretScrubber
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  for (const [key, template] of Object.entries(headers)) {
    const refs: string[] = [];
    VAULT_TEMPLATE_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = VAULT_TEMPLATE_PATTERN.exec(template)) !== null) {
      if (match[1]) refs.push(match[1]);
    }
    if (refs.length === 0) {
      out[key] = template;
      continue;
    }
    if (resolveVaultSecret === undefined) {
      throw new Error(`PREFLIGHT_VAULT_UNAVAILABLE: cannot resolve vault secret '${refs[0]}'`);
    }
    const resolvedMap = new Map<string, string>();
    for (const name of refs) {
      if (resolvedMap.has(name)) continue;
      const plaintext = await resolveVaultSecret(name);
      if (plaintext === undefined) {
        throw new Error(`PREFLIGHT_VAULT_SECRET_MISSING: vault secret '${name}' is not present`);
      }
      scrubber.register(name, plaintext);
      resolvedMap.set(name, plaintext);
    }
    out[key] = template.replace(VAULT_TEMPLATE_PATTERN, (_full, name: string) => resolvedMap.get(name) ?? '');
  }
  return out;
}

async function readBoundedBody(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`PREFLIGHT_BODY_TOO_LARGE: response exceeded ${maxBytes} bytes`);
    }
  }
  if (response.body === null) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`PREFLIGHT_BODY_TOO_LARGE: response exceeded ${maxBytes} bytes`);
    }
    return new TextDecoder().decode(buf);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`PREFLIGHT_BODY_TOO_LARGE: response exceeded ${maxBytes} bytes`);
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

const isSecurityPolicyDenial = (code: string): boolean =>
  code === 'OUTBOUND_METADATA_HOST_DENIED' ||
  code === 'OUTBOUND_PRIVATE_HOST_DENIED' ||
  code === 'OUTBOUND_ADDRESS_DENIED' ||
  code === 'OUTBOUND_SCHEME_DENIED' ||
  code === 'OUTBOUND_HTTPS_REQUIRED' ||
  code === 'OUTBOUND_URL_CREDENTIAL_OR_FRAGMENT' ||
  code === 'OUTBOUND_DNS_REBINDING_DENIED';

/**
 * 零 LLM 定时任务前置条件守卫：
 * 1. 展开 URL `{{env:VAR}}` 并通过 `authorizeOutboundTarget` 强校验 SSRF（安全违规一律 fail-closed）；
 * 2. 在内存解析请求头 `{{vault:SECRET}}` 并向 `SecretScrubber` 注册脱敏；
 * 3. 发起禁用重定向、有界超时、256 KiB 响应体上限的 HTTP JSON 请求；
 * 4. 纯点路径匹配 `equals` / `in`；不满足返回 `skip (PREFLIGHT_CONDITION_UNMET)`，
 *    网络/HTTP/JSON 探针故障按 `onError`（默认 `'run'`）处置。
 */
export async function evaluateSchedulePreflight(
  input: EvaluateSchedulePreflightInput
): Promise<SchedulePreflightOutcome> {
  const { preflight } = input;
  const onError = preflight.onError ?? 'run';
  const scrubber = new SecretScrubber();
  const fetchImpl = input.fetchImpl ?? fetch;

  const handleProbeError = (cause: unknown): SchedulePreflightOutcome => {
    const raw = cause instanceof Error ? cause.message : String(cause);
    const code = raw.split(':')[0]!.trim();
    const safeDetail = scrubber.scrub(raw).slice(0, 512);
    if (isSecurityPolicyDenial(code)) {
      return { decision: 'fail', errorCode: 'PREFLIGHT_SSRF_DENIED', detail: safeDetail };
    }
    if (onError === 'skip') {
      return { decision: 'skip', errorCode: 'PREFLIGHT_PROBE_FAILED', detail: safeDetail };
    }
    if (onError === 'fail') {
      return { decision: 'fail', errorCode: 'PREFLIGHT_PROBE_FAILED', detail: safeDetail };
    }
    return {
      decision: 'run',
      matched: false,
      reason: `preflight probe error (onError=run): ${safeDetail}`,
    };
  };

  try {
    const resolvedUrl = expandEnvUrl(preflight.url, input.envVars);
    await authorizeOutboundTarget(resolvedUrl, input.outboundPolicy);
    const headers = await resolveHeaderTemplates(preflight.headers, input.resolveVaultSecret, scrubber);
    const timeoutMs = Math.min(Math.max(preflight.timeoutMs ?? 5_000, 1_000), 15_000);
    const method = preflight.method ?? 'GET';

    const response = await fetchImpl(resolvedUrl, {
      method,
      headers: { accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(`PREFLIGHT_REDIRECT_DENIED: upstream returned HTTP ${response.status}`);
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`PREFLIGHT_HTTP_ERROR: upstream returned HTTP ${response.status}`);
    }

    const bodyText = await readBoundedBody(response, PREFLIGHT_MAX_BODY_BYTES);
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new Error('PREFLIGHT_JSON_INVALID: upstream response is not valid JSON');
    }

    const { found, value } = extractJsonDotPath(parsed, preflight.jsonPath);
    const matched =
      found &&
      (preflight.equals !== undefined
        ? value === preflight.equals
        : preflight.in !== undefined && preflight.in.includes(value as string | number | boolean));

    if (matched) {
      return {
        decision: 'run',
        matched: true,
        actualValue: value,
        reason: scrubber.scrub(`preflight ${preflight.jsonPath}=${JSON.stringify(value)} matched`).slice(0, 512),
      };
    }

    const expectedLabel =
      preflight.equals !== undefined
        ? `equals ${JSON.stringify(preflight.equals)}`
        : `in ${JSON.stringify(preflight.in)}`;
    return {
      decision: 'skip',
      errorCode: 'PREFLIGHT_CONDITION_UNMET',
      actualValue: value,
      detail: scrubber
        .scrub(`preflight ${preflight.jsonPath}=${found ? JSON.stringify(value) : 'undefined'} did not match (${expectedLabel})`)
        .slice(0, 512),
    };
  } catch (cause) {
    return handleProbeError(cause);
  }
}
