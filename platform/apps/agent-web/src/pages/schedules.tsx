import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { BarList, ChartCard, Legend, StackedBars, useChartTheme, type Series } from '@/components/charts';
import { CalendarClock, Clock, Filter, Pause, Pencil, Play, Plus, RotateCcw, ShieldCheck, Trash2, Zap } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';
import { Crumb, PageHeader } from '@/components/layout/app-shell';
import { StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Field, Input, Select, Textarea } from '@/components/ui/input';
import { Empty, ErrorState, JsonView, Loading, Mono } from '@/components/ui/misc';
import { StatusPill, toneFor } from '@/components/bui/atoms';
import { PageContent, PageDescription, Quiet, Section } from '@/components/layout/page';
import { FlowChip, Flowchart } from '@/components/bui/flowchart';
import { TaskRows } from '@/components/bui/task-rows';
import { RuntimeEnvEditor } from '@/components/runtime/runtime-env-editor';
import { PreflightEditor, RuntimeEnvSnapshotSummary } from '@/components/schedules/preflight-editor';
import { DetailLayout, ListRow, Pill, Property, PropertyGroup, RowId, RowMeta, RowTitle } from '@/components/ui/list';
import { StatusIcon } from '@/components/ui/status';
import { api } from '@/lib/api';
import { useT, type Translator } from '@/lib/i18n';
import {
  formStateToPreflight,
  mergeEffectiveManifestInputs,
  preflightToFormState,
  type PreflightFormState,
} from '@/lib/manifest-inputs';
import { useSettings } from '@/lib/settings';
import type {
  AppManifest,
  AppManifestInput,
  ScheduleDefinition,
  ScheduleSnapshot,
  ScheduleTrigger,
  ScheduleTriggerEvent,
  ScheduleUpdateInput,
  TaskRuntimeEnvInput,
} from '@/lib/types';
import { formatTime, relativeTime, shortDate } from '@/lib/utils';

function describeTrigger(trigger: ScheduleTrigger, t: Translator): string {
  return trigger.kind === 'cron'
    ? t('schedules.trigger.cron', { expression: trigger.expression, timezone: trigger.timezone })
    : t('schedules.trigger.every', { minutes: Math.round(trigger.everyMs / 60_000) });
}

/** Trigger outcome pills reuse the shared `status.*` vocabulary (en keeps the raw kind wording). */
const triggerKindKeys: Record<ScheduleTriggerEvent['kind'], string> = {
  SUCCEEDED: 'status.succeeded',
  FAILED: 'status.failed',
  SKIPPED: 'status.skipped',
  MISSED: 'status.missed',
};

function buildTypedParams(
  effectiveInputs: readonly AppManifestInput[],
  typedValues: Record<string, string>,
  rawJson: string,
  t: Translator
): { readonly ok: true; readonly params: Record<string, string | number> } | { readonly ok: false; readonly error: string } {
  if (effectiveInputs.length === 0) {
    try {
      const parsed = JSON.parse(rawJson || '{}') as unknown;
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { ok: false, error: t('schedules.form.paramsError') };
      }
      const clean: Record<string, string | number> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v !== 'string' && typeof v !== 'number') {
          return { ok: false, error: t('schedules.form.paramsError') };
        }
        clean[k] = v;
      }
      return { ok: true, params: clean };
    } catch {
      return { ok: false, error: t('schedules.form.paramsError') };
    }
  }
  const params: Record<string, string | number> = {};
  for (const input of effectiveInputs) {
    const raw = (typedValues[input.name] ?? '').trim();
    if (raw === '') {
      if (input.required && input.default === undefined) {
        return { ok: false, error: t('apps.run.required', { name: input.name }) };
      }
      continue;
    }
    if (input.type === 'number') {
      const n = Number(raw);
      if (!Number.isFinite(n)) return { ok: false, error: t('apps.run.number', { name: input.name }) };
      params[input.name] = n;
    } else {
      params[input.name] = raw;
    }
  }
  return { ok: true, params };
}

function seedTypedInputValues(
  effectiveInputs: readonly AppManifestInput[],
  existing?: Readonly<Record<string, string | number>>
): Record<string, string> {
  return Object.fromEntries(
    effectiveInputs.map((input) => {
      const prev = existing?.[input.name];
      if (prev !== undefined) return [input.name, String(prev)];
      return [input.name, input.default === undefined ? '' : String(input.default)];
    })
  );
}

