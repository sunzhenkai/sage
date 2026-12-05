import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { PageHeader } from '@/components/layout/app-shell';
import { PageContent, PageDescription, SettingsGroup, SettingsRow } from '@/components/layout/page';
import { Button } from '@/components/ui/button';
import { Input, Textarea } from '@/components/ui/input';
import { Pill } from '@/components/ui/list';
import { Mono } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { errorDisplay } from '@/lib/error-message';
import { useT } from '@/lib/i18n';
import type { NetProbeRule, SshTarget } from '@/lib/types';

export function RuntimeCapabilitiesPage() {
  const t = useT();
  const qc = useQueryClient();

  const rulesQuery = useQuery({ queryKey: ['net-probe-rules'], queryFn: api.capabilities.listNetProbeRules });
  const sshQuery = useQuery({ queryKey: ['ssh-targets'], queryFn: api.capabilities.listSshTargets });

  const [ruleForm, setRuleForm] = useState({ id: '', pattern: '', ports: '443', description: '' });
  const [ruleError, setRuleError] = useState<string | null>(null);
  const saveRule = useMutation({
    mutationFn: () => {
      const ports = ruleForm.ports
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65_535);
      return api.capabilities.upsertNetProbeRule(ruleForm.id.trim(), {
        pattern: ruleForm.pattern.trim(),
        ports: ports.length > 0 ? ports : [443],
        enabled: true,
        ...(ruleForm.description.trim() ? { description: ruleForm.description.trim() } : {}),
      });
    },
    onSuccess: async () => {
      setRuleError(null);
      setRuleForm({ id: '', pattern: '', ports: '443', description: '' });
      await qc.invalidateQueries({ queryKey: ['net-probe-rules'] });
    },
    onError: (err) => setRuleError(errorDisplay(err).text),
  });

  const toggleRule = useMutation({
    mutationFn: (r: NetProbeRule) =>
      api.capabilities.upsertNetProbeRule(r.id, {
        pattern: r.pattern,
        ports: r.ports,
        enabled: !r.enabled,
        ...(r.description ? { description: r.description } : {}),
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['net-probe-rules'] }),
  });

  const removeRule = useMutation({
    mutationFn: (id: string) => api.capabilities.deleteNetProbeRule(id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['net-probe-rules'] }),
  });

  const [sshForm, setSshForm] = useState({
    alias: '',
    host: '',
    port: '22',
    username: '',
    knownHostEntry: '',
    privateKey: '',
    customChecks: '',
  });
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
        ...(customChecks ? { customChecks } : {}),
      });
    },
    onSuccess: async () => {
      setSshError(null);
      setSshForm({ alias: '', host: '', port: '22', username: '', knownHostEntry: '', privateKey: '', customChecks: '' });
      await qc.invalidateQueries({ queryKey: ['ssh-targets'] });
    },
    onError: (err) => setSshError(errorDisplay(err).text),
  });

  const toggleSsh = useMutation({
    mutationFn: (target: SshTarget) =>
      api.capabilities.upsertSshTarget(target.alias, {
        host: target.host,
        port: target.port,
        username: target.username,
        enabled: !target.enabled,
      }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ssh-targets'] }),
  });

  const removeSsh = useMutation({
    mutationFn: (alias: string) => api.capabilities.deleteSshTarget(alias),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['ssh-targets'] }),
  });

  const rules = rulesQuery.data?.items ?? [];
  const targets = sshQuery.data?.items ?? [];

  return (
    <>
      <PageHeader title={t('capabilitiesPage.title')} />
      <PageContent width="narrow">
        <PageDescription title={t('capabilitiesPage.title')} description={t('capabilitiesPage.subtitle')} />

        <SettingsGroup title={t('capabilitiesPage.webToolsTitle')} description={t('capabilitiesPage.webToolsDescription')}>
          <SettingsRow label={t('capabilitiesPage.webToolsRef')} description={t('capabilitiesPage.webToolsVaultHint')}>
            <div className="flex items-center gap-2">
              <Pill color="var(--accent)">web_search · web_fetch</Pill>
              <Mono>capability://web-tools/v1</Mono>
            </div>
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup title={t('settings.capabilities.netProbeCard')}>
          {rules.length === 0 ? (
            <SettingsRow label={t('settings.capabilities.netProbeEmpty')} />
          ) : (
            rules.map((r) => (
              <SettingsRow
                key={r.id}
                label={`${r.id} · ${r.pattern}`}
                description={`${r.ports.join(', ')}${r.description ? ` — ${r.description}` : ''}`}
              >
                <div className="flex items-center gap-2">
                  <Switch checked={r.enabled} label={r.id} onChange={() => toggleRule.mutate(r)} />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title={t('settings.capabilities.remove')}
                    onClick={() => removeRule.mutate(r.id)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </SettingsRow>
            ))
          )}
          <div className="space-y-2 border-t border-line p-3">
            <div className="text-[12.5px] font-medium text-fg">{t('settings.capabilities.addOrUpdateRule')}</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Input
                placeholder={t('settings.capabilities.ruleIdPlaceholder')}
                value={ruleForm.id}
                onChange={(e) => setRuleForm((s) => ({ ...s, id: e.target.value }))}
              />
              <Input
                placeholder={t('settings.capabilities.rulePatternPlaceholder')}
                value={ruleForm.pattern}
                onChange={(e) => setRuleForm((s) => ({ ...s, pattern: e.target.value }))}
              />
              <Input
                placeholder={t('settings.capabilities.rulePortsPlaceholder')}
                value={ruleForm.ports}
                onChange={(e) => setRuleForm((s) => ({ ...s, ports: e.target.value }))}
              />
              <Input
                placeholder={t('settings.capabilities.ruleDescriptionPlaceholder')}
                value={ruleForm.description}
                onChange={(e) => setRuleForm((s) => ({ ...s, description: e.target.value }))}
              />
            </div>
            <div className="flex items-center gap-3">
              <Button
                size="sm"
                variant="secondary"
                disabled={saveRule.isPending || !ruleForm.id.trim() || !ruleForm.pattern.trim()}
                onClick={() => saveRule.mutate()}
              >
                {t('settings.capabilities.addOrUpdateRule')}
              </Button>
              {ruleError ? <span className="text-[12px] text-red">{ruleError}</span> : null}
            </div>
          </div>
        </SettingsGroup>

        <SettingsGroup title={t('settings.capabilities.sshCard')}>
          {targets.length === 0 ? (
            <SettingsRow label={t('settings.capabilities.sshEmpty')} />
          ) : (
            targets.map((target) => (
              <SettingsRow
                key={target.alias}
                label={`${target.alias} · ${target.username}@${target.host}:${target.port}`}
                description={`${target.credentialPresent ? t('settings.capabilities.credentialSealed') : t('settings.capabilities.credentialMissing')}${target.customCheckNames.length > 0 ? ` · ${target.customCheckNames.join(', ')}` : ''}`}
              >
                <div className="flex items-center gap-2">
                  <Switch checked={target.enabled} label={target.alias} onChange={() => toggleSsh.mutate(target)} />
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title={t('settings.capabilities.remove')}
                    onClick={() => removeSsh.mutate(target.alias)}
                  >
                    <Trash2 />
                  </Button>
                </div>
              </SettingsRow>
            ))
          )}
          <div className="space-y-2 border-t border-line p-3">
            <div className="text-[12.5px] font-medium text-fg">{t('settings.capabilities.addOrUpdateTarget')}</div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <Input
                placeholder={t('settings.capabilities.sshAliasPlaceholder')}
                value={sshForm.alias}
                onChange={(e) => setSshForm((s) => ({ ...s, alias: e.target.value }))}
              />
              <Input
                placeholder={t('settings.capabilities.sshHostPlaceholder')}
                value={sshForm.host}
                onChange={(e) => setSshForm((s) => ({ ...s, host: e.target.value }))}
              />
              <Input
                placeholder={t('settings.capabilities.sshPortPlaceholder')}
                value={sshForm.port}
                onChange={(e) => setSshForm((s) => ({ ...s, port: e.target.value }))}
              />
              <Input
                placeholder={t('settings.capabilities.sshUsernamePlaceholder')}
                value={sshForm.username}
                onChange={(e) => setSshForm((s) => ({ ...s, username: e.target.value }))}
              />
            </div>
            <Input
              placeholder={t('settings.capabilities.sshKnownHostPlaceholder')}
              value={sshForm.knownHostEntry}
              onChange={(e) => setSshForm((s) => ({ ...s, knownHostEntry: e.target.value }))}
            />
            <Textarea
              className="font-mono text-[12px]"
              rows={3}
              placeholder={t('settings.capabilities.sshKeyPlaceholder')}
              value={sshForm.privateKey}
              onChange={(e) => setSshForm((s) => ({ ...s, privateKey: e.target.value }))}
            />
            <Textarea
              className="font-mono text-[12px]"
              rows={2}
              placeholder={t('settings.capabilities.sshCustomChecksPlaceholder')}
              value={sshForm.customChecks}
              onChange={(e) => setSshForm((s) => ({ ...s, customChecks: e.target.value }))}
            />
            <div className="flex items-center gap-3">
              <Button
                size="sm"
                variant="secondary"
                disabled={saveSsh.isPending || !sshForm.alias.trim() || !sshForm.host.trim() || !sshForm.username.trim()}
                onClick={() => saveSsh.mutate()}
              >
                {t('settings.capabilities.addOrUpdateTarget')}
              </Button>
              {sshError ? <span className="text-[12px] text-red">{sshError}</span> : null}
            </div>
          </div>
        </SettingsGroup>
      </PageContent>
    </>
  );
}
