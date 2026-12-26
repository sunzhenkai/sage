import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, CircleDot, Clock, FileText, Hash, ListChecks, Pause, Pencil, Play, Plus, RefreshCw, RotateCw, Server, Tags, Timer } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { Crumb, PageHeader, ViewTab } from '@/components/layout/app-shell';
import { PageContent, PageDescription, Quiet, Section } from '@/components/layout/page';
import { RuntimeEnvEditor } from '@/components/runtime/runtime-env-editor';
import { ApprovalCard } from '@/components/bui/approval-card';
import { Artifacts } from '@/components/bui/artifacts';
import { StatusGlyph, StatusPill, Tag, toneFor } from '@/components/bui/atoms';
import { LoadingState, formatElapsed } from '@/components/bui/loading-state';
import { RecordsTable } from '@/components/bui/records-table';
import { RunLogs } from '@/components/bui/run-logs';
import { TaskRows } from '@/components/bui/task-rows';
import { ThinkingTrace } from '@/components/bui/thinking';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input, Textarea } from '@/components/ui/input';
import { ListRow, Pill, RowId, RowTitle } from '@/components/ui/list';
import { Empty, ErrorState, JsonView, Loading, Mono } from '@/components/ui/misc';
import { api } from '@/lib/api';
import { errorDisplay } from '@/lib/error-message';
import { useT } from '@/lib/i18n';
import { isTerminalTaskStatus, taskDurationMs, taskStartTime } from '@/lib/overview-metrics';
import type { TaskRuntimeEnvInput, TaskStatus, TaskView } from '@/lib/types';
import { cn, formatTime, localDayKey, recentLocalDays, relativeTime, shortId } from '@/lib/utils';

import { ChartCard, Donut, Legend, StackedBars, useChartTheme, type Series } from '@/components/charts';

const statuses: TaskStatus[] = ['running', 'paused', 'effect_unknown', 'failed', 'succeeded', 'cancelled'];
/** Status words live in the shared `status.*` namespace; en keeps the raw enum wording. */
const statusKeys: Record<TaskStatus, string> = { running: 'status.running', paused: 'status.paused', effect_unknown: 'status.effectUnknown', failed: 'status.failed', succeeded: 'status.succeeded', cancelled: 'status.cancelled' };

function LiveElapsed({ since }: { since: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(id);
  }, []);
  const startMs = Date.parse(since);
  if (!Number.isFinite(startMs)) return <span className="text-ink-3">—</span>;
  return <span className="font-mono text-[12px] tabular-nums text-accent-ink">{formatElapsed(now - startMs)}</span>;
}

function TaskDurationCell({ task }: { task: TaskView }) {
  if (!isTerminalTaskStatus(task.status)) {
    const start = taskStartTime(task);
    return start ? <LiveElapsed since={start} /> : <span className="text-ink-3">—</span>;
  }
  const ms = taskDurationMs(task);
  if (ms === undefined) return <span className="text-ink-3">—</span>;
  return <span className="font-mono text-[12px] tabular-nums text-ink-2">{formatElapsed(ms)}</span>;
}

