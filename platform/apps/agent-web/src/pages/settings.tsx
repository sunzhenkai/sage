import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, BarChart3, Check, Code2, Copy, Eye, EyeOff, Keyboard, Monitor, Moon, Palette, Plug, RadioTower, RotateCcw, Server, ShieldCheck, Sun, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { Navigate, useParams } from 'react-router';
import { ApiStatsPanel } from '@/components/api-stats/api-stats-panel';
import { CodeBlock } from '@/components/bui/code-block';
import { ViewTab, ViewTabs } from '@/components/layout/app-shell';
import { SettingsCard, SettingsEmpty, SettingsFooter, SettingsItem, SettingsSearch, SettingsShell, SettingsTitle, type SettingsNavItem } from '@/components/layout/settings-shell';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { JsonView, Kbd, Spinner } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { errorDisplay } from '@/lib/error-message';
import { setLanguagePref, useT, type LanguagePref } from '@/lib/i18n';
import { exitMock, isMock } from '@/lib/mock';
import { copyText, mcpConnectCommand, mcpEndpoint, mcpProbe, type McpProbeResult } from '@/lib/mcp';
import { type Theme, updateSettings, useSettings } from '@/lib/settings';
import { defaultShortcuts, resetAllShortcuts, resetShortcut, setShortcut, shortcutKeys, useShortcutOverrides, type Shortcut } from '@/lib/shortcuts';

/** Static maps hold translation keys only; every label is resolved at render time so switching language applies immediately. */
const pages = {
  appearance: { title: 'settings.pages.appearance.title', description: 'settings.pages.appearance.description' },
  shortcuts: { title: 'settings.pages.shortcuts.title', description: 'settings.pages.shortcuts.description' },
  general: { title: 'settings.pages.general.title', description: 'settings.pages.general.description' },
  mcp: { title: 'settings.pages.mcp.title', description: 'settings.pages.mcp.description' },
  capabilities: { title: 'settings.pages.capabilities.title', description: 'settings.pages.capabilities.description' },
  status: { title: 'settings.pages.status.title', description: 'settings.pages.status.description' },
  'api-stats': { title: 'settings.pages.apiStats.title', description: 'settings.pages.apiStats.description' },
  developer: { title: 'settings.pages.developer.title', description: 'settings.pages.developer.description' }
} as const;
type PageId = keyof typeof pages;

const groups: { label: string; items: SettingsNavItem[] }[] = [
  { label: 'settings.groups.preferences', items: [{ to: '/settings/appearance', label: 'settings.nav.appearance', icon: Palette }, { to: '/settings/shortcuts', label: 'settings.nav.shortcuts', icon: Keyboard }] },
  { label: 'settings.groups.system', items: [{ to: '/settings/general', label: 'settings.nav.connection', icon: Server }, { to: '/settings/mcp', label: 'settings.nav.mcp', icon: RadioTower }, { to: '/runtime/capabilities', label: 'nav.runtimeCapabilities', icon: ShieldCheck, external: true }, { to: '/providers', label: 'nav.providers', icon: Plug, external: true }, { to: '/settings/status', label: 'settings.nav.status', icon: Activity }, { to: '/settings/api-stats', label: 'settings.nav.apiStats', icon: BarChart3 }, { to: '/settings/developer', label: 'settings.nav.developer', icon: Code2 }] }
];

/** `keywords` keeps the original English search terms; `texts` are the rendered (translated) labels. */
const match = (q: string, ...texts: string[]) => !q || texts.some((t) => t.toLowerCase().includes(q.toLowerCase()));