export function SchedulesPage() {
  const navigate = useNavigate();
  const t = useT();
  const queryClient = useQueryClient();
  const [search, setSearch] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [prefill, setPrefill] = useState<{ appId?: string; task?: string }>({});
  const [appFilter, setAppFilter] = useState('');
  const [notice, setNotice] = useState<string>();
  const apps = useQuery({ queryKey: ['apps'], queryFn: api.apps.list, retry: false });
  const schedules = useQuery({
    queryKey: ['schedules', appFilter],
    queryFn: () => api.schedules.list(appFilter ? { appId: appFilter } : {}),
    retry: false,
  });
  const triggerNow = useMutation({
    mutationFn: (scheduleId: string) => api.schedules.trigger(scheduleId),
    onSuccess: (res) => {
      setNotice(t('apps.detail.triggered', { schedule: res.scheduleId }));
      void queryClient.invalidateQueries({ queryKey: ['schedule', res.scheduleId, 'triggers'] });
    },
  });
  const ct = useChartTheme();
  const trigQs = useQueries({
    queries: (schedules.data?.schedules ?? []).map((s) => ({
      queryKey: ['schedule', s.definition.scheduleId, 'triggers'],
      queryFn: () => api.schedules.triggers(s.definition.scheduleId, 200),
      retry: false,
      staleTime: 60_000,
    })),
  });
  const events = trigQs.flatMap((q) => q.data?.events ?? []);
  const trigSeries: Series[] = [
    { key: 'SUCCEEDED', label: t('status.succeeded'), color: ct.status.succeeded! },
    { key: 'FAILED', label: t('status.failed'), color: ct.status.failed! },
    { key: 'MISSED', label: t('status.missed'), color: ct.status.paused! },
    { key: 'SKIPPED', label: t('status.skipped'), color: ct.status.cancelled! },
  ];
  const trigByDay = Array.from({ length: 14 }, (_, i) => {
    const d = new Date();
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() - 13 + i);
    const lo = d.getTime();
    const inDay = events.filter((e) => e.occurredAtMs >= lo && e.occurredAtMs < lo + 86_400_000);
    return { label: shortDate(d), ...Object.fromEntries(trigSeries.map((s) => [s.key, inDay.filter((e) => e.kind === s.key).length])) };
  });
  const upcoming = (schedules.data?.schedules ?? [])
    .filter((x) => x.state === 'ACTIVE' && x.nextFireAtMs)
    .sort((a, b) => (a.nextFireAtMs ?? 0) - (b.nextFireAtMs ?? 0))
    .slice(0, 6);

  useEffect(() => {
    if (search.get('new') === '1') {
      const appIdParam = search.get('appId') ?? undefined;
      const taskParam = search.get('task') ?? undefined;
      setPrefill({
        ...(appIdParam ? { appId: appIdParam } : {}),
        ...(taskParam ? { task: taskParam } : {}),
      });
      setOpen(true);
      setSearch({}, { replace: true });
    }
  }, [search, setSearch]);

  return (
    <>
      <PageHeader
        title={t('nav.schedules')}
        meta={schedules.data ? `${schedules.data.schedules.length}` : null}
        actions={
          <div className="flex items-center gap-2">
            <div className="w-44">
              <Select aria-label={t('schedules.filterAppAll')} value={appFilter} onChange={(e) => setAppFilter(e.target.value)}>
                <option value="">{t('schedules.filterAppAll')}</option>
                {(apps.data?.apps ?? []).map((app) => (
                  <option key={app.appId} value={app.appId}>{app.appId}</option>
                ))}
              </Select>
            </div>
            <Dialog open={open} onOpenChange={(next) => { setOpen(next); if (!next) setPrefill({}); }}>
              <Button variant="secondary" size="sm" onClick={() => setOpen(true)}><Plus />{t('schedules.new')}</Button>
              <DialogContent title={t('schedules.new')} description={t('schedules.dialog.description')}>
                <CreateScheduleForm
                  key={`${prefill.appId ?? ''}:${prefill.task ?? ''}`}
                  initialAppId={prefill.appId}
                  initialTask={prefill.task}
                  onDone={(id) => { setOpen(false); setPrefill({}); navigate(`/schedules/${id}`); }}
                />
              </DialogContent>
            </Dialog>
          </div>
        }
      />
      <PageContent width="wide">
        {notice ? <p role="status" className="text-xs text-green">{notice}</p> : null}
        {triggerNow.error ? <ErrorState error={triggerNow.error} /> : null}
        {schedules.isLoading ? <Loading /> : schedules.error ? <ErrorState error={schedules.error} /> : !schedules.data?.schedules.length ? <Empty icon={CalendarClock} title={t('schedules.empty.title')} hint={t('schedules.empty.hint')} /> : (
          <>
            <Section title={t('schedules.activity.title')} description={t('schedules.activity.description')}>
              <div className="grid grid-cols-1 gap-3 lg:grid-cols-12">
                <ChartCard className="lg:col-span-9" title={t('schedules.activity.triggerHistory')} description={t('schedules.activity.occurrences', { count: events.length })} actions={<Legend series={trigSeries} />}>
                  <StackedBars data={trigByDay} series={trigSeries} height={176} />
                </ChartCard>
                <ChartCard className="lg:col-span-3" title={t('schedules.activity.nextRuns')} description={t('schedules.activity.minutesUntilNext')}>
                  <BarList
                    items={upcoming.map((x) => ({
                      name: x.definition.displayName ?? x.definition.scheduleId,
                      value: Math.max(0, Math.round(((x.nextFireAtMs ?? 0) - Date.now()) / 60_000)),
                    }))}
                    color={ct.series[0]!}
                    format={(n) => (n >= 60 ? t('schedules.activity.hoursMinutes', { hours: Math.floor(n / 60), minutes: n % 60 }) : t('schedules.activity.minutes', { minutes: n }))}
                  />
                </ChartCard>
              </div>
            </Section>
            {(['ACTIVE', 'PAUSED'] as const).map((state) => {
              const items = schedules.data.schedules.filter((x) => x.state === state);
              if (!items.length) return null;
              return (
                <Section
                  card
                  key={state}
                  title={state === 'ACTIVE' ? t('schedules.sections.active') : t('schedules.sections.paused')}
                  description={state === 'ACTIVE' ? t('schedules.sections.activeDescription') : t('schedules.sections.pausedDescription')}
                  count={items.length}
                >
                  <div className="divide-y divide-line">
                    {items.map((x) => (
                      <ListRow key={x.definition.scheduleId} onClick={() => navigate(`/schedules/${x.definition.scheduleId}`)}>
                        <RowId>{t('schedules.row.revision', { revision: x.revision })}</RowId>
                        <StatusIcon status={state === 'ACTIVE' ? 'running' : 'paused'} />
                        <RowTitle sub={describeTrigger(x.definition.trigger, t)}>{x.definition.displayName ?? x.definition.scheduleId}</RowTitle>
                        <RowMeta>
                          {x.appId ? (
                            <Link
                              className="text-xs text-accent-ink hover:underline"
                              to={`/apps/${encodeURIComponent(x.appId)}`}
                              onClick={(e) => e.stopPropagation()}
                            >
                              <Mono>{x.appId}</Mono>
                            </Link>
                          ) : null}
                          {x.managedByApp ? <Pill color="var(--blue)">{t('schedules.managedBadge')}</Pill> : null}
                          <Pill color="var(--violet)">{x.definition.invocation.task}</Pill>
                          <span className="whitespace-nowrap text-right text-faint">{x.nextFireAtMs ? t('schedules.row.next', { time: relativeTime(x.nextFireAtMs) }) : '—'}</span>
                          {state === 'ACTIVE' ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={triggerNow.isPending}
                              onClick={(e) => {
                                e.stopPropagation();
                                setNotice(undefined);
                                triggerNow.mutate(x.definition.scheduleId);
                              }}
                            >
                              <Zap />{t('schedules.triggerNow')}
                            </Button>
                          ) : null}
                        </RowMeta>
                      </ListRow>
                    ))}
                  </div>
                </Section>
              );
            })}
          </>
        )}
      </PageContent>
    </>
  );
}