export function TasksPage() {
  const navigate = useNavigate();
  const t = useT();
  const queryClient = useQueryClient();
  const [view, setView] = useState<'all' | 'active' | 'done'>('all');
  const [adhocOpen, setAdhocOpen] = useState(false);
  const [adhocTitle, setAdhocTitle] = useState('');
  const [adhocDescription, setAdhocDescription] = useState('');
  const [adhocPrompt, setAdhocPrompt] = useState('');
  const [adhocEnv, setAdhocEnv] = useState<TaskRuntimeEnvInput>({});
  const [adhocError, setAdhocError] = useState<string | null>(null);
  const createAdhoc = useMutation({
    mutationFn: () => api.tasks.createAdhoc({
      title: adhocTitle.trim(),
      prompt: adhocPrompt.trim(),
      ...(adhocDescription.trim() ? { description: adhocDescription.trim() } : {}),
      ...(Object.keys(adhocEnv).length > 0 ? { runtimeEnv: adhocEnv } : {}),
    }),
    onSuccess: async (res) => {
      setAdhocError(null);
      setAdhocOpen(false);
      await queryClient.invalidateQueries({ queryKey: ['tasks'] });
      void navigate(`/tasks/${encodeURIComponent(res.taskId)}`);
    },
    onError: (err) => setAdhocError(errorDisplay(err).text),
  });
  const tasks = useQuery({ queryKey: ['tasks'], queryFn: () => api.tasks.list({ limit: 200 }), refetchInterval: 10_000 });
  const all = tasks.data?.tasks ?? [];
  const filtered = all.filter((x) => view === 'all' || (view === 'active' ? ['running', 'paused', 'effect_unknown'].includes(x.status) : ['succeeded', 'failed', 'cancelled'].includes(x.status)));
  const active = filtered.filter((x) => ['running', 'paused', 'effect_unknown'].includes(x.status));
  const ct = useChartTheme();
  const dist = statuses.map((s) => ({ name: t(statusKeys[s]), value: all.filter((x) => x.status === s).length, color: ct.status[s] ?? ct.series[5]! }));
  const trendSeries: Series[] = (['succeeded', 'failed', 'running', 'paused'] as TaskStatus[]).map((s) => ({ key: s, label: t(statusKeys[s]), color: ct.status[s]! }));
  const succeededPct = all.length ? Math.round((all.filter((x) => x.status === 'succeeded').length / all.length) * 100) : 0;
  const trend = recentLocalDays(14).map(({ key, label }) => {
    const inDay = all.filter((x) => localDayKey(x.projectionUpdatedAt) === key);
    return { label, ...Object.fromEntries(trendSeries.map((s) => [s.key, inDay.filter((x) => x.status === s.key).length])) };
  });
  return (
    <>
      <PageHeader title={t('nav.tasks')}
        tabs={<>
          <ViewTab active={view === 'all'} onClick={() => setView('all')}>{t('tasks.tabs.all')}</ViewTab>
          <ViewTab active={view === 'active'} onClick={() => setView('active')}>{t('tasks.tabs.active')}</ViewTab>
          <ViewTab active={view === 'done'} onClick={() => setView('done')}>{t('tasks.tabs.done')}</ViewTab>
        </>}
        actions={<>
          <Button size="sm" onClick={() => { setAdhocTitle(''); setAdhocDescription(''); setAdhocPrompt(''); setAdhocEnv({}); setAdhocError(null); setAdhocOpen(true); }}><Plus />{t('runtimeEnv.adhocButton')}</Button>
          <Button variant="ghost" size="icon-sm" title={t('common.refresh')} onClick={() => void tasks.refetch()}><RefreshCw className={cn(tasks.isFetching && 'animate-spin')} /></Button>
        </>}
      />
      <Dialog open={adhocOpen} onOpenChange={setAdhocOpen}>
        <DialogContent className="w-[min(700px,94vw)]" title={t('runtimeEnv.adhocTitle')}>
          <div className="flex flex-col gap-3">
            <Field label={t('runtimeEnv.adhocTitleLabel')}>
              <Input value={adhocTitle} placeholder={t('runtimeEnv.adhocTitlePlaceholder')} onChange={(e) => setAdhocTitle(e.target.value)} />
            </Field>
            <Field label={t('runtimeEnv.adhocDescriptionLabel')}>
              <Textarea rows={2} maxLength={2048} value={adhocDescription} placeholder={t('runtimeEnv.adhocDescriptionPlaceholder')} onChange={(e) => setAdhocDescription(e.target.value)} />
            </Field>
            <Field label={t('runtimeEnv.adhocPromptLabel')}>
              <Textarea rows={4} value={adhocPrompt} placeholder={t('runtimeEnv.adhocPromptPlaceholder')} onChange={(e) => setAdhocPrompt(e.target.value)} />
            </Field>
            <RuntimeEnvEditor value={adhocEnv} onChange={setAdhocEnv} />
            {adhocError ? <p className="text-xs text-red">{adhocError}</p> : null}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={() => setAdhocOpen(false)}>{t('common.cancel')}</Button>
              <Button disabled={createAdhoc.isPending || !adhocTitle.trim() || !adhocPrompt.trim()} onClick={() => createAdhoc.mutate()}>
                <Play />{t('runtimeEnv.adhocSubmit')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
      <PageContent width="wide">
        {tasks.isLoading ? <Loading /> : tasks.error ? <ErrorState error={tasks.error} /> : filtered.length === 0 && all.length === 0 ? (
          <Empty icon={ListChecks} title={t('tasks.empty.title')} hint={t('tasks.empty.hint')} />
        ) : (
          <>
            <Section title={t('tasks.health.title')} description={t('tasks.health.description')}>
                <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                  <ChartCard className="lg:col-span-3" title={t('tasks.health.statusDistribution')} description={t('tasks.health.totalTasks', { count: all.length })}>
                    <Donut items={dist} height={176} center={<><div className="text-[22px] font-semibold tabular-nums text-ink">{succeededPct}%</div><div className="t-meta">{t('tasks.health.succeeded')}</div></>} />
                  </ChartCard>
                  <ChartCard className="lg:col-span-9" title={t('tasks.health.updatesPerDay')} description={t('tasks.health.updatesPerDayDescription')} actions={<Legend series={trendSeries} />}>
                    <StackedBars data={trend} series={trendSeries} height={176} />
                  </ChartCard>
                </div>
              </Section>
            {active.length && view !== 'done' ? (
              <Section title={t('tasks.inFlight.title')} description={t('tasks.inFlight.description')} count={active.length}>
                <TaskRows rows={active.slice(0, 4).map((x) => ({
                  key: x.taskId, status: x.status, step: x.attempt, label: x.taskId, amount: x.taskType, onOpen: () => { void navigate(`/tasks/${x.taskId}`); },
                  details: [
                    ...(x.description ? [{ label: t('tasks.columns.description'), meta: x.description }] : []),
                    { label: t('tasks.inFlight.workflow'), meta: x.workflowId ?? '—' },
                    { label: t('tasks.inFlight.target'), meta: x.targetId ?? '—' },
                    { label: t('tasks.inFlight.duration'), meta: <TaskDurationCell task={x} /> },
                    { label: t('tasks.inFlight.updated'), meta: relativeTime(x.projectionUpdatedAt) }
                  ]
                }))} />
              </Section>
            ) : null}
            <Section title={t('tasks.all.title')} description={t('tasks.all.description')} count={filtered.length}>
            {filtered.length === 0 ? <Quiet>{t('tasks.empty.hint')}</Quiet> : (
            <RecordsTable rows={filtered} getKey={(x) => x.taskId} onRowClick={(x) => { void navigate(`/tasks/${x.taskId}`); }}
              columns={[
                { key: 'task', label: t('tasks.columns.task'), icon: <ListChecks />, width: '22%', sort: (x, y) => x.taskId.localeCompare(y.taskId), render: (x) => <span className="flex min-w-0 items-center gap-2"><StatusGlyph status={x.status} size={16} /><span className="truncate">{x.taskId}</span></span> },
                { key: 'description', label: t('tasks.columns.description'), icon: <FileText />, width: '24%', sort: (x, y) => (x.description ?? '').localeCompare(y.description ?? ''), render: (x) => x.description ? <span className="block truncate text-ink-2" title={x.description}>{x.description}</span> : <span className="text-ink-3">—</span> },
                { key: 'status', label: t('tasks.columns.status'), icon: <CircleDot />, width: 110, sort: (x, y) => statuses.indexOf(x.status) - statuses.indexOf(y.status), render: (x) => <StatusPill tone={toneFor(x.status)}>{t(statusKeys[x.status])}</StatusPill> },
                { key: 'type', label: t('tasks.columns.type'), icon: <Tags />, width: 140, sort: (x, y) => String(x.taskType).localeCompare(String(y.taskType)), render: (x) => x.taskType ? <Tag>{x.taskType}</Tag> : <span className="text-ink-3">—</span> },
                { key: 'target', label: t('tasks.columns.target'), icon: <Server />, width: 110, render: (x) => <span className="font-mono text-[12px] text-ink-2">{x.targetId ?? '—'}</span> },
                { key: 'attempt', label: t('tasks.columns.attempt'), icon: <Hash />, width: 72, align: 'right', sort: (x, y) => (x.attempt ?? 0) - (y.attempt ?? 0), render: (x) => <span className="tabular-nums text-ink-2">{x.attempt ?? '—'}</span> },
                { key: 'duration', label: t('tasks.columns.duration'), icon: <Timer />, width: 96, align: 'right', sort: (x, y) => (taskDurationMs(x) ?? -1) - (taskDurationMs(y) ?? -1), render: (x) => <TaskDurationCell task={x} /> },
                { key: 'updated', label: t('tasks.columns.lastUpdate'), icon: <Clock />, width: 104, sort: (x, y) => String(x.projectionUpdatedAt).localeCompare(String(y.projectionUpdatedAt)), render: (x) => <span className="text-ink-2">{relativeTime(x.projectionUpdatedAt)}</span> }
              ]}
              footer={<span className="ml-auto">{t('tasks.footer', { inflight: active.length, failed: filtered.filter((x) => x.status === 'failed').length })}</span>} />
            )}
            </Section>
          </>
        )}
      </PageContent>
    </>
  );
}

type Tab = 'properties' | 'activity' | 'run-logs' | 'artifacts' | 'raw';
const tabKeys: Record<Tab, string> = { properties: 'tasks.tabs.properties', activity: 'tasks.tabs.activity', 'run-logs': 'tasks.tabs.runLogs', artifacts: 'tasks.tabs.artifacts', raw: 'tasks.tabs.raw' };

export function TaskDetailPage() {
  const { taskId = '' } = useParams();
  const t = useT();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<Tab>('activity');
  const [editOpen, setEditOpen] = useState(false);
  const [editDescription, setEditDescription] = useState('');
  const [editError, setEditError] = useState<string | null>(null);
  const taskQuery = useQuery({ queryKey: ['task', taskId], queryFn: () => api.tasks.get(taskId), refetchInterval: 5_000 });
  const control = useMutation({
    mutationFn: (action: 'pause' | 'resume' | 'cancel' | 'retry') => action === 'cancel' ? api.tasks.cancel(taskId) : action === 'retry' ? api.tasks.retry(taskId) : api.tasks.signal(taskId, action),
    onSettled: () => { void queryClient.invalidateQueries({ queryKey: ['task', taskId] }); }
  });
  const updateDescription = useMutation({
    mutationFn: () => api.tasks.update(taskId, { description: editDescription.trim() || null }),
    onSuccess: async () => {
      setEditError(null);
      setEditOpen(false);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['task', taskId] }),
        queryClient.invalidateQueries({ queryKey: ['tasks'] }),
      ]);
    },
    onError: (err) => setEditError(errorDisplay(err).text),
  });
  const detail = taskQuery.data;
  const openEditDescription = () => {
    setEditDescription(detail?.description ?? '');
    setEditError(null);
    setEditOpen(true);
  };
  return (
    <>
      <PageHeader breadcrumb={<Crumb to="/tasks">{t('nav.tasks')}</Crumb>} title={<Mono>{taskId}</Mono>}
        tabs={<>{(['properties', 'activity', 'run-logs', 'artifacts', 'raw'] as Tab[]).map((name) => <ViewTab key={name} active={tab === name} onClick={() => setTab(name)}>{t(tabKeys[name])}</ViewTab>)}</>}
        actions={<>
          <Button variant="ghost" size="sm" disabled={!detail} onClick={openEditDescription}><Pencil />{detail?.description ? t('tasks.detail.editDescription') : t('tasks.detail.addDescription')}</Button>
          <Button variant="ghost" size="sm" disabled={detail?.status !== 'running' || control.isPending} onClick={() => control.mutate('pause')}><Pause />{t('common.pause')}</Button>
          <Button variant="ghost" size="sm" disabled={detail?.status !== 'paused' || control.isPending} onClick={() => control.mutate('resume')}><Play />{t('common.resume')}</Button>
          <Button variant="ghost" size="sm" disabled={!detail || control.isPending} onClick={() => control.mutate('retry')}><RotateCw />{t('common.retry')}</Button>
          <Button variant="ghost" size="sm" className="hover:text-red" disabled={!detail || control.isPending || ['succeeded', 'failed', 'cancelled'].includes(detail.status)} onClick={() => { if (confirm(t('tasks.detail.cancelConfirm'))) control.mutate('cancel'); }}><Ban />{t('common.cancel')}</Button>
        </>} />
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        <DialogContent title={detail?.description ? t('tasks.detail.editDescription') : t('tasks.detail.addDescription')}>
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              updateDescription.mutate();
            }}
          >
            <Field label={t('tasks.detail.description')}>
              <Textarea rows={4} maxLength={2048} value={editDescription} placeholder={t('tasks.detail.descriptionPlaceholder')} onChange={(e) => setEditDescription(e.target.value)} />
            </Field>
            {editError ? <p className="text-xs text-red">{editError}</p> : null}
            <div className="flex justify-end gap-2 pt-2">
              <Button type="button" variant="secondary" onClick={() => setEditOpen(false)}>{t('common.cancel')}</Button>
              <Button type="submit" disabled={updateDescription.isPending}>{t('common.save')}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      {control.error ? <ErrorState error={control.error} /> : null}
      {taskQuery.isLoading ? <Loading /> : taskQuery.error ? <ErrorState error={taskQuery.error} /> : detail ? (
        <PageContent>
          <PageDescription
            leading={<StatusGlyph status={detail.status} size={26} step={detail.attempt} />}
            title={detail.taskId}
            description={
              <span className="flex flex-col gap-1">
                {detail.description ? <span className="text-ink">{detail.description}</span> : null}
                <span>{detail.taskType ?? t('tasks.detail.taskFallback')} · {t(statusKeys[detail.status])}{detail.freshnessReason ? ` · ${detail.freshnessReason}` : ''}</span>
              </span>
            }
          />
          {detail.status === 'effect_unknown' || detail.status === 'paused' ? (
            <ApprovalCard
              eyebrow={<><span className="size-1.5 rounded-full bg-orange" />{detail.status === 'paused' ? t('tasks.approval.pausedEyebrow') : t('tasks.approval.effectUnknownEyebrow')}</>}
              question={detail.status === 'paused' ? t('tasks.approval.pausedQuestion') : t('tasks.approval.effectUnknownQuestion')}
              options={detail.status === 'paused'
                ? [{ key: 'resume', label: t('common.resume'), description: t('tasks.approval.resumeDescription') }, { key: 'cancel', label: t('tasks.approval.cancelLabel'), description: t('tasks.approval.cancelDescription'), danger: true }]
                : [{ key: 'retry', label: t('tasks.approval.retryLabel'), description: t('tasks.approval.retryDescription') }, { key: 'cancel', label: t('tasks.approval.cancelLabel'), description: t('tasks.approval.cancelAndInvestigate'), danger: true }]}
              busy={control.isPending}
              onConfirm={(k) => { if (k !== 'cancel' || confirm(t('tasks.detail.cancelConfirm'))) control.mutate(k as 'resume' | 'retry' | 'cancel'); }} />
          ) : null}
          {tab === 'properties' ? (
            <>
              <Section card title={t('tasks.detail.properties')}>
                <ListRow><RowId>{t('tasks.detail.description')}</RowId><RowTitle>{detail.description ? <span className="whitespace-pre-wrap">{detail.description}</span> : <span className="text-ink-3">{t('tasks.detail.noDescription')}</span>}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.status')}</RowId><RowTitle><StatusBadge status={detail.status} /></RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.type')}</RowId><RowTitle>{detail.taskType ? <Pill color="var(--accent)">{detail.taskType}</Pill> : '—'}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.attempt')}</RowId><RowTitle>{detail.attempt}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.revision')}</RowId><RowTitle>{detail.revision}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.lifecycle')}</RowId><RowTitle>{detail.lifecyclePath}</RowTitle></ListRow>
              </Section>
              <Section card title={t('tasks.detail.execution')}>
                <ListRow><RowId>{t('tasks.detail.workflow')}</RowId><RowTitle><Mono>{detail.workflowId}</Mono></RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.target')}</RowId><RowTitle><Mono>{detail.targetId}</Mono></RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.freshness')}</RowId><RowTitle>{detail.projectionFreshness}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.session')}</RowId><RowTitle>{detail.sessionId ? <Link className="text-accent-ink hover:underline" to={`/chat/${detail.sessionId}`}>{shortId(detail.sessionId)}</Link> : '—'}</RowTitle></ListRow>
              </Section>
              <Section card title={t('tasks.detail.timestamps')}>
                <ListRow><RowId>{t('tasks.detail.created')}</RowId><RowTitle>{formatTime(detail.createdAt)}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.started')}</RowId><RowTitle>{formatTime(detail.startedAt)}</RowTitle></ListRow>
                {detail.completedAt ? <ListRow><RowId>{t('tasks.detail.completed')}</RowId><RowTitle>{formatTime(detail.completedAt)}</RowTitle></ListRow> : null}
                <ListRow><RowId>{t('tasks.detail.duration')}</RowId><RowTitle><TaskDurationCell task={detail} /></RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.updated')}</RowId><RowTitle>{formatTime(detail.projectionUpdatedAt)}</RowTitle></ListRow>
                <ListRow><RowId>{t('tasks.detail.observed')}</RowId><RowTitle>{formatTime(detail.historyObservedAt)}</RowTitle></ListRow>
              </Section>
              {detail.runtimeEnv ? (
                <Section card padded title={t('runtimeEnv.snapshotTitle')}>
                  <JsonView value={detail.runtimeEnv} />
                </Section>
              ) : null}
            </>
          ) : tab === 'activity' ? <Section card padded><TaskEvents taskId={taskId} status={detail.status} /></Section> : tab === 'run-logs' ? <Section card><RunLogs taskId={taskId} live={detail.status === 'running' || detail.status === 'paused'} /></Section> : tab === 'artifacts' ? <Artifacts taskId={taskId} /> : <JsonView value={detail} filename={`${detail.taskId}.json`} />}
        </PageContent>
      ) : null}
    </>
  );
}