export function SettingsPage() {
  const { section = 'general' } = useParams();
  const [q, setQ] = useState('');
  const t = useT();
  if (!(section in pages)) return <Navigate to="/settings/general" replace />;
  const id = section as PageId;
  const page = pages[id];
  const title = t(page.title);
  const reset = id === 'appearance' ? () => { updateSettings({ theme: 'system' }); setLanguagePref('auto'); } : id === 'shortcuts' ? resetAllShortcuts : id === 'general' ? () => updateSettings({ apiBaseUrl: '', tenantId: 'tenant-local' }) : undefined;
  return (
    <SettingsShell groups={groups.map((g) => ({ label: t(g.label), items: g.items.map((i) => ({ ...i, label: t(i.label) })) }))} header={title}>
      <SettingsTitle title={title} description={t(page.description)}
        toolbar={<>
          <SettingsSearch value={q} onChange={setQ} placeholder={t('settings.searchPlaceholder', { title: title.toLowerCase() })} />
          <div className="flex-1" />
          {reset ? <Button size="sm" variant="secondary" onClick={reset}><RotateCcw />{t('settings.resetToDefaults')}</Button> : null}
        </>} />
      {id === 'appearance' ? <AppearanceSection q={q} /> : id === 'shortcuts' ? <ShortcutsSection q={q} /> : id === 'general' ? <ConnectionSection key={section} q={q} /> : id === 'mcp' ? <McpSection q={q} /> : id === 'capabilities' ? <CapabilitiesSection q={q} /> : id === 'status' ? <StatusSection q={q} /> : id === 'api-stats' ? <ApiStatsPanel /> : <DeveloperSection q={q} />}
    </SettingsShell>
  );
}


function AppearanceSection({ q }: { q: string }) {
  const t = useT();
  const settings = useSettings();
  const themes: [Theme, string, typeof Sun][] = [['light', t('settings.appearance.light'), Sun], ['dark', t('settings.appearance.dark'), Moon], ['system', t('settings.appearance.system'), Monitor]];
  const languages: [LanguagePref, string][] = [['auto', t('settings.appearance.languageAuto')], ['en', t('settings.appearance.languageEnglish')], ['zh-CN', t('settings.appearance.languageChinese')]];
  if (!match(q, t('settings.appearance.card'), t('settings.appearance.title'), t('settings.appearance.description'), t('settings.appearance.language'), t('settings.appearance.languageDescription'), ...themes.map(([, label]) => label), ...languages.map(([, label]) => label))) return <SettingsEmpty q={q} />;
  return (
    <SettingsCard title={t('settings.appearance.card')}>
      <SettingsItem title={t('settings.appearance.title')} description={t('settings.appearance.description')}>
        <ViewTabs>
          {themes.map(([value, label, Icon]) => (
            <ViewTab key={value} active={settings.theme === value} onClick={() => updateSettings({ theme: value })}><span className="flex items-center gap-1.5"><Icon className="size-3.5" strokeWidth={1.75} />{label}</span></ViewTab>
          ))}
        </ViewTabs>
      </SettingsItem>
      <SettingsItem title={t('settings.appearance.language')} description={t('settings.appearance.languageDescription')}>
        <ViewTabs>
          {languages.map(([value, label]) => (
            <ViewTab key={value} active={settings.language === value} onClick={() => setLanguagePref(value)}>{label}</ViewTab>
          ))}
        </ViewTabs>
      </SettingsItem>
    </SettingsCard>
  );
}