function CreateScheduleForm({
  initialAppId,
  initialTask,
  onDone,
}: {
  initialAppId?: string | undefined;
  initialTask?: string | undefined;
  onDone: (scheduleId: string) => void;
}) {
  const t = useT();
  const settings = useSettings();
  const queryClient = useQueryClient();
  const [form, setForm] = useState({
    scheduleId: initialAppId && initialTask ? `${initialAppId}.${initialTask}`.slice(0, 127) : '',
    displayName: '',
    appId: initialAppId ?? '',
    releaseId: '',
    triggerKind: 'cron',
    expression: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    everyMin: '60',
    overlap: 'SKIP',
    misfire: 'SKIP',
    binding: 'FOLLOW',
    env: 'local',
    task: initialTask ?? '',
    params: '{}',
    runsLimit: '24',
  });
  const [typedValues, setTypedValues] = useState<Record<string, string>>({});
  const [preflightForm, setPreflightForm] = useState<PreflightFormState>(() => preflightToFormState());
  const [runtimeEnv, setRuntimeEnv] = useState<TaskRuntimeEnvInput>({});
  const [localError, setLocalError] = useState<string>();

  const set = (key: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm((f) => ({ ...f, [key]: e.target.value }));

  const apps = useQuery({ queryKey: ['apps'], queryFn: api.apps.list, retry: false });
  const releases = useQuery({
    queryKey: ['app-releases', form.appId],
    queryFn: () => api.apps.listReleases(form.appId),
    enabled: form.appId !== '',
    retry: false,
  });
  const releaseList = releases.data?.releases ?? [];
  const selectedRelease = releaseList.find((release) => release.releaseId === form.releaseId);
  const anchor = form.binding === 'FIXED' ? selectedRelease : releaseList[0];
  const manifest = anchor?.manifest;
  const declaredTasks = manifest?.tasks ?? [];
  const selectedTaskObj = declaredTasks.find((item) => item.name === form.task);
  const effectiveInputs = mergeEffectiveManifestInputs(manifest?.inputs, selectedTaskObj?.inputs);

  useEffect(() => {
    if (declaredTasks.length === 0) return;
    if (!declaredTasks.some((item) => item.name === form.task)) {
      const nextTask = (initialTask && declaredTasks.some((item) => item.name === initialTask))
        ? initialTask
        : declaredTasks[0]!.name;
      setForm((f) => ({ ...f, task: nextTask }));
    }
  }, [declaredTasks, form.task, initialTask]);

  useEffect(() => {
    if (effectiveInputs.length === 0) return;
    setTypedValues((current) => Object.fromEntries(
      effectiveInputs.map((input) => [
        input.name,
        current[input.name] !== undefined && current[input.name] !== ''
          ? current[input.name]!
          : (input.default === undefined ? '' : String(input.default)),
      ])
    ));
  }, [form.appId, form.task, anchor?.releaseId, effectiveInputs.length]);

  const create = useMutation({
    mutationFn: (input: { definition: ScheduleDefinition; anchorReleaseId: string; runtimeEnv?: TaskRuntimeEnvInput }) =>
      api.schedules.create(input.definition, input.anchorReleaseId, input.runtimeEnv),
    onSuccess: (snapshot) => {
      void queryClient.invalidateQueries({ queryKey: ['schedules'] });
      if (form.appId) void queryClient.invalidateQueries({ queryKey: ['app-schedules', form.appId] });
      onDone(snapshot.definition.scheduleId);
    },
  });

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    setLocalError(undefined);
    if (form.appId === '') { setLocalError(t('schedules.form.selectApp')); return; }
    if (anchor === undefined) { setLocalError(t('schedules.form.noReleases')); return; }
    const builtParams = buildTypedParams(effectiveInputs, typedValues, form.params, t);
    if (!builtParams.ok) { setLocalError(builtParams.error); return; }
    const builtPreflight = formStateToPreflight(preflightForm);
    if (!builtPreflight.ok) { setLocalError(t('schedules.form.preflightError')); return; }

    const definition: ScheduleDefinition = {
      schemaVersion: '1',
      scheduleId: form.scheduleId,
      tenantId: settings.tenantId,
      ...(form.displayName ? { displayName: form.displayName } : {}),
      trigger: form.triggerKind === 'cron'
        ? { kind: 'cron', expression: form.expression, timezone: form.timezone }
        : { kind: 'interval', everyMs: Number(form.everyMin) * 60_000 },
      overlapPolicy: form.overlap as ScheduleDefinition['overlapPolicy'],
      misfirePolicy: form.misfire as ScheduleDefinition['misfirePolicy'],
      releaseBinding: form.binding === 'FIXED'
        ? { strategy: 'FIXED', releaseId: anchor.releaseId, contentDigest: anchor.contentDigest }
        : { strategy: 'FOLLOW' },
      targetConstraints: { allowedEnvironments: [form.env as ScheduleDefinition['targetConstraints']['allowedEnvironments'][number]] },
      budget: { limits: [{ dimension: 'runs', limit: Number(form.runsLimit) }] },
      invocation: { task: form.task, ...(Object.keys(builtParams.params).length ? { params: builtParams.params } : {}) },
      ...(builtPreflight.value ? { preflight: builtPreflight.value } : {}),
    };
    const hasRuntimeEnv = Object.keys(runtimeEnv).length > 0;
    create.mutate({ definition, anchorReleaseId: anchor.releaseId, ...(hasRuntimeEnv ? { runtimeEnv } : {}) });
  };

  return (
    <form onSubmit={submit} className="grid grid-cols-2 gap-3">
      <Field label={t('schedules.form.scheduleId')} hint={t('schedules.form.scheduleIdHint')}>
        <Input required pattern={'^[a-z0-9][a-z0-9._\\-]{2,127}$'} value={form.scheduleId} onChange={set('scheduleId')} />
      </Field>
      <Field label={t('schedules.form.displayName')}>
        <Input value={form.displayName} onChange={set('displayName')} />
      </Field>
      <Field label={t('schedules.form.app')} hint={t('schedules.form.selectApp')}>
        <Select
          required
          value={form.appId}
          onChange={(event) => {
            setTypedValues({});
            setForm((f) => ({ ...f, appId: event.target.value, releaseId: '', task: '' }));
          }}
        >
          <option value="">{t('schedules.form.selectApp')}</option>
          {(apps.data?.apps ?? []).map((app) => <option key={app.appId} value={app.appId}>{app.appId}</option>)}
        </Select>
      </Field>
      <Field label={t('schedules.form.binding')}>
        <Select value={form.binding} onChange={set('binding')}>
          <option>FOLLOW</option>
          <option>FIXED</option>
        </Select>
      </Field>
      {form.binding === 'FIXED' ? (
        <div className="col-span-2">
          <Field label={t('schedules.form.release')} hint={t('schedules.form.releaseHint')}>
            <Select required value={form.releaseId} onChange={set('releaseId')}>
              <option value="">{t('schedules.form.selectRelease')}</option>
              {releaseList.map((release) => <option key={release.releaseId} value={release.releaseId}>v{release.packageVersion} · {release.releaseId}</option>)}
            </Select>
          </Field>
          {form.appId !== '' && releases.isSuccess && releaseList.length === 0 ? <p className="mt-1 text-2xs text-amber">{t('schedules.form.noReleases')}</p> : null}
        </div>
      ) : (
        <div className="col-span-2">
          <p className="text-2xs leading-4 text-faint">{t('schedules.form.releaseHint')}</p>
          {anchor === undefined ? (form.appId !== '' && releases.isSuccess ? <p className="text-2xs text-amber">{t('schedules.form.noReleases')}</p> : null) : (
            <p className="text-2xs text-muted">{t('schedules.form.followLatest')}: <Mono>v{anchor.packageVersion} · {anchor.releaseId}</Mono></p>
          )}
        </div>
      )}
      <Field label={t('schedules.form.trigger')}>
        <Select value={form.triggerKind} onChange={set('triggerKind')}>
          <option value="cron">cron</option>
          <option value="interval">interval</option>
        </Select>
      </Field>
      {form.triggerKind === 'cron' ? (
        <>
          <Field label={t('schedules.form.cronExpression')}><Input required value={form.expression} onChange={set('expression')} /></Field>
          <Field label={t('schedules.form.timezone')}><Input required value={form.timezone} onChange={set('timezone')} /></Field>
        </>
      ) : (
        <Field label={t('schedules.form.every')}><Input type="number" min={1} required value={form.everyMin} onChange={set('everyMin')} /></Field>
      )}
      <Field label={t('schedules.form.overlapPolicy')}><Select value={form.overlap} onChange={set('overlap')}><option>SKIP</option><option>ALLOW</option><option>BUFFER_ONE</option></Select></Field>
      <Field label={t('schedules.form.misfirePolicy')}><Select value={form.misfire} onChange={set('misfire')}><option>SKIP</option><option>CATCH_UP_ONE</option></Select></Field>
      <Field label={t('schedules.form.environment')}><Select value={form.env} onChange={set('env')}><option>local</option><option>development</option><option>staging</option><option>production</option></Select></Field>
      <Field label={t('schedules.form.budgetRunsLimit')}><Input type="number" min={1} required value={form.runsLimit} onChange={set('runsLimit')} /></Field>
      <div className="col-span-2">
        {declaredTasks.length > 0 ? (
          <Field label={t('schedules.form.invocationTask')} hint={selectedTaskObj?.description}>
            <Select required value={form.task} onChange={set('task')}>
              <option value="">{t('schedules.form.selectTask')}</option>
              {declaredTasks.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}{item.description ? ` — ${item.description}` : ''}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <Field label={t('schedules.form.invocationTask')} hint={t('schedules.form.invocationTaskHint')}>
            <Input required pattern={'^[a-z][a-z0-9\\-]{0,63}$'} value={form.task} onChange={set('task')} />
          </Field>
        )}
      </div>
      {effectiveInputs.length > 0 ? (
        <div className="col-span-2 space-y-2 rounded-lg border border-line p-3">
          <div className="text-xs font-medium text-ink">{t('schedules.form.typedParams')}</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {effectiveInputs.map((input) => (
              <Field
                key={input.name}
                label={`${input.name}${input.required && input.default === undefined ? ' *' : ''}`}
                hint={input.type === 'number' ? t('apps.run.numberHint') : undefined}
              >
                {input.enum !== undefined ? (
                  <Select
                    required={input.required && input.default === undefined}
                    value={typedValues[input.name] ?? ''}
                    onChange={(e) => setTypedValues((prev) => ({ ...prev, [input.name]: e.target.value }))}
                  >
                    <option value="">{t('apps.run.enumEmpty')}</option>
                    {input.enum.map((v) => <option key={String(v)} value={String(v)}>{String(v)}</option>)}
                  </Select>
                ) : (
                  <Input
                    type={input.type === 'number' ? 'number' : 'text'}
                    inputMode={input.type === 'number' ? 'decimal' : undefined}
                    required={input.required && input.default === undefined}
                    value={typedValues[input.name] ?? ''}
                    onChange={(e) => setTypedValues((prev) => ({ ...prev, [input.name]: e.target.value }))}
                  />
                )}
              </Field>
            ))}
          </div>
        </div>
      ) : (
        <div className="col-span-2">
          <Field label={t('schedules.form.invocationParams')}>
            <Textarea rows={3} className="font-mono text-xs" value={form.params} onChange={set('params')} />
          </Field>
        </div>
      )}
      <div className="col-span-2">
        <PreflightEditor value={preflightForm} onChange={setPreflightForm} />
      </div>
      <div className="col-span-2 rounded-lg border border-line p-3">
        <div className="mb-2 text-xs font-medium text-ink">{t('runtimeEnv.tab')}</div>
        <RuntimeEnvEditor value={runtimeEnv} onChange={setRuntimeEnv} />
      </div>
      <div className="col-span-2 text-[11px] text-muted">{t('schedules.form.tenantPrefix')} <Mono>{settings.tenantId}</Mono> {t('schedules.form.tenantSuffix')}</div>
      {localError || create.error ? <div className="col-span-2"><ErrorState error={localError ?? create.error} /></div> : null}
      <div className="col-span-2 flex justify-end"><Button type="submit" disabled={create.isPending}>{t('schedules.form.submit')}</Button></div>
    </form>
  );
}

