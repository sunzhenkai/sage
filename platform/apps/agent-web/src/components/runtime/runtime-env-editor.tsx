import { useQuery } from '@tanstack/react-query';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { RuntimeHarnessKind, RuntimeNotifyLifecycleEvent, RuntimePermissionMode, TaskRuntimeEnvInput } from '@/lib/types';

const BUILTIN_CAPABILITIES = [
  'capability://net-probe-readonly/v1',
  'capability://ssh-readonly-inspect/v1',
  'capability://web-tools/v1',
] as const;

const splitCsv = (raw: string): string[] =>
  raw.split(',').map((s) => s.trim()).filter(Boolean);

const formatEnvLines = (env?: Record<string, string>): string =>
  env ? Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n') : '';

const parseEnvLines = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
};

export function RuntimeEnvEditor({
  value,
  onChange,
  showProfileSelect = true,
}: {
  value: TaskRuntimeEnvInput;
  onChange: (next: TaskRuntimeEnvInput) => void;
  showProfileSelect?: boolean;
}) {
  const t = useT();
  const profilesQuery = useQuery({ queryKey: ['runtime-profiles'], queryFn: api.runtimeProfiles.list });
  const connectionsQuery = useQuery({ queryKey: ['providers', 'connections'], queryFn: api.providers.list });
  const skillsQuery = useQuery({ queryKey: ['runtime-skills'], queryFn: api.skills.list });
  const mcpQuery = useQuery({ queryKey: ['runtime-mcp-servers'], queryFn: api.mcpServers.list });
  const notifyQuery = useQuery({ queryKey: ['runtime-notify-channels'], queryFn: api.notify.listChannels });
  const vaultQuery = useQuery({ queryKey: ['vault', 'secrets'], queryFn: api.vault.list });
  const profiles = profilesQuery.data?.items ?? [];
  const connections = connectionsQuery.data?.connections ?? [];
  const availableSkills = (skillsQuery.data?.items ?? []).filter((s) => s.enabled);
  const availableMcpServers = (mcpQuery.data?.items ?? []).filter((m) => m.enabled);
  const availableNotifyChannels = (notifyQuery.data?.items ?? []).filter((c) => c.enabled);
  const availableVaultSecrets = vaultQuery.data?.items ?? [];

  const update = (patch: { [K in keyof TaskRuntimeEnvInput]?: TaskRuntimeEnvInput[K] | undefined }) => {
    const next: Record<string, unknown> = { ...value };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete next[k];
      else next[k] = v;
    }
    onChange(next as TaskRuntimeEnvInput);
  };

  return (
    <div className="flex flex-col gap-3">
      {showProfileSelect ? (
        <Field label={t('runtimeEnv.profileLabel')}>
          <Select
            value={value.profileId ?? ''}
            onChange={(e) => {
              const next = { ...value };
              if (e.target.value) next.profileId = e.target.value;
              else delete next.profileId;
              onChange(next);
            }}
          >
            <option value="">{t('runtimeEnv.inheritDefault')}</option>
            {profiles.map((p) => (
              <option key={p.id} value={p.id}>{p.name} ({p.id})</option>
            ))}
          </Select>
        </Field>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('runtimeProfiles.harnessLabel')}>
          <Select
            value={value.harness?.kind ?? ''}
            onChange={(e) => {
              const kind = e.target.value as '' | RuntimeHarnessKind;
              const nextHarness = {
                ...(value.harness ?? {}),
                ...(kind ? { kind } : {}),
              };
              if (!kind) delete nextHarness.kind;
              update({ harness: Object.keys(nextHarness).length ? nextHarness : undefined });
            }}
          >
            <option value="">{t('runtimeEnv.inheritDefault')}</option>
            <option value="native">native</option>
            <option value="pi">pi</option>
            <option value="acp">acp</option>
          </Select>
        </Field>
        <Field label={t('runtimeProfiles.acpAgentLabel')}>
          <Input
            value={value.harness?.acpAgentId ?? ''}
            placeholder="codex / claude-code"
            onChange={(e) => {
              const acpAgentId = e.target.value;
              const nextHarness = {
                ...(value.harness ?? {}),
                ...(acpAgentId ? { acpAgentId } : {}),
              };
              if (!acpAgentId) delete nextHarness.acpAgentId;
              update({ harness: Object.keys(nextHarness).length ? nextHarness : undefined });
            }}
          />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('runtimeProfiles.providerLabel')}>
          <Select
            value={value.provider?.connectionId ?? ''}
            onChange={(e) => {
              const connectionId = e.target.value;
              const nextProvider = {
                ...(value.provider ?? {}),
                ...(connectionId ? { connectionId } : {}),
              };
              if (!connectionId) delete nextProvider.connectionId;
              update({ provider: Object.keys(nextProvider).length ? nextProvider : undefined });
            }}
          >
            <option value="">{t('runtimeEnv.inheritDefault')}</option>
            {connections.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({c.id})</option>
            ))}
          </Select>
        </Field>
        <Field label={t('runtimeProfiles.modelLabel')}>
          <Input
            value={value.provider?.modelId ?? ''}
            onChange={(e) => {
              const modelId = e.target.value;
              const nextProvider = {
                ...(value.provider ?? {}),
                ...(modelId ? { modelId } : {}),
              };
              if (!modelId) delete nextProvider.modelId;
              update({ provider: Object.keys(nextProvider).length ? nextProvider : undefined });
            }}
          />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('runtimeProfiles.vaultLabel')}>
          <Input
            value={(value.vaultSecretNames ?? []).join(', ')}
            placeholder="secret_a, secret_b"
            onChange={(e) => {
              const list = splitCsv(e.target.value);
              update({ vaultSecretNames: list.length ? list : undefined });
            }}
          />
        </Field>
        <Field label={t('runtimeProfiles.capabilitiesLabel')}>
          <Input
            value={(value.capabilities ?? []).join(', ')}
            placeholder="capability://net-probe-readonly/v1"
            onChange={(e) => {
              const list = splitCsv(e.target.value);
              update({ capabilities: list.length ? list : undefined });
            }}
          />
        </Field>
      </div>

      {availableSkills.length > 0 ? (
        <Field label={t('skills.title')}>
          <div className="flex flex-wrap gap-1.5">
            {availableSkills.map((skill) => {
              const selected = (value.skillSlugs ?? []).includes(skill.slug);
              return (
                <button
                  key={skill.slug}
                  type="button"
                  onClick={() => {
                    const current = value.skillSlugs ?? [];
                    const next = selected ? current.filter((s) => s !== skill.slug) : [...current, skill.slug];
                    update({ skillSlugs: next.length ? next : undefined });
                  }}
                  className={`min-h-6 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    selected ? 'border-accent bg-accent-tint text-accent-ink' : 'border-line text-muted hover:text-ink'
                  }`}
                >
                  {skill.name} ({skill.slug})
                </button>
              );
            })}
          </div>
        </Field>
      ) : null}

      {availableMcpServers.length > 0 ? (
        <Field label={t('mcpServers.title')}>
          <div className="flex flex-wrap gap-1.5">
            {availableMcpServers.map((server) => {
              const selected = (value.mcpServerIds ?? []).includes(server.id);
              return (
                <button
                  key={server.id}
                  type="button"
                  onClick={() => {
                    const current = value.mcpServerIds ?? [];
                    const next = selected ? current.filter((s) => s !== server.id) : [...current, server.id];
                    update({ mcpServerIds: next.length ? next : undefined });
                  }}
                  className={`min-h-6 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    selected ? 'border-accent bg-accent-tint text-accent-ink' : 'border-line text-muted hover:text-ink'
                  }`}
                >
                  {server.name} ({server.id})
                </button>
              );
            })}
          </div>
        </Field>
      ) : null}

      <Field label={t('runtimeEnv.capabilitiesLabel')}>
        <div className="flex flex-wrap gap-1.5">
          {BUILTIN_CAPABILITIES.map((capRef) => {
            const selected = (value.capabilities ?? []).includes(capRef);
            return (
              <button
                key={capRef}
                type="button"
                onClick={() => {
                  const current = value.capabilities ?? [];
                  const next = selected ? current.filter((c) => c !== capRef) : [...current, capRef];
                  update({ capabilities: next.length ? next : undefined });
                }}
                className={`min-h-6 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                  selected ? 'border-accent bg-accent-tint text-accent-ink' : 'border-line text-muted hover:text-ink'
                }`}
              >
                {capRef.replace('capability://', '').replace('/v1', '')}
              </button>
            );
          })}
        </div>
      </Field>

      {availableVaultSecrets.length > 0 ? (
        <Field label={t('runtimeEnv.vaultSecretsLabel')}>
          <div className="flex flex-wrap gap-1.5">
            {availableVaultSecrets.map((secret) => {
              const selected = (value.vaultSecretNames ?? []).includes(secret.name);
              return (
                <button
                  key={secret.name}
                  type="button"
                  onClick={() => {
                    const current = value.vaultSecretNames ?? [];
                    const next = selected ? current.filter((n) => n !== secret.name) : [...current, secret.name];
                    update({ vaultSecretNames: next.length ? next : undefined });
                  }}
                  className={`min-h-6 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                    selected ? 'border-accent bg-accent-tint text-accent-ink' : 'border-line text-muted hover:text-ink'
                  }`}
                >
                  {secret.name}
                </button>
              );
            })}
          </div>
        </Field>
      ) : null}

      {availableNotifyChannels.length > 0 ? (
        <div className="space-y-2 rounded-md border border-line p-2.5">
          <Field label={t('notifications.title')}>
            <div className="flex flex-wrap gap-1.5">
              {availableNotifyChannels.map((ch) => {
                const currentIds = value.notify?.channelIds ?? [];
                const selected = currentIds.includes(ch.id);
                return (
                  <button
                    key={ch.id}
                    type="button"
                    onClick={() => {
                      const nextIds = selected ? currentIds.filter((x) => x !== ch.id) : [...currentIds, ch.id];
                      const nextNotify = { ...(value.notify ?? {}) };
                      if (nextIds.length) nextNotify.channelIds = nextIds;
                      else delete nextNotify.channelIds;
                      update({ notify: Object.keys(nextNotify).length ? nextNotify : undefined });
                    }}
                    className={`min-h-6 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                      selected ? 'border-accent bg-accent-tint text-accent-ink' : 'border-line text-muted hover:text-ink'
                    }`}
                  >
                    {ch.name} ({ch.id})
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label={t('notifications.eventsLabel')}>
            <div className="flex flex-wrap gap-1.5">
              {(['succeeded', 'failed', 'timeout', 'effect_unknown'] as const satisfies readonly RuntimeNotifyLifecycleEvent[]).map((ev) => {
                const currentEvs = value.notify?.onEvents ?? [];
                const selected = currentEvs.includes(ev);
                return (
                  <button
                    key={ev}
                    type="button"
                    onClick={() => {
                      const nextEvs = selected ? currentEvs.filter((x) => x !== ev) : [...currentEvs, ev];
                      const nextNotify = { ...(value.notify ?? {}) };
                      if (nextEvs.length) nextNotify.onEvents = nextEvs;
                      else delete nextNotify.onEvents;
                      update({ notify: Object.keys(nextNotify).length ? nextNotify : undefined });
                    }}
                    className={`min-h-6 rounded-full border px-2.5 py-1 text-xs transition-colors ${
                      selected ? 'border-accent bg-accent-tint text-accent-ink' : 'border-line text-muted hover:text-ink'
                    }`}
                  >
                    {ev}
                  </button>
                );
              })}
            </div>
          </Field>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Switch
              checked={value.notify?.enableAgentTool ?? false}
              label={t('notifications.enableAgentToolLabel')}
              onChange={(checked) => {
                const nextNotify = { ...(value.notify ?? {}) };
                if (checked) nextNotify.enableAgentTool = true;
                else delete nextNotify.enableAgentTool;
                update({ notify: Object.keys(nextNotify).length ? nextNotify : undefined });
              }}
            />
            <div className="w-36">
              <Field label={t('notifications.maxAgentAlertsLabel')}>
                <Input
                  type="number"
                  min={1}
                  max={50}
                  value={value.notify?.maxAgentAlerts ?? ''}
                  placeholder="5"
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    const nextNotify = { ...(value.notify ?? {}) };
                    if (e.target.value && Number.isInteger(n) && n >= 1) nextNotify.maxAgentAlerts = n;
                    else delete nextNotify.maxAgentAlerts;
                    update({ notify: Object.keys(nextNotify).length ? nextNotify : undefined });
                  }}
                />
              </Field>
            </div>
          </div>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <Field label={t('runtimeProfiles.permissionModeLabel')}>
          <Select
            value={value.executionPolicy?.permissionMode ?? ''}
            onChange={(e) => {
              const permissionMode = e.target.value as '' | RuntimePermissionMode;
              const nextPolicy = {
                ...(value.executionPolicy ?? {}),
                ...(permissionMode ? { permissionMode } : {}),
              };
              if (!permissionMode) delete nextPolicy.permissionMode;
              update({ executionPolicy: Object.keys(nextPolicy).length ? nextPolicy : undefined });
            }}
          >
            <option value="">{t('runtimeEnv.inheritDefault')}</option>
            <option value="readonly">readonly</option>
            <option value="allow_all">allow_all</option>
            <option value="deny_all">deny_all</option>
          </Select>
        </Field>
        <Field label={t('runtimeProfiles.maxTurnsLabel')}>
          <Input
            type="number"
            min={1}
            max={24}
            value={value.executionPolicy?.maxTurns ?? ''}
            onChange={(e) => {
              const n = Number(e.target.value);
              const nextPolicy = { ...(value.executionPolicy ?? {}) };
              if (e.target.value && Number.isInteger(n) && n >= 1) nextPolicy.maxTurns = n;
              else delete nextPolicy.maxTurns;
              update({ executionPolicy: Object.keys(nextPolicy).length ? nextPolicy : undefined });
            }}
          />
        </Field>
        <Field label={t('runtimeProfiles.maxToolCallsLabel')}>
          <Input
            type="number"
            min={0}
            max={64}
            value={value.executionPolicy?.maxToolCalls ?? ''}
            onChange={(e) => {
              const n = Number(e.target.value);
              const nextPolicy = { ...(value.executionPolicy ?? {}) };
              if (e.target.value !== '' && Number.isInteger(n) && n >= 0) nextPolicy.maxToolCalls = n;
              else delete nextPolicy.maxToolCalls;
              update({ executionPolicy: Object.keys(nextPolicy).length ? nextPolicy : undefined });
            }}
          />
        </Field>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label={t('runtimeProfiles.maxTokensLabel')}>
          <Input
            type="number"
            min={1}
            max={10_000_000}
            step={10000}
            placeholder="1000000"
            value={value.executionPolicy?.maxTokens ?? ''}
            onChange={(e) => {
              const n = Number(e.target.value);
              const nextPolicy = { ...(value.executionPolicy ?? {}) };
              if (e.target.value !== '' && Number.isInteger(n) && n >= 1) nextPolicy.maxTokens = Math.min(n, 10_000_000);
              else delete nextPolicy.maxTokens;
              update({ executionPolicy: Object.keys(nextPolicy).length ? nextPolicy : undefined });
            }}
          />
        </Field>
        <Field label={t('runtimeProfiles.timeoutMsLabel')}>
          <Input
            type="number"
            min={100}
            max={600_000}
            step={1000}
            placeholder="300000"
            value={value.executionPolicy?.timeoutMs ?? ''}
            onChange={(e) => {
              const n = Number(e.target.value);
              const nextPolicy = { ...(value.executionPolicy ?? {}) };
              if (e.target.value !== '' && Number.isInteger(n) && n >= 100) nextPolicy.timeoutMs = Math.min(n, 600_000);
              else delete nextPolicy.timeoutMs;
              update({ executionPolicy: Object.keys(nextPolicy).length ? nextPolicy : undefined });
            }}
          />
        </Field>
      </div>

      <Field label={t('runtimeProfiles.envVarsLabel')}>
        <Textarea
          rows={2}
          value={formatEnvLines(value.envVars)}
          placeholder="LOG_LEVEL=info"
          onChange={(e) => {
            const parsed = parseEnvLines(e.target.value);
            update({ envVars: Object.keys(parsed).length ? parsed : undefined });
          }}
        />
      </Field>
    </div>
  );
}
