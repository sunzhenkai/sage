import { ChevronDown } from 'lucide-react';
import { useState } from 'react';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Pill } from '@/components/ui/list';
import { Mono } from '@/components/ui/misc';
import { useT } from '@/lib/i18n';
import type { PreflightFormState } from '@/lib/manifest-inputs';
import type { ResolvedRuntimeEnvSnapshot } from '@/lib/types';

export function PreflightEditor({
  value,
  onChange,
  defaultExpanded = false,
}: {
  value: PreflightFormState;
  onChange: (next: PreflightFormState) => void;
  defaultExpanded?: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(defaultExpanded || value.enabled);

  const patch = (next: Partial<PreflightFormState>) => onChange({ ...value, ...next });

  return (
    <div className="rounded-lg border border-line p-3">
      <button
        type="button"
        className="flex w-full items-center justify-between text-xs font-medium text-ink"
        onClick={() => setExpanded((v) => !v)}
      >
        <span className="inline-flex items-center gap-2">
          <span>{t('schedules.form.preflightSection')}</span>
          {value.enabled ? <Pill color="var(--blue)">http-json</Pill> : null}
        </span>
        <ChevronDown className={`size-3.5 transition-transform ${expanded ? 'rotate-180' : ''}`} />
      </button>
      {expanded ? (
        <div className="mt-3 flex flex-col gap-3">
          <Switch
            checked={value.enabled}
            label={t('schedules.form.preflightEnable')}
            onChange={(enabled) => patch({ enabled })}
          />
          {value.enabled ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="sm:col-span-2">
                  <Field label={t('schedules.form.preflightUrl')}>
                    <Input
                      required
                      placeholder="{{env:MARKET_API_URL}}/api/market/global"
                      value={value.url}
                      onChange={(e) => patch({ url: e.target.value })}
                    />
                  </Field>
                </div>
                <Field label={t('schedules.form.preflightMethod')}>
                  <Select value={value.method} onChange={(e) => patch({ method: e.target.value as 'GET' | 'HEAD' })}>
                    <option value="GET">GET</option>
                    <option value="HEAD">HEAD</option>
                  </Select>
                </Field>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Field label={t('schedules.form.preflightJsonPath')}>
                  <Input
                    required
                    placeholder="markets[market=CN].day_type"
                    value={value.jsonPath}
                    onChange={(e) => patch({ jsonPath: e.target.value })}
                  />
                </Field>
                <Field label={t('schedules.form.preflightMatchMode')}>
                  <Select value={value.matchMode} onChange={(e) => patch({ matchMode: e.target.value as 'equals' | 'in' })}>
                    <option value="equals">equals</option>
                    <option value="in">in</option>
                  </Select>
                </Field>
                {value.matchMode === 'equals' ? (
                  <Field label={t('schedules.form.preflightEquals')}>
                    <Input
                      required
                      placeholder="trading"
                      value={value.equalsValue}
                      onChange={(e) => patch({ equalsValue: e.target.value })}
                    />
                  </Field>
                ) : (
                  <Field label={t('schedules.form.preflightIn')}>
                    <Input
                      required
                      placeholder="trading, half_day"
                      value={value.inValues}
                      onChange={(e) => patch({ inValues: e.target.value })}
                    />
                  </Field>
                )}
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={t('schedules.form.preflightTimeoutMs')}>
                  <Input
                    type="number"
                    min={500}
                    max={15000}
                    step={500}
                    value={value.timeoutMs}
                    onChange={(e) => patch({ timeoutMs: e.target.value })}
                  />
                </Field>
                <Field label={t('schedules.form.preflightOnError')}>
                  <Select value={value.onError} onChange={(e) => patch({ onError: e.target.value as 'run' | 'skip' | 'fail' })}>
                    <option value="run">run (fail-open)</option>
                    <option value="skip">skip</option>
                    <option value="fail">fail</option>
                  </Select>
                </Field>
              </div>
              <Field label={t('schedules.form.preflightHeaders')}>
                <Textarea
                  rows={2}
                  className="font-mono text-xs"
                  placeholder="Authorization=Bearer {{vault:MARKET_API_KEY}}"
                  value={value.headersText}
                  onChange={(e) => patch({ headersText: e.target.value })}
                />
              </Field>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function RuntimeEnvSnapshotSummary({
  title,
  snapshot,
}: {
  title: string;
  snapshot: ResolvedRuntimeEnvSnapshot;
}) {
  const envKeys = Object.keys(snapshot.envVars);
  const items: Array<{ label: string; value: string }> = [
    {
      label: 'harness',
      value: snapshot.harness.acpAgentId
        ? `${snapshot.harness.kind} (${snapshot.harness.acpAgentId})`
        : snapshot.harness.kind,
    },
    ...(snapshot.profileId ? [{ label: 'profile', value: snapshot.profileId }] : []),
    ...(snapshot.provider.connectionId || snapshot.provider.modelId
      ? [{ label: 'model', value: [snapshot.provider.connectionId, snapshot.provider.modelId].filter(Boolean).join(' / ') }]
      : []),
    ...(snapshot.skillSlugs.length > 0 ? [{ label: 'skills', value: snapshot.skillSlugs.join(', ') }] : []),
    ...(snapshot.mcpServerIds.length > 0 ? [{ label: 'mcp', value: snapshot.mcpServerIds.join(', ') }] : []),
    ...(snapshot.vaultSecretNames.length > 0 ? [{ label: 'vault', value: snapshot.vaultSecretNames.join(', ') }] : []),
    ...(snapshot.capabilities.length > 0 ? [{ label: 'capabilities', value: `${snapshot.capabilities.length}` }] : []),
    ...(envKeys.length > 0 ? [{ label: 'env', value: envKeys.join(', ') }] : []),
    ...(snapshot.executionPolicy.permissionMode ? [{ label: 'permission', value: snapshot.executionPolicy.permissionMode }] : []),
    ...(snapshot.executionPolicy.maxTurns ? [{ label: 'maxTurns', value: String(snapshot.executionPolicy.maxTurns) }] : []),
    ...(snapshot.executionPolicy.maxTokens ? [{ label: 'maxTokens', value: String(snapshot.executionPolicy.maxTokens) }] : []),
  ];

  return (
    <div className="rounded-lg border border-line p-3">
      <div className="mb-2 text-xs font-medium text-ink">{title}</div>
      <div className="flex flex-wrap gap-1.5">
        {items.map((item) => (
          <Pill key={item.label}>
            <span className="text-faint">{item.label}:</span> <Mono className="text-[11px]">{item.value}</Mono>
          </Pill>
        ))}
      </div>
    </div>
  );
}