function ShortcutsSection({ q }: { q: string }) {
  const t = useT();
  const overrides = useShortcutOverrides();
  const label = (s: Shortcut) => t(s.labelKey);
  const description = (s: Shortcut) => t(s.descriptionKey);
  const rows = defaultShortcuts.filter((s) => match(q, label(s), description(s), s.keys));
  if (!rows.length) return <SettingsEmpty q={q} />;
  const groupsOf = [{ key: 'general', title: t('settings.shortcuts.general'), rows: rows.filter((s) => !s.to) }, { key: 'navigation', title: t('settings.shortcuts.navigation'), rows: rows.filter((s) => s.to) }].filter((g) => g.rows.length);
  return groupsOf.map((g) => (
    <SettingsCard key={g.key} title={g.title}>
      {g.rows.map((s) => {
        const keys = shortcutKeys(s, overrides);
        const changed = s.id in overrides;
        return (
          <SettingsItem key={s.id} title={label(s)} description={description(s)}>
            {keys ? <span className="flex gap-1">{keys.split(' ').map((k) => <Kbd key={k} className="h-[22px] min-w-[22px] text-[11.5px] text-ink">{k}</Kbd>)}</span> : <span className="t-meta">{t('settings.shortcuts.notSet')}</span>}
            <span className="ml-2 flex gap-0.5">
              <Button size="icon-sm" variant="ghost" title={t('settings.shortcuts.reset')} aria-label={t('settings.shortcuts.resetAria', { label: label(s) })} disabled={!changed} onClick={() => resetShortcut(s.id)}><RotateCcw /></Button>
              <Button size="icon-sm" variant="ghost" title={t('settings.shortcuts.clear')} aria-label={t('settings.shortcuts.clearAria', { label: label(s) })} disabled={s.fixed || !keys} onClick={() => setShortcut(s.id, '')}><X /></Button>
            </span>
          </SettingsItem>
        );
      })}
    </SettingsCard>
  ));
}

function ConnectionSection({ q }: { q: string }) {
  const t = useT();
  const settings = useSettings();
  const [draft, setDraft] = useState({ apiBaseUrl: settings.apiBaseUrl, tenantId: settings.tenantId });
  const [saved, setSaved] = useState(false);
  const dirty = draft.apiBaseUrl !== settings.apiBaseUrl || draft.tenantId !== settings.tenantId;
  const rows = [
    { key: 'u', keywords: 'api base url origin proxy', title: t('settings.general.apiBaseUrl.title'), description: t('settings.general.apiBaseUrl.description'), control: <Input className="w-[260px]" placeholder={t('settings.general.apiBaseUrl.placeholder')} value={draft.apiBaseUrl} onChange={(e) => setDraft({ ...draft, apiBaseUrl: e.target.value })} /> },
    { key: 'n', keywords: 'tenant id', title: t('settings.general.tenantId.title'), description: t('settings.general.tenantId.description'), control: <Input className="w-[260px]" value={draft.tenantId} onChange={(e) => setDraft({ ...draft, tenantId: e.target.value })} /> }
  ].filter((r) => match(q, r.title, r.description, r.keywords));
  if (!rows.length) return <SettingsEmpty q={q} />;
  return (
    <SettingsCard title="agent-api">
      {rows.map((r) => <SettingsItem key={r.key} title={r.title} description={r.description}>{r.control}</SettingsItem>)}
      <SettingsFooter>
        {saved ? <span className="t-meta">{t('settings.general.saved')}</span> : null}
        <Button size="sm" disabled={!dirty} onClick={() => { updateSettings(draft); setSaved(true); setTimeout(() => setSaved(false), 1500); }}>{t('settings.general.save')}</Button>
      </SettingsFooter>
    </SettingsCard>
  );
}

function StatusSection({ q }: { q: string }) {
  const t = useT();
  const settings = useSettings();
  const ready = useQuery({ queryKey: ['readyz', settings.apiBaseUrl], queryFn: api.ready, retry: false });
  const live = useQuery({ queryKey: ['livez', settings.apiBaseUrl], queryFn: api.health, retry: false });
  const showLive = match(q, t('settings.status.liveness'), 'liveness livez'); const showReady = match(q, t('settings.status.readiness'), 'readiness readyz');
  if (!showLive && !showReady) return <SettingsEmpty q={q} />;
  return (
    <SettingsCard title={t('settings.status.card')}>
      {showLive ? <SettingsItem title={t('settings.status.liveness')} description="GET /livez">{live.error ? <span className="text-[12.5px] text-red">{t('settings.status.unreachable')}</span> : <StatusBadge status={live.data?.status} />}</SettingsItem> : null}
      {showReady ? <SettingsItem title={t('settings.status.readiness')} description="GET /readyz" stacked>{ready.error ? <span className="text-[12.5px] text-red">{errorDisplay(ready.error).text}</span> : <JsonView value={ready.data ?? null} className="w-full" />}</SettingsItem> : null}
    </SettingsCard>
  );
}