function TaskEvents({ taskId, status }: { taskId: string; status: TaskStatus }) {
  const t = useT();
  const events = useQuery({ queryKey: ['task', taskId, 'events'], queryFn: () => api.tasks.events(taskId), refetchInterval: 5_000 });
  if (events.isLoading) return <Loading rows={4} />;
  if (events.error) return <ErrorState error={events.error} />;
  const list = events.data?.events ?? [];
  if (!list.length) return <Quiet>{t('tasks.events.empty')}</Quiet>;
  const running = status === 'running';
  const first = list[0] as Record<string, unknown>; const last = list.at(-1) as Record<string, unknown>;
  const at = (e: Record<string, unknown>) => (e['occurredAt'] ?? e['createdAt'] ?? e['recordedAt']) as string | undefined;
  const span = at(first) && at(last) ? formatElapsed(new Date(at(last)!).getTime() - new Date(at(first)!).getTime()) : undefined;
  return (
    <div className="flex flex-col gap-4">
      <ThinkingTrace working={running} activeLabel={t('status.running')} doneLabel={span ? t('tasks.events.stepsOver', { count: list.length, span }) : t('tasks.events.steps', { count: list.length })} defaultOpen
        rows={list.map((event, index) => {
          const e = event as Record<string, unknown>;
          const kind = String(e['type'] ?? e['kind'] ?? e['eventType'] ?? 'event');
          const isLast = index === list.length - 1;
          return { key: String(e['eventId'] ?? index), primary: kind, secondary: relativeTime(at(e)), state: isLast && running ? 'active' : /fail|error/i.test(kind) ? 'failed' : 'done', detail: <JsonView value={event} filename={`${kind}.json`} /> };
        })} />
      {running ? <LoadingState label={t('tasks.events.waiting')} since={at(last)} /> : null}
    </div>
  );
}
