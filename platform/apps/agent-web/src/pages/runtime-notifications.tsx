import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Pencil, Plus, Send, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { PageHeader, ViewTab } from '@/components/layout/app-shell';
import { PageContent, Section } from '@/components/layout/page';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input, Select } from '@/components/ui/input';
import { ListRow, Pill, RowMeta, RowTitle } from '@/components/ui/list';
import { Empty, ErrorState, Loading, Mono } from '@/components/ui/misc';
import { Switch } from '@/components/ui/switch';
import { api } from '@/lib/api';
import { useT } from '@/lib/i18n';
import type { NotificationChannelKind, NotificationChannelRecord } from '@/lib/types';
import { relativeTime } from '@/lib/utils';

function ChannelDialog({
  open,
  onOpenChange,
  initial,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  initial?: NotificationChannelRecord;
}) {
  const t = useT();
  const qc = useQueryClient();
  const isEdit = Boolean(initial);
  const cfg = initial?.config ?? {};
  const [id, setId] = useState(initial?.id ?? '');
  const [name, setName] = useState(initial?.name ?? '');
  const [kind, setKind] = useState<NotificationChannelKind>(initial?.kind ?? 'webhook');
  const [url, setUrl] = useState(typeof cfg['url'] === 'string' ? cfg['url'] : '');
  const [baseUrl, setBaseUrl] = useState(typeof cfg['baseUrl'] === 'string' ? cfg['baseUrl'] : '');
  const [apiKey, setApiKey] = useState(typeof cfg['apiKey'] === 'string' ? cfg['apiKey'] : '');
  const [webhookUrl, setWebhookUrl] = useState(typeof cfg['webhookUrl'] === 'string' ? cfg['webhookUrl'] : '');
  const [secret, setSecret] = useState(typeof cfg['secret'] === 'string' ? cfg['secret'] : '');
  const [enabled, setEnabled] = useState(initial?.enabled ?? true);

  const save = useMutation({
    mutationFn: () => {
      const config: Record<string, unknown> =
        kind === 'webhook'
          ? { url: url.trim() }
          : kind === 'hela'
            ? { baseUrl: baseUrl.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }
            : { webhookUrl: webhookUrl.trim(), ...(secret.trim() ? { secret: secret.trim() } : {}) };
      if (isEdit && initial) {
        return api.notify.updateChannel(initial.id, { name: name.trim(), kind, config, enabled });
      }
      return api.notify.createChannel({ id: id.trim(), name: name.trim(), kind, config, enabled });
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['runtime-notify-channels'] });
      onOpenChange(false);
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title={isEdit ? t('notifications.editTitle') : t('notifications.createTitle')}>
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label={t('notifications.idLabel')}>
              <Input value={id} disabled={isEdit} placeholder={t('notifications.idPlaceholder')} onChange={(e) => setId(e.target.value)} />
            </Field>
            <Field label={t('notifications.nameLabel')}>
              <Input value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
          </div>
          <div className="flex items-end justify-between gap-3">
            <div className="flex-1">
              <Field label={t('notifications.kindLabel')}>
                <Select value={kind} onChange={(e) => setKind(e.target.value as NotificationChannelKind)}>
                  <option value="webhook">webhook</option>
                  <option value="hela">hela</option>
                  <option value="feishu">feishu</option>
                  <option value="dingtalk">dingtalk</option>
                </Select>
              </Field>
            </div>
            <div className="pb-1">
              <Switch checked={enabled} onChange={setEnabled} label={t('notifications.enabledLabel')} />
            </div>
          </div>
          {kind === 'webhook' ? (
            <Field label={t('notifications.urlLabel')}>
              <Input value={url} placeholder="https://hooks.example.invalid/notify" onChange={(e) => setUrl(e.target.value)} />
            </Field>
          ) : kind === 'hela' ? (
            <>
              <Field label={t('notifications.baseUrlLabel')}>
                <Input value={baseUrl} placeholder="http://hela.lan" onChange={(e) => setBaseUrl(e.target.value)} />
              </Field>
              <Field label={t('notifications.apiKeyLabel')}>
                <Input value={apiKey} placeholder="{{vault:hela_token}}" onChange={(e) => setApiKey(e.target.value)} />
              </Field>
            </>
          ) : (
            <>
              <Field label={t('notifications.webhookUrlLabel')}>
                <Input value={webhookUrl} placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..." onChange={(e) => setWebhookUrl(e.target.value)} />
              </Field>
              <Field label={t('notifications.secretLabel')}>
                <Input value={secret} placeholder="{{vault:bot_secret}}" onChange={(e) => setSecret(e.target.value)} />
              </Field>
            </>
          )}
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

export function RuntimeNotificationsPage() {
  const t = useT();
  const qc = useQueryClient();
  const [tab, setTab] = useState<'channels' | 'deliveries'>('channels');
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<NotificationChannelRecord | undefined>();
  const [testBanner, setTestBanner] = useState<string | undefined>();

  const channelsQuery = useQuery({ queryKey: ['runtime-notify-channels'], queryFn: api.notify.listChannels });
  const deliveriesQuery = useQuery({
    queryKey: ['runtime-notify-deliveries'],
    queryFn: () => api.notify.listDeliveries({ limit: 50 }),
    enabled: tab === 'deliveries',
  });

  const remove = useMutation({
    mutationFn: (id: string) => api.notify.removeChannel(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['runtime-notify-channels'] }),
  });

  const test = useMutation({
    mutationFn: (id: string) => api.notify.testChannel(id),
    onSuccess: (res, id) => {
      setTestBanner(t('notifications.testSent', { id, status: res.delivery.status }));
      void qc.invalidateQueries({ queryKey: ['runtime-notify-deliveries'] });
    },
  });

  const channels = channelsQuery.data?.items ?? [];
  const deliveries = deliveriesQuery.data?.items ?? [];

  return (
    <>
      <PageHeader
        title={t('notifications.title')}
        actions={
          <Button size="sm" onClick={() => setCreateOpen(true)}>
            <Plus />{t('notifications.createButton')}
          </Button>
        }
      />
      <PageContent>
        <div className="flex items-center gap-1 border-b border-line pb-1">
          <ViewTab active={tab === 'channels'} onClick={() => setTab('channels')}>{t('notifications.channelsTab')}</ViewTab>
          <ViewTab active={tab === 'deliveries'} onClick={() => setTab('deliveries')}>{t('notifications.deliveriesTab')}</ViewTab>
        </div>
        <p className="text-[13px] text-muted">{t('notifications.subtitle')}</p>
        {test.error ? <ErrorState error={test.error} /> : null}
        {testBanner ? <div className="rounded-md border border-line px-3 py-2 text-xs text-ink">{testBanner}</div> : null}

        {tab === 'channels' ? (
          channelsQuery.isLoading ? <Loading rows={4} /> : channelsQuery.error ? <ErrorState error={channelsQuery.error} /> : channels.length === 0 ? (
            <Empty icon={Bell} title={t('notifications.emptyChannelsTitle')} hint={t('notifications.emptyChannelsHint')} />
          ) : (
            <Section card>
              {channels.map((ch) => (
                <ListRow key={ch.id}>
                  <RowTitle sub={<Mono>{ch.id}</Mono>}>
                    <span className="inline-flex items-center gap-2">
                      <span>{ch.name}</span>
                      <Pill>{ch.kind}</Pill>
                      <Badge tone={ch.enabled ? 'success' : 'neutral'}>{ch.enabled ? t('status.enabled') : t('status.disabled')}</Badge>
                    </span>
                  </RowTitle>
                  <RowMeta>
                    <Button size="sm" variant="secondary" disabled={test.isPending} onClick={() => test.mutate(ch.id)}>
                      <Send />{t('notifications.testButton')}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing(ch)}><Pencil /></Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="hover:text-red"
                      onClick={() => {
                        if (confirm(t('notifications.deleteConfirm', { id: ch.id }))) remove.mutate(ch.id);
                      }}
                    >
                      <Trash2 />
                    </Button>
                  </RowMeta>
                </ListRow>
              ))}
            </Section>
          )
        ) : deliveriesQuery.isLoading ? <Loading rows={4} /> : deliveriesQuery.error ? <ErrorState error={deliveriesQuery.error} /> : deliveries.length === 0 ? (
          <Empty icon={Bell} title={t('notifications.emptyDeliveriesTitle')} />
        ) : (
          <Section card>
            {deliveries.map((d) => (
              <ListRow key={d.id}>
                <RowTitle sub={<span className="flex items-center gap-2"><Mono>{d.channelId}</Mono>{d.taskId ? <Mono>{d.taskId}</Mono> : null}<span>{d.errorMessage ?? d.payloadPreview ?? '—'}</span></span>}>
                  <span className="inline-flex items-center gap-2">
                    <Badge tone={d.status === 'sent' ? 'success' : d.status === 'rate_limited' ? 'warning' : 'danger'}>{d.status}</Badge>
                    <Pill>{d.triggerKind}</Pill>
                    <Pill>{d.severity}</Pill>
                  </span>
                </RowTitle>
                <RowMeta>
                  {d.httpStatus ? <Mono>HTTP {d.httpStatus}</Mono> : null}
                  <span className="text-faint">{relativeTime(d.createdAt)}</span>
                </RowMeta>
              </ListRow>
            ))}
          </Section>
        )}
      </PageContent>
      {createOpen ? <ChannelDialog open={createOpen} onOpenChange={setCreateOpen} /> : null}
      {editing ? <ChannelDialog key={editing.id} open={Boolean(editing)} onOpenChange={(v) => { if (!v) setEditing(undefined); }} initial={editing} /> : null}
    </>
  );
}