function DeveloperSection({ q }: { q: string }) {
  const t = useT();
  if (!match(q, t('settings.developer.mockData'), t('settings.developer.mockDescription'), 'mock data demo')) return <SettingsEmpty q={q} />;
  return (
    <SettingsCard title={t('settings.developer.card')}>
      <SettingsItem title={t('settings.developer.mockData')} description={t('settings.developer.mockDescription')}>
        <Switch label={t('settings.developer.mockData')} checked={isMock()} onChange={(v) => { if (v) window.location.search = '?mock=1'; else exitMock(); }} />
      </SettingsItem>
    </SettingsCard>
  );
}

/** MCP access for external clients (Claude Code etc.): endpoint + API key + connect command + live probe. */
function McpSection({ q }: { q: string }) {
  const t = useT();
  const settings = useSettings();
  const endpoint = mcpEndpoint(settings.apiBaseUrl);
  const command = mcpConnectCommand(settings.apiBaseUrl, settings.mcpApiKey);
  const hasKey = settings.mcpApiKey.trim().length > 0;
  const [draftKey, setDraftKey] = useState(settings.mcpApiKey);
  const [reveal, setReveal] = useState(false);
  const [saved, setSaved] = useState(false);
  const [copied, setCopied] = useState<'endpoint' | 'key' | null>(null);
  const [probe, setProbe] = useState<{ state: 'idle' } | { state: 'running' } | { state: 'done'; result: McpProbeResult }>({ state: 'idle' });
  const copy = async (value: string, kind: 'endpoint' | 'key') => {
    if (await copyText(value)) {
      setCopied(kind);
      setTimeout(() => setCopied(null), 1500);
    }
  };
  const runProbe = async () => {
    setProbe({ state: 'running' });
    setProbe({ state: 'done', result: await mcpProbe({ baseUrl: settings.apiBaseUrl, token: settings.mcpApiKey }) });
  };
  const saveKey = () => {
    updateSettings({ mcpApiKey: draftKey.trim() });
    setSaved(true);
    setProbe({ state: 'idle' });
    setTimeout(() => setSaved(false), 1500);
  };
  if (!match(q, t('settings.mcp.card'), t('settings.mcp.endpoint.title'), t('settings.mcp.endpoint.description'), t('settings.mcp.apiKey.title'), t('settings.mcp.apiKey.description'), t('settings.mcp.command.title'), t('settings.mcp.command.description'), t('settings.mcp.test.title'), t('settings.mcp.test.description'), 'mcp endpoint api key claude tools/list initialize bearer')) return <SettingsEmpty q={q} />;
  const result = probe.state === 'done' ? probe.result : undefined;
  return (
    <SettingsCard title={t('settings.mcp.card')}>
      <SettingsItem title={t('settings.mcp.endpoint.title')} description={t('settings.mcp.endpoint.description')}>
        <span className="font-mono text-[12px] text-ink">{endpoint}</span>
        <Button size="sm" variant="secondary" onClick={() => void copy(endpoint, 'endpoint')}>{copied === 'endpoint' ? <Check /> : <Copy />}{copied === 'endpoint' ? t('common.copied') : t('common.copy')}</Button>
      </SettingsItem>
      <SettingsItem title={t('settings.mcp.apiKey.title')} description={t('settings.mcp.apiKey.description')}>
        <Input className="w-[260px]" type={reveal ? 'text' : 'password'} autoComplete="off" placeholder={t('settings.mcp.apiKey.placeholder')} value={draftKey} onChange={(e) => setDraftKey(e.target.value)} />
        <Button size="icon-sm" variant="ghost" title={reveal ? t('settings.mcp.apiKey.hide') : t('settings.mcp.apiKey.reveal')} aria-label={reveal ? t('settings.mcp.apiKey.hide') : t('settings.mcp.apiKey.reveal')} onClick={() => setReveal(!reveal)}>{reveal ? <EyeOff /> : <Eye />}</Button>
        <Button size="sm" variant="secondary" disabled={draftKey.trim() === settings.mcpApiKey} onClick={saveKey}>{t('settings.general.save')}</Button>
        {hasKey ? <Button size="sm" variant="secondary" onClick={() => void copy(settings.mcpApiKey, 'key')}>{copied === 'key' ? <Check /> : <Copy />}{copied === 'key' ? t('common.copied') : t('common.copy')}</Button> : null}
        {saved ? <span className="t-meta">{t('settings.general.saved')}</span> : null}
      </SettingsItem>
      <SettingsItem title={t('settings.mcp.command.title')} description={t('settings.mcp.command.description')} stacked>
        <CodeBlock code={command} filename="terminal" className="w-full" />
      </SettingsItem>
      <SettingsItem title={t('settings.mcp.test.title')} description={t('settings.mcp.test.description')} stacked>
        <div className="flex items-center gap-3">
          {isMock() ? <span className="t-meta">{t('settings.mcp.test.mock')}</span> : (
            <Button size="sm" variant="secondary" disabled={!hasKey || probe.state === 'running'} onClick={() => void runProbe()}>
              {probe.state === 'running' ? <Spinner /> : <RadioTower />}{probe.state === 'running' ? t('settings.mcp.test.running') : t('settings.mcp.test.button')}
            </Button>
          )}
          {result?.ok ? <span className="t-meta text-green">{t('settings.mcp.test.ok', { server: result.serverName, count: result.toolCount })}</span> : null}
          {result && !result.ok ? <span className="t-meta text-red">{result.status === undefined ? t('settings.mcp.test.unreachable', { url: endpoint }) : t('settings.mcp.test.failed', { status: result.status, code: result.code })}</span> : null}
        </div>
      </SettingsItem>
    </SettingsCard>
  );
}