export function ScheduleDetailPage() {
  const { scheduleId = '' } = useParams();
  const navigate = useNavigate();
  const t = useT();
  const queryClient = useQueryClient();
  const schedule = useQuery({ queryKey: ['schedule', scheduleId], queryFn: () => api.schedules.get(scheduleId), retry: false });
  const triggers = useQuery({ queryKey: ['schedule', scheduleId, 'triggers'], queryFn: () => api.schedules.triggers(scheduleId, 100), retry: false });
  const s = schedule.data;
  const parentApp = useQuery({
    queryKey: ['app', s?.appId],
    queryFn: () => api.apps.get(s!.appId!),
    enabled: Boolean(s?.appId),
    retry: false,
  });
  const action = useMutation({
    mutationFn: (a: 'pause' | 'resume') => api.schedules.action(scheduleId, a),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['schedule', scheduleId] });
      void queryClient.invalidateQueries({ queryKey: ['schedules'] });
    },
  });
  const triggerNow = useMutation({
    mutationFn: () => api.schedules.trigger(scheduleId),
    onSuccess: () => {
      setTriggerNotice(t('schedules.triggered'));
      void queryClient.invalidateQueries({ queryKey: ['schedule', scheduleId, 'triggers'] });
    },
  });
  const remove = useMutation({
    mutationFn: () => api.schedules.remove(scheduleId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['schedules'] });
      if (s?.appId) void queryClient.invalidateQueries({ queryKey: ['app-schedules', s.appId] });
      navigate('/schedules');
    },
  });
  const [editOpen, setEditOpen] = useState(false);
  const [triggerNotice, setTriggerNotice] = useState<string>();

  const preflight = s?.definition.preflight;

  return (
    <>
      <PageHeader
        breadcrumb={<Crumb to="/schedules">{t('nav.schedules')}</Crumb>}
        title={<Mono>{scheduleId}</Mono>}
        meta={s ? <><StatusBadge status={s.state} /><span>{t('schedules.detail.rev', { revision: s.revision })}</span></> : null}
        actions={
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={!s || s.state === 'PAUSED' || triggerNow.isPending}
              title={s?.state === 'PAUSED' ? t('schedules.triggerPausedHint') : undefined}
              onClick={() => { setTriggerNotice(undefined); triggerNow.mutate(); }}
            >
              <Zap />{t('schedules.triggerNow')}
            </Button>
            <Button variant="ghost" size="sm" disabled={!s} onClick={() => setEditOpen(true)}>
              <Pencil />{t('schedules.detail.edit')}
            </Button>
            {s?.state === 'PAUSED'
              ? <Button variant="ghost" size="sm" onClick={() => action.mutate('resume')} disabled={action.isPending}><Play />{t('common.resume')}</Button>
              : <Button variant="ghost" size="sm" onClick={() => action.mutate('pause')} disabled={!s || action.isPending}><Pause />{t('common.pause')}</Button>}
            <Button
              variant="ghost"
              size="sm"
              className="hover:text-red"
              disabled={!s || remove.isPending}
              onClick={() => { if (confirm(t('schedules.detail.deleteConfirm', { schedule: scheduleId }))) remove.mutate(); }}
            >
              <Trash2 />{t('common.delete')}
            </Button>
          </>
        }
      />
      <Dialog open={editOpen} onOpenChange={setEditOpen}>
        {s && editOpen ? (
          <DialogContent title={t('schedules.detail.editTitle')}>
            <EditScheduleForm
              key={`${s.definition.scheduleId}:${s.revision}`}
              schedule={s}
              manifest={parentApp.data?.manifest}
              onDone={() => {
                setEditOpen(false);
                void queryClient.invalidateQueries({ queryKey: ['schedule', scheduleId] });
                void queryClient.invalidateQueries({ queryKey: ['schedules'] });
                if (s.appId) void queryClient.invalidateQueries({ queryKey: ['app-schedules', s.appId] });
              }}
              onCancel={() => setEditOpen(false)}
            />
          </DialogContent>
        ) : null}
      </Dialog>
      {action.error ? <ErrorState error={action.error} /> : remove.error ? <ErrorState error={remove.error} /> : triggerNow.error ? <ErrorState error={triggerNow.error} /> : null}
      <div className="flex min-h-0 flex-1 flex-col">
        {schedule.isLoading ? <Loading /> : schedule.error ? <ErrorState error={schedule.error} /> : s ? (
          <DetailLayout
            properties={
              <>
                <PropertyGroup title={t('schedules.detail.properties')}>
                  <Property label={t('schedules.detail.state')}><StatusBadge status={s.state === 'ACTIVE' ? 'active' : s.state.toLowerCase()} /></Property>
                  {s.appId ? (
                    <Property label={t('schedules.detail.app')}>
                      <Link className="text-accent-ink hover:underline" to={`/apps/${encodeURIComponent(s.appId)}`}>
                        <Mono>{s.appId}</Mono>
                      </Link>
                    </Property>
                  ) : null}
                  <Property label={t('schedules.detail.managedByApp')}>
                    <Pill {...(s.managedByApp ? { color: 'var(--blue)' } : {})}>
                      {s.managedByApp ? t('schedules.detail.managedYes') : t('schedules.detail.managedNo')}
                    </Pill>
                  </Property>
                  <Property label={t('schedules.detail.trigger')}>{describeTrigger(s.definition.trigger, t)}</Property>
                  <Property label={t('schedules.detail.task')}><Pill color="var(--violet)">{s.definition.invocation.task}</Pill></Property>
                  <Property label={t('schedules.detail.binding')}>
                    {s.definition.releaseBinding.strategy === 'FIXED' ? <Mono>FIXED {s.definition.releaseBinding.releaseId}</Mono> : t('schedules.detail.followLatest')}
                  </Property>
                  <Property label={t('schedules.detail.overlap')}>{s.definition.overlapPolicy}</Property>
                  <Property label={t('schedules.detail.misfire')}>{s.definition.misfirePolicy}</Property>
                </PropertyGroup>
                {preflight ? (
                  <PropertyGroup title={t('schedules.detail.preflight')}>
                    <Property label={t('schedules.detail.preflightUrl')}><Mono className="break-all">{preflight.url}</Mono></Property>
                    <Property label={t('schedules.detail.preflightJsonPath')}><Mono>{preflight.jsonPath}</Mono></Property>
                    <Property label={t('schedules.detail.preflightExpected')}>
                      <Mono>
                        {preflight.equals !== undefined
                          ? `== ${String(preflight.equals)}`
                          : `in [${(preflight.in ?? []).map((v) => String(v)).join(', ')}]`}
                      </Mono>
                    </Property>
                    <Property label={t('schedules.detail.preflightOnError')}>{preflight.onError ?? 'run'}</Property>
                    {preflight.headers && Object.keys(preflight.headers).length > 0 ? (
                      <Property label={t('schedules.detail.preflightHeaders')}>
                        <Mono>{Object.keys(preflight.headers).join(', ')}</Mono>
                      </Property>
                    ) : null}
                  </PropertyGroup>
                ) : null}
                <PropertyGroup title={t('schedules.detail.constraints')}>
                  <Property label={t('schedules.detail.envs')}>{s.definition.targetConstraints.allowedEnvironments.join(', ')}</Property>
                  <Property label={t('schedules.detail.budget')}>{s.definition.budget.limits.map((l) => `${l.dimension} ≤ ${l.limit}`).join(', ')}</Property>
                </PropertyGroup>
                <PropertyGroup title={t('schedules.detail.timestamps')}>
                  <Property label={t('schedules.detail.nextFire')}>{formatTime(s.nextFireAtMs)}</Property>
                  <Property label={t('schedules.detail.created')}>{formatTime(s.createdAtMs)}</Property>
                  <Property label={t('schedules.detail.updated')}>{formatTime(s.updatedAtMs)}</Property>
                  <Property label={t('schedules.detail.revision')}>{s.revision}</Property>
                </PropertyGroup>
              </>
            }
          >
            <PageContent>
              {triggerNotice ? <p role="status" className="text-xs text-green">{triggerNotice}</p> : null}
              <PageDescription
                title={s.definition.displayName ?? s.definition.scheduleId}
                description={<><Mono>{s.definition.scheduleId}</Mono> · {describeTrigger(s.definition.trigger, t)}</>}
              />
              <Section title={t('schedules.detail.workflow')} description={t('schedules.detail.workflowDescription')}>
                <Flowchart
                  nodes={[
                    {
                      key: 'trigger',
                      kind: t('schedules.flow.trigger'),
                      tone: 'purple',
                      icon: <Clock />,
                      title: describeTrigger(s.definition.trigger, t),
                      sub: s.state === 'PAUSED' ? t('schedules.flow.pausedNoFire') : t('schedules.flow.nextFire', { time: relativeTime(s.nextFireAtMs) }),
                    },
                    ...(preflight
                      ? [{
                          key: 'preflight',
                          kind: t('schedules.flow.preflight'),
                          tone: 'blue' as const,
                          icon: <Filter />,
                          title: preflight.jsonPath,
                          sub: preflight.equals !== undefined ? `== ${String(preflight.equals)}` : `in [${(preflight.in ?? []).map(String).join(', ')}]`,
                          body: <FlowChip>onError: {preflight.onError ?? 'run'}</FlowChip>,
                        }]
                      : []),
                    {
                      key: 'policy',
                      kind: t('schedules.flow.policy'),
                      tone: 'amber',
                      icon: <ShieldCheck />,
                      title: t('schedules.flow.guardRails'),
                      sub: s.definition.targetConstraints.allowedEnvironments.join(', '),
                      body: (
                        <>
                          <span>{t('schedules.flow.overlap')}</span>
                          <FlowChip>{s.definition.overlapPolicy}</FlowChip>
                          <span>{t('schedules.flow.misfire')}</span>
                          <FlowChip>{s.definition.misfirePolicy}</FlowChip>
                          {s.definition.budget.limits.map((l) => <FlowChip key={l.dimension} dot="var(--orange)">{l.dimension} ≤ {l.limit}</FlowChip>)}
                        </>
                      ),
                    },
                    {
                      key: 'task',
                      kind: t('schedules.flow.task'),
                      tone: 'green',
                      icon: <Play />,
                      title: s.definition.invocation.task,
                      sub: s.definition.releaseBinding.strategy === 'FIXED'
                        ? t('schedules.flow.pinned', { release: s.definition.releaseBinding.releaseId })
                        : t('schedules.flow.followsLatest'),
                      ...(s.definition.invocation.params
                        ? { body: Object.entries(s.definition.invocation.params).map(([k, v]) => <FlowChip key={k}>{k}: {String(v)}</FlowChip>) }
                        : {}),
                    },
                  ]}
                />
              </Section>
              <Section card padded title={t('schedules.detail.triggerHistory')} description={t('schedules.detail.triggerHistoryDescription')} count={triggers.data?.events.length}>
                {triggers.isLoading ? <Loading rows={3} /> : triggers.error ? <ErrorState error={triggers.error} /> : !triggers.data?.events.length ? <Quiet>{t('schedules.detail.noTriggers')}</Quiet> : (
                  <TaskRows
                    variant="list"
                    rows={triggers.data.events.slice(0, 30).map((e) => ({
                      key: e.occurrenceId,
                      status: e.kind,
                      label: formatTime(e.occurredAtMs),
                      amount: e.taskId ? <span className="font-mono text-[12px]">{e.taskId}</span> : undefined,
                      pill: <StatusPill tone={toneFor(e.kind)}>{t(triggerKindKeys[e.kind])}</StatusPill>,
                      ...(e.taskId ? { onOpen: () => { void navigate(`/tasks/${e.taskId}`); } } : {}),
                      details: [
                        { label: t('schedules.detail.occurrence'), meta: e.occurrenceId },
                        ...(e.errorCode ? [{ label: t('schedules.detail.error'), meta: e.errorCode }] : []),
                        ...(e.detail ? [{ label: t('schedules.detail.detail'), meta: e.detail }] : []),
                      ],
                    }))}
                  />
                )}
              </Section>
              <ScheduleRuntimeEnvSection scheduleId={s.definition.scheduleId} />
              <Section title={t('schedules.detail.rawDefinition')}><JsonView value={s.definition} filename={`${s.definition.scheduleId}.json`} /></Section>
            </PageContent>
          </DetailLayout>
        ) : null}
      </div>
    </>
  );
}

