import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Eye, Layers, Pencil, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { PageHeader } from '@/components/layout/app-shell';
import { PageContent, PageDescription, Section, SettingsGroup, SettingsRow } from '@/components/layout/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { Pill } from '@/components/ui/list';
import { Empty, ErrorState, JsonView, Loading, Mono } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { errorDisplay } from '@/lib/error-message';
import { useT } from '@/lib/i18n';
import type {
  RuntimeHarnessKind,
  RuntimePermissionMode,
  RuntimeProfile,
  RuntimeProfilePreviewResult,
  TaskRuntimeEnvInput,
} from '@/lib/types';
import { relativeTime } from '@/lib/utils';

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

export function RuntimeProfilesPage() {
  const t = useT();
  const qc = useQueryClient();
  const profilesQuery = useQuery({ queryKey: ['runtime-profiles'], queryFn: api.runtimeProfiles.list });
  const connectionsQuery = useQuery({ queryKey: ['providers', 'connections'], queryFn: api.providers.list });

  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<RuntimeProfile>();
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [isDefault, setIsDefault] = useState(false);
  const [harnessKind, setHarnessKind] = useState<'' | RuntimeHarnessKind>('');
  const [acpAgentId, setAcpAgentId] = useState('');
  const [connectionId, setConnectionId] = useState('');
  const [modelId, setModelId] = useState('');
  const [skillsCsv, setSkillsCsv] = useState('');
  const [mcpCsv, setMcpCsv] = useState('');
  const [vaultCsv, setVaultCsv] = useState('');
  const [capsCsv, setCapsCsv] = useState('');
  const [envText, setEnvText] = useState('');
  const [permissionMode, setPermissionMode] = useState<'' | RuntimePermissionMode>('');
  const [maxTurns, setMaxTurns] = useState('');
  const [maxToolCalls, setMaxToolCalls] = useState('');
  const [formError, setFormError] = useState<string | null>(null);

  const [previewData, setPreviewData] = useState<RuntimeProfilePreviewResult | null>(null);
  const [previewOpen, setPreviewOpen] = useState(false);

  const openCreate = () => {
    setEditing(undefined);
    setId('');
    setName('');
    setDescription('');
    setIsDefault(false);
    setHarnessKind('');
    setAcpAgentId('');
    setConnectionId('');
    setModelId('');
    setSkillsCsv('');
    setMcpCsv('');
    setVaultCsv('');
    setCapsCsv('');
    setEnvText('');
    setPermissionMode('');
    setMaxTurns('');
    setMaxToolCalls('');
    setFormError(null);
    setOpen(true);
  };

  const openEdit = (item: RuntimeProfile) => {
    setEditing(item);
    setId(item.id);
    setName(item.name);
    setDescription(item.description ?? '');
    setIsDefault(item.isDefault);
    setHarnessKind(item.config.harness?.kind ?? '');
    setAcpAgentId(item.config.harness?.acpAgentId ?? '');
    setConnectionId(item.config.provider?.connectionId ?? '');
    setModelId(item.config.provider?.modelId ?? '');
    setSkillsCsv((item.config.skillSlugs ?? []).join(', '));
    setMcpCsv((item.config.mcpServerIds ?? []).join(', '));
    setVaultCsv((item.config.vaultSecretNames ?? []).join(', '));
    setCapsCsv((item.config.capabilities ?? []).join(', '));
    setEnvText(formatEnvLines(item.config.envVars));
    setPermissionMode(item.config.executionPolicy?.permissionMode ?? '');
    setMaxTurns(item.config.executionPolicy?.maxTurns !== undefined ? String(item.config.executionPolicy.maxTurns) : '');
    setMaxToolCalls(item.config.executionPolicy?.maxToolCalls !== undefined ? String(item.config.executionPolicy.maxToolCalls) : '');
    setFormError(null);
    setOpen(true);
  };

  const buildConfig = (): TaskRuntimeEnvInput => {
    const skillSlugs = splitCsv(skillsCsv);
    const mcpServerIds = splitCsv(mcpCsv);
    const vaultSecretNames = splitCsv(vaultCsv);
    const capabilities = splitCsv(capsCsv);
    const envVars = parseEnvLines(envText);
    const turns = Number(maxTurns);
    const toolCalls = Number(maxToolCalls);
    return {
      ...(harnessKind || acpAgentId.trim()
        ? {
            harness: {
              ...(harnessKind ? { kind: harnessKind } : {}),
              ...(acpAgentId.trim() ? { acpAgentId: acpAgentId.trim() } : {}),
            },
          }
        : {}),
      ...(connectionId.trim() || modelId.trim()
        ? {
            provider: {
              ...(connectionId.trim() ? { connectionId: connectionId.trim() } : {}),
              ...(modelId.trim() ? { modelId: modelId.trim() } : {}),
            },
          }
        : {}),
      ...(skillSlugs.length > 0 ? { skillSlugs } : {}),
      ...(mcpServerIds.length > 0 ? { mcpServerIds } : {}),
      ...(vaultSecretNames.length > 0 ? { vaultSecretNames } : {}),
      ...(capabilities.length > 0 ? { capabilities } : {}),
      ...(Object.keys(envVars).length > 0 ? { envVars } : {}),
      ...(permissionMode || (Number.isInteger(turns) && turns > 0) || (Number.isInteger(toolCalls) && maxToolCalls.trim() !== '')
        ? {
            executionPolicy: {
              ...(permissionMode ? { permissionMode } : {}),
              ...(Number.isInteger(turns) && turns > 0 ? { maxTurns: turns } : {}),
              ...(Number.isInteger(toolCalls) && maxToolCalls.trim() !== '' ? { maxToolCalls: toolCalls } : {}),
            },
          }
        : {}),
    };
  };

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        name: name.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        isDefault,
        config: buildConfig(),
      };
      return editing
        ? api.runtimeProfiles.update(editing.id, payload)
        : api.runtimeProfiles.create({ id: id.trim(), ...payload });
    },
    onSuccess: async () => {
      setFormError(null);
      setOpen(false);
      await qc.invalidateQueries({ queryKey: ['runtime-profiles'] });
    },
    onError: (err) => setFormError(errorDisplay(err).text),
  });

  const remove = useMutation({
    mutationFn: (profileId: string) => api.runtimeProfiles.remove(profileId),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['runtime-profiles'] }),
  });

  const preview = useMutation({
    mutationFn: (profileId: string) => api.runtimeProfiles.preview(profileId),
    onSuccess: (res) => {
      setPreviewData(res);
      setPreviewOpen(true);
    },
  });

  const items = profilesQuery.data?.items ?? [];
  const connections = connectionsQuery.data?.connections ?? [];

  return (
    <>
      <PageHeader
        title={t('runtimeProfiles.title')}
        actions={
          <Button size="sm" onClick={openCreate}>
            <Plus />
            {t('runtimeProfiles.createButton')}
          </Button>
        }
      />
      <PageContent width="wide">
        <PageDescription title={t('runtimeProfiles.title')} description={t('runtimeProfiles.description')} />
        {profilesQuery.isLoading ? (
          <Loading />
        ) : profilesQuery.error ? (
          <ErrorState error={profilesQuery.error} />
        ) : items.length === 0 ? (
          <Empty icon={Layers} title={t('runtimeProfiles.emptyTitle')} hint={t('runtimeProfiles.emptyHint')} />
        ) : (
          <Section title={t('runtimeProfiles.title')} count={items.length}>
            <SettingsGroup>
              {items.map((item) => (
                <SettingsRow
                  key={item.id}
                  label={
                    <span className="flex items-center gap-2">
                      <span>{item.name}</span>
                      <Mono>{item.id}</Mono>
                      {item.isDefault ? <Badge tone="accent">{t('runtimeProfiles.defaultBadge')}</Badge> : null}
                      {item.config.harness?.kind ? <Pill>{item.config.harness.kind}</Pill> : null}
                    </span>
                  }
                  description={item.description ? `${item.description} · ${relativeTime(item.updatedAt)}` : relativeTime(item.updatedAt)}
                >
                  <Button size="sm" variant="secondary" onClick={() => preview.mutate(item.id)}>
                    <Eye />
                    {t('runtimeProfiles.previewButton')}
                  </Button>
                  <Button size="sm" variant="secondary" onClick={() => openEdit(item)}>
                    <Pencil />
                    {t('runtimeProfiles.editButton')}
                  </Button>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    title={t('common.delete')}
                    onClick={() => {
                      if (window.confirm(t('runtimeProfiles.deleteConfirm', { id: item.id }))) {
                        remove.mutate(item.id);
                      }
                    }}
                  >
                    <Trash2 />
                  </Button>
                </SettingsRow>
              ))}
            </SettingsGroup>
          </Section>
        )}
      </PageContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="w-[min(700px,94vw)]" title={editing ? t('runtimeProfiles.editTitle') : t('runtimeProfiles.createTitle')}>
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('runtimeProfiles.idLabel')}>
                <Input value={id} disabled={Boolean(editing)} placeholder={t('runtimeProfiles.idPlaceholder')} onChange={(e) => setId(e.target.value)} />
              </Field>
              <Field label={t('runtimeProfiles.nameLabel')}>
                <Input value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
            </div>
            <Field label={t('runtimeProfiles.descriptionLabel')}>
              <Input value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('runtimeProfiles.harnessLabel')}>
                <Select value={harnessKind} onChange={(e) => setHarnessKind(e.target.value as '' | RuntimeHarnessKind)}>
                  <option value="">—</option>
                  <option value="native">native</option>
                  <option value="pi">pi</option>
                  <option value="acp">acp</option>
                </Select>
              </Field>
              <Field label={t('runtimeProfiles.acpAgentLabel')}>
                <Input value={acpAgentId} placeholder="codex / claude-code" onChange={(e) => setAcpAgentId(e.target.value)} />
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('runtimeProfiles.providerLabel')}>
                <Select value={connectionId} onChange={(e) => setConnectionId(e.target.value)}>
                  <option value="">—</option>
                  {connections.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({c.id})</option>
                  ))}
                </Select>
              </Field>
              <Field label={t('runtimeProfiles.modelLabel')}>
                <Input value={modelId} onChange={(e) => setModelId(e.target.value)} />
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('runtimeProfiles.skillsLabel')}>
                <Input value={skillsCsv} onChange={(e) => setSkillsCsv(e.target.value)} />
              </Field>
              <Field label={t('runtimeProfiles.mcpLabel')}>
                <Input value={mcpCsv} onChange={(e) => setMcpCsv(e.target.value)} />
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('runtimeProfiles.vaultLabel')}>
                <Input value={vaultCsv} onChange={(e) => setVaultCsv(e.target.value)} />
              </Field>
              <Field label={t('runtimeProfiles.capabilitiesLabel')}>
                <Input value={capsCsv} placeholder="capability://net-probe-readonly/v1" onChange={(e) => setCapsCsv(e.target.value)} />
              </Field>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <Field label={t('runtimeProfiles.permissionModeLabel')}>
                <Select value={permissionMode} onChange={(e) => setPermissionMode(e.target.value as '' | RuntimePermissionMode)}>
                  <option value="">—</option>
                  <option value="readonly">readonly</option>
                  <option value="allow_all">allow_all</option>
                  <option value="deny_all">deny_all</option>
                </Select>
              </Field>
              <Field label={t('runtimeProfiles.maxTurnsLabel')}>
                <Input type="number" min={1} max={24} value={maxTurns} onChange={(e) => setMaxTurns(e.target.value)} />
              </Field>
              <Field label={t('runtimeProfiles.maxToolCallsLabel')}>
                <Input type="number" min={0} max={64} value={maxToolCalls} onChange={(e) => setMaxToolCalls(e.target.value)} />
              </Field>
            </div>
            <Field label={t('runtimeProfiles.envVarsLabel')}>
              <Textarea rows={3} value={envText} placeholder="LOG_LEVEL=info" onChange={(e) => setEnvText(e.target.value)} />
            </Field>
            <div className="flex items-center justify-between pt-1">
              <span className="text-xs font-medium text-fg-2">{t('runtimeProfiles.isDefaultLabel')}</span>
              <Switch checked={isDefault} onChange={setIsDefault} label={t('runtimeProfiles.isDefaultLabel')} />
            </div>
            {formError ? <p className="text-xs text-red">{formError}</p> : null}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setOpen(false)}>
                {t('common.cancel')}
              </Button>
              <Button disabled={save.isPending || (!editing && !id.trim()) || !name.trim()} onClick={() => save.mutate()}>
                {t('common.save')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={previewOpen} onOpenChange={setPreviewOpen}>
        <DialogContent className="w-[min(680px,94vw)]" title={t('runtimeProfiles.previewTitle')}>
          {previewData ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={previewData.availability.providerAvailable ? 'success' : 'warning'}>
                  {previewData.availability.providerAvailable ? t('runtimeProfiles.providerAvailable') : t('runtimeProfiles.providerUnavailable')}
                </Badge>
                {previewData.availability.missingVaultSecrets.length > 0 ? (
                  <Badge tone="danger">
                    {t('runtimeProfiles.missingVault', { names: previewData.availability.missingVaultSecrets.join(', ') })}
                  </Badge>
                ) : null}
              </div>
              <JsonView value={previewData.snapshot} />
            </div>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
