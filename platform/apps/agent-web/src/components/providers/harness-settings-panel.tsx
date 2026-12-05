import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useMemo, useState } from 'react';
import { SettingsGroup, SettingsRow } from '@/components/layout/page';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input, Select, Textarea } from '@/components/ui/input';
import { Pill } from '@/components/ui/list';
import { ErrorState } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { connectionModelList } from '@/lib/connection-models';
import { defaultWebHarnixSettings, flushAndSwitchHarnessKind, type HarnessDraftPatch } from '@/lib/harness-settings';
import { useT } from '@/lib/i18n';
import type {
  AcpAgentEntry,
  AcpHarnessSettings,
  HarnixSettings,
  HarnessHealthCheckResult,
  HarnessKind,
  HarnessPermissionMode,
  NativeHarnessSettings,
  PiHarnessSettings,
  ProviderConnection,
  RedactedAcpAgentEntry,
} from '@/lib/types';

export function HarnessSettingsPanel({
  connections,
  harnixSettings,
  acpAgentsStatus,
}: {
  connections: readonly ProviderConnection[];
  harnixSettings?: HarnixSettings | undefined;
  acpAgentsStatus?: readonly RedactedAcpAgentEntry[] | undefined;
}) {
  const t = useT();
  const queryClient = useQueryClient();
  const baseSettings = useMemo(() => harnixSettings ?? defaultWebHarnixSettings(), [harnixSettings]);
  const [selectedKind, setSelectedKind] = useState<HarnessKind>(baseSettings.defaultKind);
  const [nativeDraft, setNativeDraft] = useState<NativeHarnessSettings>(baseSettings.native);
  const [piDraft, setPiDraft] = useState<PiHarnessSettings>(baseSettings.pi);
  const [acpDraft, setAcpDraft] = useState<AcpHarnessSettings>(baseSettings.acp);
  const [acpAgentsText, setAcpAgentsText] = useState<string>(() => JSON.stringify(baseSettings.acp.agents, null, 2));
  const [acpEditMode, setAcpEditMode] = useState<'structured' | 'json'>('structured');
  const [newAcpAgentId, setNewAcpAgentId] = useState('');
  const [acpJsonError, setAcpJsonError] = useState<string | undefined>();
  const [savedNotice, setSavedNotice] = useState(false);
  const [checkResult, setCheckResult] = useState<HarnessHealthCheckResult | undefined>();

  useEffect(() => {
    setSelectedKind(baseSettings.defaultKind);
    setNativeDraft(baseSettings.native);
    setPiDraft(baseSettings.pi);
    setAcpDraft(baseSettings.acp);
    setAcpAgentsText(JSON.stringify(baseSettings.acp.agents, null, 2));
  }, [baseSettings]);

  const descriptorsQuery = useQuery({
    queryKey: ['providers', 'harness', 'descriptors'],
    queryFn: api.providers.harnessDescriptors,
    retry: false,
  });

  const saveMutation = useMutation({
    mutationFn: (next: HarnixSettings) => api.providers.updateHarnixSettings({ harnixSettings: next }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['providers'] });
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 1800);
    },
  });

  const checkMutation = useMutation({
    mutationFn: (payload: {
      kind: HarnessKind;
      harnixSettings: HarnixSettings;
      providerConnectionId?: string;
      modelId?: string;
      acpAgentId?: string;
    }) => api.providers.checkHarness(payload),
    onSuccess: (res) => setCheckResult(res),
  });

  const updateAcpAgents = (nextAgents: Record<string, AcpAgentEntry>) => {
    setAcpDraft({ ...acpDraft, agents: nextAgents });
    setAcpAgentsText(JSON.stringify(nextAgents, null, 2));
    setAcpJsonError(undefined);
  };

  const buildCurrentAcpDraft = (): AcpHarnessSettings | undefined => {
    if (acpEditMode === 'structured') {
      setAcpJsonError(undefined);
      return acpDraft;
    }
    try {
      const parsed = JSON.parse(acpAgentsText) as Record<string, AcpAgentEntry>;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setAcpJsonError('ACP agents must be a JSON object');
        return undefined;
      }
      setAcpJsonError(undefined);
      return { ...acpDraft, agents: parsed };
    } catch (err) {
      setAcpJsonError(err instanceof Error ? err.message : 'Invalid JSON');
      return undefined;
    }
  };

  const currentPatch = (): HarnessDraftPatch | undefined => {
    if (selectedKind === 'native') return { kind: 'native', draft: nativeDraft };
    if (selectedKind === 'pi') return { kind: 'pi', draft: piDraft };
    const nextAcp = buildCurrentAcpDraft();
    return nextAcp === undefined ? undefined : { kind: 'acp', draft: nextAcp };
  };

  const handleKindChange = (nextKind: HarnessKind) => {
    const patch = currentPatch();
    if (patch === undefined) return;
    const nextSettings = flushAndSwitchHarnessKind(baseSettings, patch, nextKind);
    setSelectedKind(nextKind);
    setCheckResult(undefined);
    saveMutation.mutate(nextSettings);
  };

  const handleSave = () => {
    const patch = currentPatch();
    if (patch === undefined) return;
    const nextSettings = flushAndSwitchHarnessKind(baseSettings, patch, selectedKind);
    saveMutation.mutate(nextSettings);
  };

  const handleCheck = () => {
    const patch = currentPatch();
    if (patch === undefined) return;
    const nextSettings = flushAndSwitchHarnessKind(baseSettings, patch, selectedKind);
    if (selectedKind === 'acp') {
      checkMutation.mutate({
        kind: 'acp',
        harnixSettings: nextSettings,
        ...(nextSettings.acp.defaultAgentId ? { acpAgentId: nextSettings.acp.defaultAgentId } : {}),
      });
      return;
    }
    const cfg = selectedKind === 'native' ? nextSettings.native : nextSettings.pi;
    checkMutation.mutate({
      kind: selectedKind,
      harnixSettings: nextSettings,
      ...(cfg.providerInstanceId ? { providerConnectionId: cfg.providerInstanceId } : {}),
      ...(cfg.model ? { modelId: cfg.model } : {}),
    });
  };

  const descriptor = descriptorsQuery.data?.descriptors.find((d) => d.id === selectedKind);
  const availableConnections = connections.filter((c) => c.enabled && c.credentialPresent);

  const renderProviderBinding = (
    kind: 'native' | 'pi',
    boundConnectionId: string | undefined,
    boundModel: string | undefined,
    onChange: (next: { providerInstanceId?: string; model?: string }) => void
  ) => {
    const boundConn = connections.find((c) => c.id === boundConnectionId);
    const missingBound = boundConnectionId !== undefined && boundConnectionId !== '' && (boundConn === undefined || !boundConn.enabled || !boundConn.credentialPresent);
    const modelOptions = boundConn ? connectionModelList(boundConn.modelId, boundConn.models) : [];
    return (
      <>
        <SettingsRow
          label={t('providers.harness.providerLabel')}
          description={missingBound ? t('providers.harness.missingProviderHint') : undefined}
        >
          <Select
            key={`${kind}-conn`}
            aria-label={t('providers.harness.providerLabel')}
            value={boundConnectionId ?? ''}
            onChange={(e) => {
              const nextId = e.target.value;
              const conn = connections.find((c) => c.id === nextId);
              onChange({
                ...(nextId ? { providerInstanceId: nextId } : {}),
                ...(conn?.modelId ? { model: conn.modelId } : {}),
              });
            }}
          >
            <option value="">{t('providers.runAgent.unset')}</option>
            {availableConnections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.adapterKind})
              </option>
            ))}
          </Select>
        </SettingsRow>
        <SettingsRow label={t('providers.harness.modelLabel')}>
          <Select
            key={`${kind}-model`}
            aria-label={t('providers.harness.modelLabel')}
            value={boundModel ?? ''}
            disabled={!boundConn}
            onChange={(e) =>
              onChange({
                ...(boundConnectionId ? { providerInstanceId: boundConnectionId } : {}),
                ...(e.target.value ? { model: e.target.value } : {}),
              })
            }
          >
            <option value="">{t('providers.runAgent.unset')}</option>
            {modelOptions.map((m) => (
              <option key={m} value={m}>
                {m}
              </option>
            ))}
          </Select>
        </SettingsRow>
      </>
    );
  };

  return (
    <SettingsGroup
      title={t('providers.harness.title')}
      description={descriptor?.summary ?? t('providers.harness.description')}
    >
      <SettingsRow label={t('providers.harness.kindLabel')}>
        <Select
          aria-label={t('providers.harness.kindLabel')}
          value={selectedKind}
          onChange={(e) => handleKindChange(e.target.value as HarnessKind)}
          disabled={saveMutation.isPending}
        >
          <option value="native">native</option>
          <option value="pi">pi</option>
          <option value="acp">acp</option>
        </Select>
      </SettingsRow>

      {selectedKind === 'native' ? (
        <div key="native">
          {renderProviderBinding('native', nativeDraft.providerInstanceId, nativeDraft.model, (patch) => {
            const next = { ...nativeDraft };
            if (patch.providerInstanceId !== undefined) next.providerInstanceId = patch.providerInstanceId;
            else delete next.providerInstanceId;
            if (patch.model !== undefined) next.model = patch.model;
            else delete next.model;
            setNativeDraft(next);
          })}
          <SettingsRow label={t('providers.harness.permissionLabel')}>
            <Select
              value={nativeDraft.permissionMode}
              onChange={(e) => setNativeDraft({ ...nativeDraft, permissionMode: e.target.value as HarnessPermissionMode })}
            >
              <option value="readonly">readonly</option>
              <option value="allow_all">allow_all</option>
              <option value="deny_all">deny_all</option>
            </Select>
          </SettingsRow>
          <SettingsRow label={t('providers.harness.maxTurnsLabel')}>
            <Input
              type="number"
              min={1}
              value={nativeDraft.maxTurns}
              onChange={(e) => setNativeDraft({ ...nativeDraft, maxTurns: Math.max(1, Number(e.target.value) || 1) })}
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.maxToolCallsLabel')}>
            <Input
              type="number"
              min={0}
              value={nativeDraft.maxToolCalls}
              onChange={(e) => setNativeDraft({ ...nativeDraft, maxToolCalls: Math.max(0, Number(e.target.value) || 0) })}
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.includeUsageLabel')}>
            <Switch
              checked={nativeDraft.includeUsage}
              label={t('providers.harness.includeUsageLabel')}
              onChange={(checked) => setNativeDraft({ ...nativeDraft, includeUsage: checked })}
            />
          </SettingsRow>
        </div>
      ) : null}

      {selectedKind === 'pi' ? (
        <div key="pi">
          {renderProviderBinding('pi', piDraft.providerInstanceId, piDraft.model, (patch) => {
            const next = { ...piDraft };
            if (patch.providerInstanceId !== undefined) next.providerInstanceId = patch.providerInstanceId;
            else delete next.providerInstanceId;
            if (patch.model !== undefined) next.model = patch.model;
            else delete next.model;
            setPiDraft(next);
          })}
          <SettingsRow label={t('providers.harness.permissionLabel')}>
            <Select
              value={piDraft.permissionMode}
              onChange={(e) => setPiDraft({ ...piDraft, permissionMode: e.target.value as HarnessPermissionMode })}
            >
              <option value="readonly">readonly</option>
              <option value="allow_all">allow_all</option>
              <option value="deny_all">deny_all</option>
            </Select>
          </SettingsRow>
          <SettingsRow label={t('providers.harness.reasoningLabel')}>
            <Switch
              checked={piDraft.reasoning}
              label={t('providers.harness.reasoningLabel')}
              onChange={(checked) => setPiDraft({ ...piDraft, reasoning: checked })}
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.contextWindowLabel')}>
            <Input
              type="number"
              min={1024}
              value={piDraft.contextWindow}
              onChange={(e) => setPiDraft({ ...piDraft, contextWindow: Math.max(1024, Number(e.target.value) || 128_000) })}
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.maxTokensLabel')}>
            <Input
              type="number"
              min={1}
              value={piDraft.maxTokens}
              onChange={(e) => setPiDraft({ ...piDraft, maxTokens: Math.max(1, Number(e.target.value) || 4096) })}
            />
          </SettingsRow>
        </div>
      ) : null}

      {selectedKind === 'acp' ? (
        <div key="acp">
          <SettingsRow label="ACP" description={t('providers.harness.acpHiddenModelHint')}>
            <Pill>external stdio</Pill>
          </SettingsRow>
          <SettingsRow label={t('providers.harness.acpDefaultAgentLabel')}>
            <Input
              value={acpDraft.defaultAgentId}
              onChange={(e) => setAcpDraft({ ...acpDraft, defaultAgentId: e.target.value })}
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.acpMaxConcurrentLabel')}>
            <Input
              type="number"
              min={1}
              value={acpDraft.maxConcurrentSessions}
              onChange={(e) => setAcpDraft({ ...acpDraft, maxConcurrentSessions: Math.max(1, Number(e.target.value) || 1) })}
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.acpReadonlyOnlyLabel')}>
            <Switch
              checked={acpDraft.defaults.readonlyOnly}
              label={t('providers.harness.acpReadonlyOnlyLabel')}
              onChange={(checked) =>
                setAcpDraft({ ...acpDraft, defaults: { ...acpDraft.defaults, readonlyOnly: checked } })
              }
            />
          </SettingsRow>
          <SettingsRow label={t('providers.harness.acpAgentsJsonLabel')}>
            <div className="space-y-2">
              <div className="flex gap-1.5">
                <Button
                  size="sm"
                  variant={acpEditMode === 'structured' ? 'secondary' : 'ghost'}
                  onClick={() => {
                    if (acpEditMode === 'json') {
                      const parsed = buildCurrentAcpDraft();
                      if (parsed) setAcpDraft(parsed);
                    }
                    setAcpEditMode('structured');
                  }}
                >
                  {t('providers.harness.acpStructured')}
                </Button>
                <Button
                  size="sm"
                  variant={acpEditMode === 'json' ? 'secondary' : 'ghost'}
                  onClick={() => {
                    setAcpAgentsText(JSON.stringify(acpDraft.agents, null, 2));
                    setAcpEditMode('json');
                  }}
                >
                  {t('providers.harness.acpJsonMode')}
                </Button>
              </div>
              {acpEditMode === 'json' ? (
                <Textarea
                  rows={6}
                  className="font-mono text-[12px]"
                  value={acpAgentsText}
                  onChange={(e) => setAcpAgentsText(e.target.value)}
                />
              ) : (
                <div className="space-y-2">
                  {Object.values(acpDraft.agents).map((agent) => (
                    <div key={agent.id} className="space-y-2 rounded-md border border-line p-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[12px] font-medium text-fg">{agent.id}</span>
                        <div className="flex items-center gap-2">
                          <Switch
                            checked={agent.enabled}
                            label={agent.id}
                            onChange={(checked) =>
                              updateAcpAgents({
                                ...acpDraft.agents,
                                [agent.id]: { ...agent, enabled: checked },
                              })
                            }
                          />
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              const next = { ...acpDraft.agents };
                              delete next[agent.id];
                              updateAcpAgents(next);
                            }}
                          >
                            {t('providers.harness.acpRemoveAgent')}
                          </Button>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                        <Input
                          placeholder={t('providers.harness.acpCommandPlaceholder')}
                          value={agent.command}
                          onChange={(e) =>
                            updateAcpAgents({
                              ...acpDraft.agents,
                              [agent.id]: { ...agent, command: e.target.value },
                            })
                          }
                        />
                        <Input
                          placeholder={t('providers.harness.acpArgsPlaceholder')}
                          value={agent.args.join(' ')}
                          onChange={(e) =>
                            updateAcpAgents({
                              ...acpDraft.agents,
                              [agent.id]: {
                                ...agent,
                                args: e.target.value.split(/\s+/).map((s) => s.trim()).filter(Boolean),
                              },
                            })
                          }
                        />
                        <Input
                          placeholder={t('providers.harness.acpEnvPlaceholder')}
                          value={agent.envPassthrough.join(', ')}
                          onChange={(e) =>
                            updateAcpAgents({
                              ...acpDraft.agents,
                              [agent.id]: {
                                ...agent,
                                envPassthrough: e.target.value.split(',').map((s) => s.trim()).filter(Boolean),
                              },
                            })
                          }
                        />
                      </div>
                    </div>
                  ))}
                  <div className="flex items-center gap-2">
                    <Input
                      placeholder={t('providers.harness.acpAgentIdPlaceholder')}
                      value={newAcpAgentId}
                      onChange={(e) => setNewAcpAgentId(e.target.value)}
                    />
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={!newAcpAgentId.trim() || Boolean(acpDraft.agents[newAcpAgentId.trim()])}
                      onClick={() => {
                        const id = newAcpAgentId.trim();
                        if (!id) return;
                        updateAcpAgents({
                          ...acpDraft.agents,
                          [id]: {
                            id,
                            name: id,
                            enabled: true,
                            command: id,
                            args: [],
                            envPassthrough: [],
                            cwdPolicy: 'workspace',
                            initTimeoutMs: 15_000,
                            promptTimeoutMs: 120_000,
                            idleTimeoutMs: 300_000,
                            permission: {
                              mode: 'auto',
                              allowRead: true,
                              allowSearch: true,
                              allowFetch: true,
                              allowWrite: false,
                              allowExecute: false,
                            },
                          },
                        });
                        setNewAcpAgentId('');
                      }}
                    >
                      {t('providers.harness.acpAddAgent')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </SettingsRow>
          {acpAgentsStatus && acpAgentsStatus.length > 0 ? (
            <SettingsRow label={t('providers.harness.acpEnvStatusLabel')}>
              <div className="flex flex-wrap gap-1.5">
                {acpAgentsStatus.map((agent) =>
                  agent.envPassthrough.map((envVar) => (
                    <Pill key={`${agent.id}:${envVar.name}`} {...(envVar.present ? { color: 'var(--accent)' } : {})}>
                      {agent.id}:{envVar.name} ({envVar.present ? 'set' : 'missing'})
                    </Pill>
                  ))
                )}
              </div>
            </SettingsRow>
          ) : null}
        </div>
      ) : null}

      {acpJsonError ? <ErrorState error={new Error(acpJsonError)} /> : null}
      {saveMutation.error ? <ErrorState error={saveMutation.error} /> : null}
      {checkMutation.error ? <ErrorState error={checkMutation.error} /> : null}

      <SettingsRow
        label={checkResult ? checkResult.message : ''}
        description={savedNotice ? t('providers.harness.saved') : undefined}
      >
        <div className="flex items-center gap-2">
          {checkResult ? <StatusBadge status={checkResult.ok ? 'succeeded' : 'failed'} /> : null}
          <Button size="sm" variant="secondary" disabled={checkMutation.isPending} onClick={handleCheck}>
            {checkMutation.isPending ? t('providers.harness.checking') : t('providers.harness.check')}
          </Button>
          <Button size="sm" disabled={saveMutation.isPending} onClick={handleSave}>
            {t('providers.harness.save')}
          </Button>
        </div>
      </SettingsRow>
    </SettingsGroup>
  );
}