function CapabilitiesSection({ q }: { q: string }) {
  const t = useT();
  const qc = useQueryClient();

  const rulesQuery = useQuery({ queryKey: ['net-probe-rules'], queryFn: () => api.capabilities.listNetProbeRules() });
  const sshQuery = useQuery({ queryKey: ['ssh-targets'], queryFn: () => api.capabilities.listSshTargets() });

  const [ruleForm, setRuleForm] = useState({ id: '', pattern: '', ports: '443', description: '' });
  const [ruleError, setRuleError] = useState<string | null>(null);
  const saveRule = useMutation({
    mutationFn: () => {
      const ports = ruleForm.ports
        .split(/[,\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65_535);
      return api.capabilities.upsertNetProbeRule(ruleForm.id.trim(), {
        pattern: ruleForm.pattern.trim(),
        ports: ports.length > 0 ? ports : [443],
        enabled: true,
        ...(ruleForm.description.trim() ? { description: ruleForm.description.trim() } : {})
      });
    },
    onSuccess: async () => {
      setRuleError(null);
      setRuleForm({ id: '', pattern: '', ports: '443', description: '' });
      await qc.invalidateQueries({ queryKey: ['net-probe-rules'] });
    },
    onError: (err) => setRuleError(errorDisplay(err).text)
  });

  const toggleRule = useMutation({
    mutationFn: (r: { id: string; pattern: string; ports: number[]; enabled: boolean; description?: string }) =>
      api.capabilities.upsertNetProbeRule(r.id, {
        pattern: r.pattern,
        ports: r.ports,
        enabled: !r.enabled,
        ...(r.description ? { description: r.description } : {})
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['net-probe-rules'] })
  });

  const removeRule = useMutation({
    mutationFn: (id: string) => api.capabilities.deleteNetProbeRule(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['net-probe-rules'] })
  });

  const [sshForm, setSshForm] = useState({ alias: '', host: '', port: '22', username: '', knownHostEntry: '', privateKey: '', customChecks: '' });
  const [sshError, setSshError] = useState<string | null>(null);
  const saveSsh = useMutation({
    mutationFn: () => {
      let customChecks: Record<string, string> | undefined;
      if (sshForm.customChecks.trim()) {
        const parsed = JSON.parse(sshForm.customChecks) as unknown;
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(t('settings.capabilities.invalidCustomChecks'));
        }
        customChecks = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v !== 'string') throw new Error(t('settings.capabilities.invalidCustomChecks'));
          customChecks[k] = v;
        }
      }
      const port = Number(sshForm.port.trim() || '22');
      return api.capabilities.upsertSshTarget(sshForm.alias.trim(), {
        host: sshForm.host.trim(),
        port: Number.isInteger(port) && port >= 1 && port <= 65_535 ? port : 22,
        username: sshForm.username.trim(),
        enabled: true,
        ...(sshForm.knownHostEntry.trim() ? { knownHostEntry: sshForm.knownHostEntry.trim() } : {}),
        ...(sshForm.privateKey.trim() ? { privateKey: sshForm.privateKey } : {}),
        ...(customChecks ? { customChecks } : {})
      });
    },
    onSuccess: async () => {
      setSshError(null);
      setSshForm({ alias: '', host: '', port: '22', username: '', knownHostEntry: '', privateKey: '', customChecks: '' });
      await qc.invalidateQueries({ queryKey: ['ssh-targets'] });
    },
    onError: (err) => setSshError(errorDisplay(err).text)
  });

  const toggleSsh = useMutation({
    mutationFn: (target: { alias: string; host: string; port: number; username: string; enabled: boolean }) =>
      api.capabilities.upsertSshTarget(target.alias, {
        host: target.host,
        port: target.port,
        username: target.username,
        enabled: !target.enabled
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ssh-targets'] })
  });

  const removeSsh = useMutation({
    mutationFn: (alias: string) => api.capabilities.deleteSshTarget(alias),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ssh-targets'] })
  });

  const showNet = match(q, t('settings.capabilities.netProbeCard'), 'net probe allowlist wildcard domain http tls tcp');
  const showSsh = match(q, t('settings.capabilities.sshCard'), 'ssh targets private key secret vault');
  if (!showNet && !showSsh) return <SettingsEmpty q={q} />;

  const rules = rulesQuery.data?.items ?? [];
  const targets = sshQuery.data?.items ?? [];

  return (
    <div className="space-y-4">
      {showNet ? (
        <SettingsCard title={t('settings.capabilities.netProbeCard')}>
          {rules.length === 0 ? (
            <SettingsItem title={t('settings.capabilities.netProbeEmpty')} />
          ) : rules.map((r) => (
            <SettingsItem key={r.id} title={`${r.id} · ${r.pattern}`} description={`${r.ports.join(', ')}${r.description ? ` — ${r.description}` : ''}`}>
              <Switch checked={r.enabled} label={r.id} onChange={() => toggleRule.mutate(r)} />
              <Button size="icon-sm" variant="ghost" title={t('settings.capabilities.remove')} onClick={() => removeRule.mutate(r.id)}><Trash2 /></Button>
            </SettingsItem>
          ))}
          <SettingsItem title={t('settings.capabilities.addOrUpdateRule')} stacked>
            <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
              <Input placeholder={t('settings.capabilities.ruleIdPlaceholder')} value={ruleForm.id} onChange={(e) => setRuleForm((s) => ({ ...s, id: e.target.value }))} />
              <Input placeholder={t('settings.capabilities.rulePatternPlaceholder')} value={ruleForm.pattern} onChange={(e) => setRuleForm((s) => ({ ...s, pattern: e.target.value }))} />
              <Input placeholder={t('settings.capabilities.rulePortsPlaceholder')} value={ruleForm.ports} onChange={(e) => setRuleForm((s) => ({ ...s, ports: e.target.value }))} />
              <Input placeholder={t('settings.capabilities.ruleDescriptionPlaceholder')} value={ruleForm.description} onChange={(e) => setRuleForm((s) => ({ ...s, description: e.target.value }))} />
            </div>
            <div className="mt-2 flex items-center gap-3">
              <Button size="sm" variant="secondary" disabled={saveRule.isPending || !ruleForm.id.trim() || !ruleForm.pattern.trim()} onClick={() => saveRule.mutate()}>
                {t('settings.capabilities.addOrUpdateRule')}
              </Button>
              {ruleError ? <span className="t-meta text-red">{ruleError}</span> : null}
            </div>
          </SettingsItem>
        </SettingsCard>
      ) : null}

      {showSsh ? (
        <SettingsCard title={t('settings.capabilities.sshCard')}>
          {targets.length === 0 ? (
            <SettingsItem title={t('settings.capabilities.sshEmpty')} />
          ) : targets.map((target) => (
            <SettingsItem
              key={target.alias}
              title={`${target.alias} · ${target.username}@${target.host}:${target.port}`}
              description={`${target.credentialPresent ? t('settings.capabilities.credentialSealed') : t('settings.capabilities.credentialMissing')}${target.customCheckNames.length > 0 ? ` · ${target.customCheckNames.join(', ')}` : ''}`}
            >
              <Switch checked={target.enabled} label={target.alias} onChange={() => toggleSsh.mutate(target)} />
              <Button size="icon-sm" variant="ghost" title={t('settings.capabilities.remove')} onClick={() => removeSsh.mutate(target.alias)}><Trash2 /></Button>
            </SettingsItem>
          ))}
          <SettingsItem title={t('settings.capabilities.addOrUpdateTarget')} stacked>
            <div className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
              <Input placeholder={t('settings.capabilities.sshAliasPlaceholder')} value={sshForm.alias} onChange={(e) => setSshForm((s) => ({ ...s, alias: e.target.value }))} />
              <Input placeholder={t('settings.capabilities.sshHostPlaceholder')} value={sshForm.host} onChange={(e) => setSshForm((s) => ({ ...s, host: e.target.value }))} />
              <Input placeholder={t('settings.capabilities.sshPortPlaceholder')} value={sshForm.port} onChange={(e) => setSshForm((s) => ({ ...s, port: e.target.value }))} />
              <Input placeholder={t('settings.capabilities.sshUsernamePlaceholder')} value={sshForm.username} onChange={(e) => setSshForm((s) => ({ ...s, username: e.target.value }))} />
            </div>
            <Input
              className="mt-2"
              placeholder={t('settings.capabilities.sshKnownHostPlaceholder')}
              value={sshForm.knownHostEntry}
              onChange={(e) => setSshForm((s) => ({ ...s, knownHostEntry: e.target.value }))}
            />
            <Textarea
              className="mt-2 font-mono text-[12px]"
              rows={3}
              placeholder={t('settings.capabilities.sshKeyPlaceholder')}
              value={sshForm.privateKey}
              onChange={(e) => setSshForm((s) => ({ ...s, privateKey: e.target.value }))}
            />
            <Textarea
              className="mt-2 font-mono text-[12px]"
              rows={2}
              placeholder={t('settings.capabilities.sshCustomChecksPlaceholder')}
              value={sshForm.customChecks}
              onChange={(e) => setSshForm((s) => ({ ...s, customChecks: e.target.value }))}
            />
            <div className="mt-2 flex items-center gap-3">
              <Button size="sm" variant="secondary" disabled={saveSsh.isPending || !sshForm.alias.trim() || !sshForm.host.trim() || !sshForm.username.trim()} onClick={() => saveSsh.mutate()}>
                {t('settings.capabilities.addOrUpdateTarget')}
              </Button>
              {sshError ? <span className="t-meta text-red">{sshError}</span> : null}
            </div>
          </SettingsItem>
        </SettingsCard>
      ) : null}
    </div>
  );
}
