import type { AppManifestInput, SchedulePreflightCondition } from './types';

/** Merge top-level manifest inputs with task-specific inputs (task overrides same-named top-level input). */
export function mergeEffectiveManifestInputs(
  topInputs?: readonly AppManifestInput[],
  taskInputs?: readonly AppManifestInput[]
): AppManifestInput[] {
  const byName = new Map<string, AppManifestInput>();
  for (const input of topInputs ?? []) byName.set(input.name, input);
  for (const input of taskInputs ?? []) byName.set(input.name, input);
  return [...byName.values()];
}

export function formatHeaderLines(headers?: Readonly<Record<string, string>>): string {
  if (!headers) return '';
  return Object.entries(headers)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

export function parseHeaderLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) {
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key) out[key] = val;
    }
  }
  return out;
}

export function parsePreflightScalar(raw: string): string | number | boolean {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    if (Number.isFinite(n)) return n;
  }
  return trimmed;
}

export interface PreflightFormState {
  enabled: boolean;
  url: string;
  method: 'GET' | 'HEAD';
  jsonPath: string;
  matchMode: 'equals' | 'in';
  equalsValue: string;
  inValues: string;
  headersText: string;
  timeoutMs: string;
  onError: 'run' | 'skip' | 'fail';
}

export function preflightToFormState(preflight?: SchedulePreflightCondition): PreflightFormState {
  if (!preflight) {
    return {
      enabled: false,
      url: '',
      method: 'GET',
      jsonPath: '',
      matchMode: 'equals',
      equalsValue: '',
      inValues: '',
      headersText: '',
      timeoutMs: '5000',
      onError: 'run',
    };
  }
  const isIn = preflight.in !== undefined && preflight.in.length > 0 && preflight.equals === undefined;
  return {
    enabled: true,
    url: preflight.url,
    method: preflight.method ?? 'GET',
    jsonPath: preflight.jsonPath,
    matchMode: isIn ? 'in' : 'equals',
    equalsValue: preflight.equals === undefined ? '' : String(preflight.equals),
    inValues: (preflight.in ?? []).map((v) => String(v)).join(', '),
    headersText: formatHeaderLines(preflight.headers),
    timeoutMs: String(preflight.timeoutMs ?? 5000),
    onError: preflight.onError ?? 'run',
  };
}

export function formStateToPreflight(
  state: PreflightFormState
): { readonly ok: true; readonly value?: SchedulePreflightCondition } | { readonly ok: false } {
  if (!state.enabled) return { ok: true };
  const url = state.url.trim();
  const jsonPath = state.jsonPath.trim();
  if (!url || !jsonPath) return { ok: false };
  const headers = parseHeaderLines(state.headersText);
  const timeoutMs = Number(state.timeoutMs);
  const base: Omit<SchedulePreflightCondition, 'equals' | 'in'> = {
    kind: 'http-json',
    url,
    method: state.method,
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    ...(Number.isInteger(timeoutMs) && timeoutMs >= 500 && timeoutMs <= 15_000 ? { timeoutMs } : { timeoutMs: 5000 }),
    jsonPath,
    onError: state.onError,
  };
  if (state.matchMode === 'equals') {
    if (!state.equalsValue.trim()) return { ok: false };
    return { ok: true, value: { ...base, equals: parsePreflightScalar(state.equalsValue) } };
  }
  const items = state.inValues
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parsePreflightScalar);
  if (items.length === 0) return { ok: false };
  return { ok: true, value: { ...base, in: items } };
}