function EditScheduleForm({
  schedule,
  manifest,
  onDone,
  onCancel,
}: {
  schedule: ScheduleSnapshot;
  manifest: AppManifest | undefined;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  const def = schedule.definition;
  const runsLimitExisting = def.budget.limits.find((l) => l.dimension === 'runs')?.limit ?? 24;
  const [displayName, setDisplayName] = useState(def.displayName ?? '');
  const [triggerKind, setTriggerKind] = useState<'cron' | 'interval'>(def.trigger.kind);
  const [expression, setExpression] = useState(def.trigger.kind === 'cron' ? def.trigger.expression : '0 9 * * *');
  const [timezone, setTimezone] = useState(def.trigger.kind === 'cron' ? def.trigger.timezone : 'Asia/Shanghai');
  const [everyMin, setEveryMin] = useState(def.trigger.kind === 'interval' ? String(Math.max(1, Math.round(def.trigger.everyMs / 60_000))) : '60');
  const [task, setTask] = useState(def.invocation.task);
  const [overlapPolicy, setOverlapPolicy] = useState(def.overlapPolicy);
  const [misfirePolicy, setMisfirePolicy] = useState(def.misfirePolicy);
  const [runsLimit, setRunsLimit] = useState(String(runsLimitExisting));
  const [rawParams, setRawParams] = useState(JSON.stringify(def.invocation.params ?? {}, null, 2));

  const declaredTasks = manifest?.tasks ?? [];
  const selectedTaskObj = declaredTasks.find((item) => item.name === task);
  const effectiveInputs = mergeEffectiveManifestInputs(manifest?.inputs, selectedTaskObj?.inputs);
  const [typedValues, setTypedValues] = useState<Record<string, string>>(() =>
    seedTypedInputValues(effectiveInputs, def.invocation.params)
  );
  const [preflightForm, setPreflightForm] = useState<PreflightFormState>(() => preflightToFormState(def.preflight));
  const [localError, setLocalError] = useState<string>();

  const handleTaskChange = (nextTask: string) => {
    setTask(nextTask);
    const nextTaskObj = declaredTasks.find((item) => item.name === nextTask);
    const nextInputs = mergeEffectiveManifestInputs(manifest?.inputs, nextTaskObj?.inputs);
    setTypedValues((current) => Object.fromEntries(
      nextInputs.map((input) => [
        input.name,
        current[input.name] !== undefined && current[input.name] !== ''
          ? current[input.name]!
          : (input.default === undefined ? '' : String(input.default)),
      ])
    ));
  };

  const updateSchedule = useMutation({
    mutationFn: (body: ScheduleUpdateInput) => api.schedules.update(def.scheduleId, body),
    onSuccess: () => onDone(),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(undefined);
    const builtParams = buildTypedParams(effectiveInputs, typedValues, rawParams, t);
    if (!builtParams.ok) { setLocalError(builtParams.error); return; }
    const builtPreflight = formStateToPreflight(preflightForm);
    if (!builtPreflight.ok) { setLocalError(t('schedules.form.preflightError')); return; }

    const otherBudgetLimits = def.budget.limits.filter((l) => l.dimension !== 'runs');
    const nextBudget: ScheduleDefinition['budget'] = {
      limits: [{ dimension: 'runs', limit: Number(runsLimit) }, ...otherBudgetLimits],
      ...(def.budget.windowMs === undefined ? {} : { windowMs: def.budget.windowMs }),
    };

    const payload: ScheduleUpdateInput = {
      displayName: displayName.trim() ? displayName.trim() : null,
      trigger: triggerKind === 'cron'
        ? { kind: 'cron', expression: expression.trim(), timezone: timezone.trim() }
        : { kind: 'interval', everyMs: Number(everyMin) * 60_000 },
      invocation: {
        task: task.trim(),
        ...(Object.keys(builtParams.params).length > 0 ? { params: builtParams.params } : {}),
      },
      overlapPolicy,
      misfirePolicy,
      budget: nextBudget,
      preflight: builtPreflight.value ?? null,
    };
    updateSchedule.mutate(payload);
  };

  return (
    <form className="grid grid-cols-2 gap-3" onSubmit={submit}>
      <div className="col-span-2">
        <Field label={t('schedules.detail.displayName')}>
          <Input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
        </Field>
      </div>
      <Field label={t('schedules.form.trigger')}>
        <Select value={triggerKind} onChange={(e) => setTriggerKind(e.target.value as 'cron' | 'interval')}>
          <option value="cron">cron</option>
          <option value="interval">interval</option>
        </Select>
      </Field>
      {triggerKind === 'cron' ? (
        <>
          <Field label={t('schedules.form.cronExpression')}><Input required value={expression} onChange={(e) => setExpression(e.target.value)} /></Field>
          <Field label={t('schedules.form.timezone')}><Input required value={timezone} onChange={(e) => setTimezone(e.target.value)} /></Field>
        </>
      ) : (
        <Field label={t('schedules.form.every')}><Input type="number" min={1} required value={everyMin} onChange={(e) => setEveryMin(e.target.value)} /></Field>
      )}
      <Field label={t('schedules.form.overlapPolicy')}>
        <Select value={overlapPolicy} onChange={(e) => setOverlapPolicy(e.target.value as ScheduleDefinition['overlapPolicy'])}>
          <option>SKIP</option>
          <option>ALLOW</option>
          <option>BUFFER_ONE</option>
        </Select>
      </Field>
      <Field label={t('schedules.form.misfirePolicy')}>
        <Select value={misfirePolicy} onChange={(e) => setMisfirePolicy(e.target.value as ScheduleDefinition['misfirePolicy'])}>
          <option>SKIP</option>
          <option>CATCH_UP_ONE</option>
        </Select>
      </Field>
      <Field label={t('schedules.form.budgetRunsLimit')}>
        <Input type="number" min={1} required value={runsLimit} onChange={(e) => setRunsLimit(e.target.value)} />
      </Field>
      <div className="col-span-2">
        {declaredTasks.length > 0 ? (
          <Field label={t('schedules.form.invocationTask')} hint={selectedTaskObj?.description}>
            <Select required value={task} onChange={(e) => handleTaskChange(e.target.value)}>
              {declaredTasks.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}{item.description ? ` — ${item.description}` : ''}
                </option>
              ))}
              {!declaredTasks.some((item) => item.name === task) ? <option value={task}>{task}</option> : null}
            </Select>
          </Field>
        ) : (
          <Field label={t('schedules.form.invocationTask')}>
            <Input required pattern={'^[a-z][a-z0-9\\-]{0,63}$'} value={task} onChange={(e) => setTask(e.target.value)} />
          </Field>
        )}
      </div>
      {effectiveInputs.length > 0 ? (
        <div className="col-span-2 space-y-2 rounded-lg border border-line p-3">
          <div className="text-xs font-medium text-ink">{t('schedules.form.typedParams')}</div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {effectiveInputs.map((input) => (
              <Field key={input.name} label={`${input.name}${input.required && input.default === undefined ? ' *' : ''}`}>
                {input.enum !== undefined ? (
                  <Select
                    required={input.required && input.default === undefined}
                    value={typedValues[input.name] ?? ''}
                    onChange={(e) => setTypedValues((prev) => ({ ...prev, [input.name]: e.target.value }))}
                  >
                    <option value="">{t('apps.run.enumEmpty')}</option>
                    {input.enum.map((v) => <option key={String(v)} value={String(v)}>{String(v)}</option>)}
                  </Select>
                ) : (
                  <Input
                    type={input.type === 'number' ? 'number' : 'text'}
                    inputMode={input.type === 'number' ? 'decimal' : undefined}
                    required={input.required && input.default === undefined}
                    value={typedValues[input.name] ?? ''}
                    onChange={(e) => setTypedValues((prev) => ({ ...prev, [input.name]: e.target.value }))}
                  />
                )}
              </Field>
            ))}
          </div>
        </div>
      ) : (
        <div className="col-span-2">
          <Field label={t('schedules.detail.paramsJson')}>
            <Textarea rows={4} className="font-mono text-xs" value={rawParams} onChange={(e) => setRawParams(e.target.value)} />
          </Field>
        </div>
      )}
      <div className="col-span-2">
        <PreflightEditor value={preflightForm} onChange={setPreflightForm} defaultExpanded={Boolean(def.preflight)} />
      </div>
      {localError || updateSchedule.error ? <div className="col-span-2"><ErrorState error={localError ?? updateSchedule.error} /></div> : null}
      <div className="col-span-2 flex justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button type="submit" disabled={updateSchedule.isPending}>{t('common.save')}</Button>
      </div>
    </form>
  );
}

