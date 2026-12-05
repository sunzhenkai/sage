import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Activity, Pencil, Plus, Server, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { PageHeader } from '@/components/layout/app-shell';
import { PageContent, Section } from '@/components/layout/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { ListRow, Pill, RowMeta, RowTitle } from '@/components/ui/list';
import { Empty, ErrorState, Loading, Mono } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { McpServerProbeResult, McpServerRecord, McpServerTransport } from '@/lib/types';

function formatKvLines(map?: Record<string, string>): string {
  return map ? Object.entries(map).map(([k, v]) => `${k}=${v}`).join('\n') : '';
}

function parseKvLines(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq > 0) out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function splitTokens(raw: string): string[] {
  return raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

function McpServerDialog({
  open,
  onOpenChange,
  initial,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  initial?: McpServerRecord;
}) {
  const t = useT();
  const qc = useQueryClient();
  const isEdit = Boolean(initial);
  const [id, setId] = useState(initial?.id ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [transport, setTransport] = useState<McpServerTransport>(initial?.transport ?? 'streamable-http');
  const [endpointUrl, setEndpointUrl] = useState(initial?.endpointUrl ?? '');
  const [command, setCommand] = useState(initial?.command ?? '');
  const [argsText, setArgsText] = useState((initial?.args ?? []).join(' '));
  const [headersText, setHeadersText] = useState(formatKvLines(initial?.headersTemplate));
  const [envText, setEnvText] = useState(formatKvLines(initial?.envTemplate));
  const [allowText, setAllowText] = useState((initial?.toolAllowlist ?? []).join(', '));
  const [denyText, setDenyText] = useState((initial?.toolDenylist ?? []).join(', '));
  const [timeoutMs, setTimeoutMs] = useState(String(initial?.timeoutMs ?? 15000));
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);

  const save = useMutation({
    mutationFn: () => {
      const payload = {
        name: name.trim(),
        transport,
        ...(transport === 'stdio' ? { command: command.trim(), args: splitTokens(argsText) } : { endpointUrl: endpointUrl.trim() }),
        headersTemplate: parseKvLines(headersText),
        envTemplate: parseKvLines(envText),
        toolAllowlist: splitTokens(allowText),
        toolDenylist: splitTokens(denyText),
        timeoutMs: Number(timeoutMs) || 15000,
        enabled,
      };
      if (isEdit && initial) return api.mcpServers.update(initial.id, payload);
      return api.mcpServers.create({ id: id.trim(), ...payload });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['runtime-mcp-servers'] });
      onOpenChange(false);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={isEdit ? t('mcpServers.editTitle') : t('mcpServers.createTitle')}>
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('mcpServers.idLabel')}>
              <Input value={id} disabled={isEdit} placeholder={t('mcpServers.idPlaceholder')} onChange={(e) => setId(e.target.value)} />
            </Field>
            <Field label={t('mcpServers.nameLabel')}>
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <Field label={t('mcpServers.transportLabel')}>
              <Select value={transport} onChange={(e) => setTransport(e.target.value as McpServerTransport)}>
                <option value="streamable-http">streamable-http</option>
                <option value="sse">sse</option>
                <option value="stdio">stdio</option>
              </Select>
            </Field>
            <Field label={t('mcpServers.timeoutMsLabel')}>
              <Input type="number" min={1000} max={120000} value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} />
            </Field>
            <div className="pt-5">
              <Switch checked={enabled} onChange={setEnabled} label={t('mcpServers.enabledLabel')} />
            </div>
          </div>
          {transport === 'stdio' ? (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label={t('mcpServers.commandLabel')}>
                <Input value={command} placeholder="npx" onChange={(e) => setCommand(e.target.value)} />
              </Field>
              <Field label={t('mcpServers.argsLabel')}>
                <Input value={argsText} placeholder="-y @modelcontextprotocol/server-filesystem /tmp" onChange={(e) => setArgsText(e.target.value)} />
              </Field>
            </div>
          ) : (
            <Field label={t('mcpServers.endpointUrlLabel')}>
              <Input value={endpointUrl} placeholder="https://mcp.example.invalid/mcp" onChange={(e) => setEndpointUrl(e.target.value)} />
            </Field>
          )}
          {transport !== 'stdio' ? (
            <Field label={t('mcpServers.headersLabel')}>
              <Textarea rows={2} className="font-mono text-xs" value={headersText} placeholder="Authorization=Bearer {{vault:mcp_token}}" onChange={(e) => setHeadersText(e.target.value)} />
            </Field>
          ) : (
            <Field label={t('mcpServers.envLabel')}>
              <Textarea rows={2} className="font-mono text-xs" value={envText} placeholder="API_TOKEN={{vault:mcp_token}}" onChange={(e) => setEnvText(e.target.value)} />
            </Field>
          )}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('mcpServers.allowlistLabel')}>
              <Input value={allowText} onChange={(e) => setAllowText(e.target.value)} />
            </Field>
            <Field label={t('mcpServers.denylistLabel')}>
              <Input value={denyText} onChange={(e) => setDenyText(e.target.value)} />
            </Field>
          </div>
          {save.error ? <ErrorState error={save.error} /> : null}
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>{t('common.cancel')}</Button>
            <Button disabled={save.isPending || (!isEdit && !id.trim()) || !name.trim()} onClick={() => save.mutate()}>
              {t('common.save')}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function RuntimeMcpPage() {
  const t = useT();
  const qc = useQueryClient();
  const serversQuery = useQuery({ queryKey: ['runtime-mcp-servers'], queryFn: api.mcpServers.list });
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<McpServerRecord | undefined>();
  const [probingId, setProbingId] = useState<string | undefined>();
  const [probeResult, setProbeResult] = useState<{ id: string; data: McpServerProbeResult } | undefined>();

  const remove = useMutation({
    mutationFn: (id: string) => api.mcpServers.remove(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['runtime-mcp-servers'] }),
  });

  const probe = useMutation({
    mutationFn: (id: string) => {
      setProbingId(id);
      return api.mcpServers.probe(id);
    },
    onSuccess: (data, id) => {
      setProbeResult({ id, data });
      void qc.invalidateQueries({ queryKey: ['runtime-mcp-servers'] });
    },
    onSettled: () => setProbingId(undefined),
  });

  const items = serversQuery.data?.items ?? [];

  return (
    <>
      <PageHeader
        title={t('mcpServers.title')}
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus />{t('mcpServers.createButton')}
          </Button>
        }
      />
      <PageContent>
        <p className="text-[13px] text-muted">{t('mcpServers.subtitle')}</p>
        {probe.error ? <ErrorState error={probe.error} /> : null}
        {probeResult ? (
          <div className="rounded-md border border-line px-3 py-2 text-xs text-ink">
            <span className="font-medium">{probeResult.id}: </span>
            <span>{t('mcpServers.probeResult', { count: probeResult.data.tools.length, ms: probeResult.data.latencyMs })}</span>
            {probeResult.data.tools.length > 0 ? (
              <span className="ml-2 text-muted">({probeResult.data.tools.map((tool) => tool.name).join(', ')})</span>
            ) : null}
          </div>
        ) : null}
        {serversQuery.isLoading ? <Loading rows={4} /> : serversQuery.error ? <ErrorState error={serversQuery.error} /> : items.length === 0 ? (
          <Empty icon={Server} title={t('mcpServers.emptyTitle')} hint={t('mcpServers.emptyHint')} />
        ) : (
          <Section card>
            {items.map((server) => (
              <ListRow key={server.id}>
                <RowTitle
                  sub={
                    <span className="flex items-center gap-2">
                      <Mono>{server.id}</Mono>
                      <span>·</span>
                      <Mono>{server.transport === 'stdio' ? `${server.command ?? ''} ${server.args.join(' ')}`.trim() : server.endpointUrl}</Mono>
                    </span>
                  }
                >
                  <span className="inline-flex items-center gap-2">
                    <span>{server.name}</span>
                    <Pill>{server.transport}</Pill>
                    <Badge tone={server.enabled ? 'success' : 'neutral'}>{server.enabled ? t('status.enabled') : t('status.disabled')}</Badge>
                  </span>
                </RowTitle>
                <RowMeta>
                  <Pill>{t('mcpServers.toolsCount', { count: server.cachedTools.length })}</Pill>
                  <Button size="sm" variant="secondary" disabled={probingId === server.id} onClick={() => probe.mutate(server.id)}>
                    <Activity />{probingId === server.id ? t('mcpServers.probing') : t('mcpServers.probeButton')}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => setEditing(server)}><Pencil /></Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="hover:text-red"
                    onClick={() => {
                      if (confirm(t('mcpServers.deleteConfirm', { id: server.id }))) remove.mutate(server.id);
                    }}
                  >
                    <Trash2 />
                  </Button>
                </RowMeta>
              </ListRow>
            ))}
          </Section>
        )}
      </PageContent>
      {createOpen ? <McpServerDialog open={createOpen} onOpenChange={setCreateOpen} /> : null}
      {editing ? <McpServerDialog key={editing.id} open={Boolean(editing)} onOpenChange={(v) => { if (!v) setEditing(undefined); }} initial={editing} /> : null}
    </>
  );
}