function ScheduleRuntimeEnvSection({ scheduleId }: { scheduleId: string }) {
  const t = useT();
  const queryClient = useQueryClient();
  const binding = useQuery({ queryKey: ['schedule-runtime-env', scheduleId], queryFn: () => api.schedules.getRuntimeEnv(scheduleId) });
  const [draft, setDraft] = useState<TaskRuntimeEnvInput>({});
  const [saved, setSaved] = useState(false);
  const [resetDone, setResetDone] = useState(false);

  useEffect(() => {
    if (binding.data) {
      setDraft({
        ...(binding.data.profileId ? { profileId: binding.data.profileId } : {}),
        ...(binding.data.override ?? {}),
      });
    }
  }, [binding.data]);

  const save = useMutation({
    mutationFn: () => api.schedules.putRuntimeEnv(scheduleId, {
      ...(draft.profileId ? { profileId: draft.profileId } : {}),
      override: draft,
    }),
    onSuccess: () => {
      setSaved(true);
      setResetDone(false);
      void queryClient.invalidateQueries({ queryKey: ['schedule-runtime-env', scheduleId] });
    },
  });

  const reset = useMutation({
    mutationFn: () => api.schedules.deleteRuntimeEnv(scheduleId),
    onSuccess: () => {
      setDraft({});
      setSaved(false);
      setResetDone(true);
      void queryClient.invalidateQueries({ queryKey: ['schedule-runtime-env', scheduleId] });
    },
  });

  const hasOverrides = Boolean(
    binding.data?.profileId ||
    (binding.data?.override && Object.keys(binding.data.override).length > 0)
  );

  return (
    <Section card padded title={t('runtimeEnv.tab')}>
      {binding.isLoading ? <Loading rows={3} /> : binding.error ? <ErrorState error={binding.error} /> : (
        <div className="space-y-4">
          {binding.data?.inherited ? (
            <RuntimeEnvSnapshotSummary
              title={t('runtimeEnv.inheritedFromApp', { app: binding.data.appId ?? 'default' })}
              snapshot={binding.data.inherited}
            />
          ) : null}
          {binding.data?.effective ? (
            <RuntimeEnvSnapshotSummary
              title={t('runtimeEnv.effectivePreview')}
              snapshot={binding.data.effective}
            />
          ) : null}
          {!hasOverrides ? <p className="text-xs text-muted">{t('runtimeEnv.noOverrides')}</p> : null}
          <RuntimeEnvEditor value={draft} onChange={(next) => { setDraft(next); setSaved(false); setResetDone(false); }} />
          {save.error ? <ErrorState error={save.error} /> : reset.error ? <ErrorState error={reset.error} /> : null}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              {hasOverrides ? (
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={reset.isPending}
                  onClick={() => { if (confirm(t('runtimeEnv.resetConfirm'))) reset.mutate(); }}
                >
                  <RotateCcw />{t('runtimeEnv.resetToInherit')}
                </Button>
              ) : null}
            </div>
            <div className="flex items-center gap-3">
              {saved ? <span className="text-xs text-green">{t('runtimeEnv.saved')}</span> : null}
              {resetDone ? <span className="text-xs text-green">{t('runtimeEnv.resetDone')}</span> : null}
              <Button size="sm" disabled={save.isPending} onClick={() => save.mutate()}>
                {t('runtimeEnv.save')}
              </Button>
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}
