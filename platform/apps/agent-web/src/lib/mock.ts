/**
 * Dev-only demo data. Enabled by `?mock=1` (persisted in localStorage, `?mock=0` to leave) or VITE_MOCK=1.
 * Mock mode never calls agent-api; app draft/publish endpoints keep an in-memory state so the
 * create → draft → publish flow is demonstrable. Archive import is unsupported in mock mode.
 */
import type {
  ApiStatsErrorItem, ApiStatsKeyDetailResponse, ApiStatsKeysResponse, ApiStatsOverview, ApiStatsRouteItem,
  AppAsset, AppDetail, AppDraft, AppManifest, AppRelease, AppReleaseDetail, AppReleaseResult, AppRun, AppSummary,
  CatalogModelItem, CatalogProviderItem, ChatRun, Message,
  ScheduleSnapshot, ScheduleTriggerEvent, SessionListItem, TaskStatus, TaskView, TimelineEvent
} from './types';

const KEY = 'sage.agent-web.mock';

function initMock(): boolean {
  if (typeof window === 'undefined') return false;
  const param = new URLSearchParams(window.location.search).get('mock');
  if (param === '1') localStorage.setItem(KEY, '1');
  if (param === '0') localStorage.removeItem(KEY);
  return import.meta.env.VITE_MOCK === '1' || localStorage.getItem(KEY) === '1';
}
const enabled = initMock();
export const isMock = (): boolean => enabled;
export function exitMock(): void { localStorage.removeItem(KEY); window.location.search = ''; }

// ---- deterministic data ----
let seed = 42;
const rnd = () => { seed = (seed * 16807) % 2147483647; return (seed - 1) / 2147483646; };
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)]!;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');
const uuid = () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
const NOW = Date.now();
/** Prebuilt tar.gz (brief.json + notes/readme.md) for artifact archive preview in mock mode. */
const mockArtifactArchiveB64 = 'H4sIACgN5GoC/+3TwQrCMAzG8Zz7FGXeZ6elA99msg4UtkE7QZC9u6WXMe9OZP/fJSEEcsl3DTfflfc4DvI1JnHW5pp8VmMqt/R5XtcnK9rIBh5xakI6Kfv0UloX3bO4aKdmJdiZYZx8PAbftL0v+/ZH+Tfr/Fdp/Uz+t3DQ+QNIPgAAAAAAAAAAAAAAwJ96Axtzxw8AKAAA';
const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

const titles = ['Weekly finance briefing', 'Summarize incident INC-2291', 'Draft release notes v2.4', 'Compare FX moves vs last week', 'Triage support backlog', 'Explain temporal retry policy', 'Refactor schedule binding', 'Market open checklist', 'Postgres migration plan', 'Evaluate provider latency', 'Investigate SSE reconnects', 'Generate onboarding doc'];
const prompts = ['Give me a concise briefing on today\u2019s FX moves and index closes.', 'What changed between release 2.3 and 2.4?', 'Summarize the root cause and follow-ups.', 'List the top 5 risks for the migration.'];
const answers = ['Here is today\u2019s briefing:\n\n• USD/CNY 7.12 (−0.18%)\n• EUR/USD 1.0874 (+0.22%)\n• S&P 500 closed +0.6% led by semis; Hang Seng −0.4%.\n\nNet: risk-on tone in US hours, Asia lagging on property headlines.', 'Release 2.4 adds durable coordinator v2, schedule FOLLOW bindings and run-log pagination. Two breaking changes: the singular /signal route is deprecated and provider selection is now required.', 'Root cause: the artifact store briefly returned 503 during a rolling restart; workers retried without backoff. Follow-ups: add jitter, alert on sage_artifact_store_unavailable_total.'];

export const mockSessions: SessionListItem[] = titles.map((title, i) => {
  const t = NOW - i * 0.55 * DAY - rnd() * 3_600_000;
  return { schemaVersion: '1', sessionId: `session-${uuid()}`, status: 'open', title, preview: pick(prompts), lastMessageRole: rnd() > 0.3 ? 'assistant' : 'user', lastMessageAt: iso(t), createdAt: iso(t - 3_600_000), updatedAt: iso(t) };
});

const runsBySession = new Map<string, ChatRun[]>();
const eventsBySession = new Map<string, TimelineEvent[]>();
const messagesBySession = new Map<string, Message[]>();
const toolPool = ['web-snapshot-reader', 'fx-rates.fetch', 'index-closes.fetch', 'artifact.write', 'search.news', 'calendar.lookup'];
const ev = (s: SessionListItem, runId: string, seq: number, at: number, payload: TimelineEvent['payload']): TimelineEvent => ({ schemaVersion: '1', sessionId: s.sessionId, runId, sequence: seq, occurredAt: iso(at), payload });
mockSessions.forEach((s, si) => {
  const count = si === 0 ? 2 : 1 + Math.floor(rnd() * 5);
  const runs: ChatRun[] = []; const events: TimelineEvent[] = []; const messages: Message[] = []; let seq = 0;
  for (let k = 0; k < count; k++) {
    const live = si === 0 && k === count - 1;
    const start = live ? NOW - 14_000 : new Date(s.createdAt).getTime() + k * 900_000;
    const runId = `run-${uuid()}`; const messageId = `message-${uuid()}`;
    const status = live ? 'active' : si === 0 ? 'succeeded' : rnd() < 0.78 ? 'succeeded' : 'failed';
    const dur = 2_000 + rnd() * 26_000;
    runs.push({ schemaVersion: '1', runId, sessionId: s.sessionId, userMessageId: messageId, attempt: 1, status, startedAt: iso(start), ...(live ? {} : { completedAt: iso(start + dur) }), ...(status === 'failed' ? { error: { code: 'CHAT_AGENT_FAILED', message: 'Upstream provider timed out after 60s', retryable: true } } : {}) });
    const text = si === 0 ? (k === 0 ? prompts[0]! : 'Now compare that with last week and flag anything unusual.') : pick(prompts);
    messages.push({ schemaVersion: '1', messageId, sessionId: s.sessionId, turn: k * 2 + 1, role: 'user', parts: [{ kind: 'text', text }], createdAt: iso(start) });
    events.push(ev(s, runId, ++seq, start, { kind: 'text', text, messageId }));
    events.push(ev(s, runId, ++seq, start, { kind: 'run', status: 'active', attempt: 1 }));
    const nTools = si === 0 ? 3 : Math.floor(rnd() * 4);
    const used = si === 0 ? ['fx-rates.fetch', 'index-closes.fetch', 'artifact.write'] : Array.from({ length: nTools }, () => pick(toolPool));
    used.forEach((toolName, ti) => {
      const t0 = start + 600 + ti * 1800;
      events.push(ev(s, runId, ++seq, t0, { kind: 'tool', toolName, status: 'started' }));
      if (!(live && ti === used.length - 1)) events.push(ev(s, runId, ++seq, t0 + 1200, { kind: 'tool', toolName, status: 'completed', ...(toolName === 'artifact.write' ? { artifact: { artifactId: `art-${hex(6)}`, name: 'briefing.md', mediaType: 'text/markdown', sizeBytes: 4182 } } : {}) }));
    });
    if (!live && (si === 0 || rnd() > 0.6)) events.push(ev(s, runId, ++seq, start + dur - 500, { kind: 'artifact', artifact: { artifactId: `art-${hex(6)}`, name: pick(['briefing.md', 'summary.json', 'risks.csv']), mediaType: 'text/plain', sizeBytes: 900 + Math.floor(rnd() * 8000) } }));
    if (live) events.push(ev(s, runId, ++seq, NOW - 2_000, { kind: 'text', text: 'Week over week, USD/CNY is down 0.4% while EUR/USD gained 1.1%. The S&P 500 is up 1.8%' }));
    else if (status === 'succeeded') events.push(ev(s, runId, ++seq, start + dur, { kind: 'text', text: si === 0 ? answers[0]! : pick(answers) }));
    else events.push(ev(s, runId, ++seq, start + dur, { kind: 'error', error: { code: 'CHAT_AGENT_FAILED', message: 'Upstream provider timed out after 60s', retryable: true } }));
    if (!live) events.push(ev(s, runId, ++seq, start + dur, { kind: 'run', status, attempt: 1 }));
  }
  runsBySession.set(s.sessionId, runs); eventsBySession.set(s.sessionId, events); messagesBySession.set(s.sessionId, messages);
});

const taskTypes = ['finance-brief', 'release-notes', 'incident-summary', 'data-sync'];
const taskDescriptions: Record<string, string> = {
  'finance-brief': 'Daily market FX and index close briefing',
  'release-notes': 'Draft release notes summary for upcoming build',
  'incident-summary': 'Summarize incident timeline and follow-ups',
  'data-sync': 'Incremental workspace dataset synchronization',
};
const statusWeights: [TaskStatus, number][] = [['succeeded', 0.55], ['running', 0.14], ['failed', 0.12], ['paused', 0.07], ['cancelled', 0.07], ['effect_unknown', 0.05]];
const weighted = (): TaskStatus => { let r = rnd(); for (const [s, w] of statusWeights) { if ((r -= w) <= 0) return s; } return 'succeeded'; };
export const mockTasks: TaskView[] = Array.from({ length: 46 }, (_, i) => {
  const t = NOW - rnd() * 13 * DAY;
  const taskType = pick(taskTypes);
  const desc = taskDescriptions[taskType];
  const status = weighted();
  const terminal = status === 'succeeded' || status === 'failed' || status === 'cancelled';
  const durationMs = Math.round((15 + rnd() * 260) * 1000);
  const startedMs = terminal ? t - durationMs : NOW - Math.round((5 + rnd() * 120) * 1000);
  const createdMs = startedMs - 100;
  return {
    schemaVersion: '1', taskId: `task-${taskType}-${(4120 - i).toString()}`, taskType,
    ...(desc ? { description: desc } : {}),
    workflowId: `wf-${hex(10)}`, targetId: pick(['worker-a', 'worker-b', 'worker-gpu']),
    attempt: rnd() > 0.8 ? 2 : 1, status, revision: Math.floor(rnd() * 9),
    projectionSource: 'writer', projectionFreshness: 'fresh', lifecyclePath: 'DURABLE_COORDINATOR_V2',
    createdAt: iso(createdMs), startedAt: iso(startedMs),
    ...(terminal ? { completedAt: iso(t), durationMs } : {}),
    projectionUpdatedAt: iso(t), historyObservedAt: iso(t + 2000), sessionId: pick(mockSessions).sessionId
  };
}).sort((a, b) => String(b.projectionUpdatedAt).localeCompare(String(a.projectionUpdatedAt)));

{
  const s0 = mockSessions[0]!; const evs = eventsBySession.get(s0.sessionId)!; const first = evs[0]!; const t = mockTasks.find((x) => x.taskType === 'finance-brief') ?? mockTasks[0]!;
  const runEnd = evs.findIndex((e) => e.runId === first.runId && e.payload.kind === 'run' && e.payload.status !== 'active');
  evs.splice(runEnd, 0, { ...first, sequence: 0, occurredAt: first.occurredAt, payload: { kind: 'task', taskId: t.taskId, title: 'Schedule daily FX briefing', status: 'promoted', promotionMode: 'explicit' } });
  evs.forEach((e, i) => { e.sequence = i + 1; });
}

const def = (
  scheduleId: string,
  displayName: string,
  trigger: ScheduleSnapshot['definition']['trigger'],
  task: string,
  extra?: Partial<ScheduleSnapshot['definition']>
): ScheduleSnapshot['definition'] => ({
  schemaVersion: '1', scheduleId, tenantId: 'tenant-local', displayName, trigger, overlapPolicy: 'SKIP', misfirePolicy: 'CATCH_UP_ONE', releaseBinding: { strategy: 'FOLLOW' },
  targetConstraints: { allowedEnvironments: ['local'] }, budget: { limits: [{ dimension: 'runs', limit: 48 }] }, invocation: { task },
  ...extra
});
export const mockSchedules: ScheduleSnapshot[] = [
  {
    schemaVersion: '1',
    definition: def(
      'finance.morning',
      'Morning finance brief',
      { kind: 'cron', expression: '30 8 * * 1-5', timezone: 'Asia/Shanghai' },
      'market-brief',
      {
        invocation: { task: 'market-brief', params: { region: 'asia' } },
        preflight: {
          kind: 'http-json',
          url: '{{env:MARKET_API_URL}}/api/market/global',
          method: 'GET',
          headers: { Authorization: 'Bearer {{vault:demo_webhook_token}}' },
          timeoutMs: 5000,
          jsonPath: 'markets.CN.day_type',
          equals: 'trading',
          onError: 'run'
        }
      }
    ),
    revision: 4, state: 'ACTIVE', appId: 'finance-briefing', managedByApp: true,
    contentDigest: `sha256:${hex(64)}`, createdAtMs: NOW - 20 * DAY, updatedAtMs: NOW - 2 * DAY, nextFireAtMs: NOW + 9 * 3_600_000
  },
  {
    schemaVersion: '1',
    definition: def('release.notes', 'Release notes digest', { kind: 'cron', expression: '0 18 * * 5', timezone: 'Asia/Shanghai' }, 'release-notes'),
    revision: 2, state: 'ACTIVE', appId: 'release-notes', managedByApp: false,
    contentDigest: `sha256:${hex(64)}`, createdAtMs: NOW - 12 * DAY, updatedAtMs: NOW - 5 * DAY, nextFireAtMs: NOW + 2 * DAY
  },
  {
    schemaVersion: '1',
    definition: def('sync.hourly', 'Hourly data sync', { kind: 'interval', everyMs: 3_600_000 }, 'data-sync'),
    revision: 7, state: 'ACTIVE', appId: 'data-sync', managedByApp: false,
    contentDigest: `sha256:${hex(64)}`, createdAtMs: NOW - 30 * DAY, updatedAtMs: NOW - DAY, nextFireAtMs: NOW + 1_200_000
  },
  {
    schemaVersion: '1',
    definition: def('incident.weekly', 'Weekly incident review', { kind: 'cron', expression: '0 10 * * 1', timezone: 'UTC' }, 'incident-summary'),
    revision: 1, state: 'PAUSED', appId: 'incident-summary', managedByApp: false,
    contentDigest: `sha256:${hex(64)}`, createdAtMs: NOW - 8 * DAY, updatedAtMs: NOW - 3 * DAY
  }
];
export const mockTriggers: Record<string, ScheduleTriggerEvent[]> = Object.fromEntries(mockSchedules.map((s) => [s.definition.scheduleId, Array.from({ length: 28 }, (_, i) => {
  const r = rnd();
  return { scheduleId: s.definition.scheduleId, occurrenceId: `occ-${hex(8)}`, kind: r < 0.8 ? 'SUCCEEDED' : r < 0.9 ? 'FAILED' : r < 0.96 ? 'SKIPPED' : 'MISSED', occurredAtMs: NOW - i * (s.definition.trigger.kind === 'interval' ? 0.45 : 0.5) * DAY - rnd() * 3_600_000, taskId: pick(mockTasks).taskId } as ScheduleTriggerEvent;
})]));

// ---- apps ----
const stableHex = (text: string, length: number): string => {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  let out = '';
  let x = h >>> 0;
  while (out.length < length) {
    x = (Math.imul(x ^ (x >>> 13), 1274126177) >>> 0);
    out += x.toString(16).padStart(8, '0');
  }
  return out.slice(0, length);
};
const sha = (text: string) => `sha256:${stableHex(text, 64)}`;

const releaseVersions: Record<string, readonly string[]> = {
  'finance-briefing': ['2.0.0', '1.5.0', '1.4.0'],
  'release-notes': ['1.4.2', '1.4.1', '1.3.0', '1.2.0', '1.0.0'],
  'incident-summary': ['0.9.0', '0.8.0'],
  'data-sync': ['0.1.0']
};

const manifestFor = (appId: string, version: string): AppManifest => ({
  id: appId,
  version,
  description: 'Daily cross-market briefing generated from FX and index data sources.',
  entry: 'prompts/system.md',
  modelRoute: { provider: 'minimax-cn', model: 'MiniMax-M3' },
  budgets: { maxTokens: 120_000, maxTurns: 12, maxToolCalls: 24 },
  skillRefs: ['skill://finance-brief/v1'],
  capabilityRefs: ['capability://web-snapshot-reader/v1'],
  inputs: [
    { name: 'focus', type: 'string', required: false, default: 'global markets' },
    { name: 'days', type: 'number', required: false, default: 7 },
    { name: 'region', type: 'string', required: false, enum: ['us', 'eu', 'asia'] }
  ],
  dataSources: [{ name: 'fx-rates', url: 'https://api.frankfurter.dev/v1/latest' }],
  tasks: appId === 'finance-briefing'
    ? [
        {
          name: 'market-brief',
          description: 'Pre-market Asia FX & index decision brief on CN trading days.',
          entry: 'prompts/market-brief.md',
          references: ['references/brief-writing-guide.md', 'references/market-schema.md'],
          inputs: [{ name: 'region', type: 'string', required: false, enum: ['us', 'eu', 'asia'], default: 'asia' }],
          budgets: { maxTokens: 150_000, maxTurns: 14, maxToolCalls: 20 },
          defaultSchedule: {
            scheduleId: 'finance.morning',
            displayName: 'Morning finance brief',
            enabled: true,
            trigger: { kind: 'cron', expression: '30 8 * * 1-5', timezone: 'Asia/Shanghai' },
            overlapPolicy: 'SKIP',
            misfirePolicy: 'CATCH_UP_ONE',
            budgetRunsPerDay: 48,
            params: { region: 'asia' },
            preflight: {
              kind: 'http-json',
              url: '{{env:MARKET_API_URL}}/api/market/global',
              method: 'GET',
              headers: { Authorization: 'Bearer {{vault:demo_webhook_token}}' },
              timeoutMs: 5000,
              jsonPath: 'markets.CN.day_type',
              equals: 'trading',
              onError: 'run'
            }
          }
        },
        {
          name: 'close-review',
          description: 'Post-close portfolio and risk checklist review.',
          entry: 'prompts/close-review.md',
          references: ['references/brief-writing-guide.md'],
          inputs: [{ name: 'lookback_days', type: 'number', required: false, default: 5 }],
          budgets: { maxTokens: 200_000, maxTurns: 18, maxToolCalls: 32 },
          defaultSchedule: {
            scheduleId: 'finance.close-review',
            displayName: 'Post-close review',
            enabled: true,
            trigger: { kind: 'cron', expression: '15 16 * * 1-5', timezone: 'Asia/Shanghai' },
            overlapPolicy: 'SKIP',
            misfirePolicy: 'SKIP',
            budgetRunsPerDay: 12,
            params: { lookback_days: 5 }
          }
        }
      ]
    : [{ name: appId, entry: 'prompts/system.md' }]
});

const sourceFilesFor = (appId: string, version: string): Record<string, string> => ({
  'app.yaml': [
    `id: ${appId}`,
    `version: ${version}`,
    'description: Daily cross-market briefing generated from FX and index data sources.',
    'entry: prompts/system.md',
    'model:',
    '  provider: minimax-cn',
    '  model: MiniMax-M3',
    'tasks:',
    `  - name: ${appId}`,
    '    entry: prompts/system.md'
  ].join('\n') + '\n',
  'prompts/system.md': `You are the ${appId} agent. Produce a concise, sourced briefing.\n`,
  'references/brief-writing-guide.md': '# Brief writing guide\n\nLead with the conclusion, then evidence.\n'
});

const assetsFor = (appId: string): AppAsset[] => [
  { relativePath: 'prompts/system.md', kind: 'prompt', digest: sha(`prompt:${appId}`), bytes: 2306, preview: 'You are a finance analyst…' },
  { relativePath: 'app.yaml', kind: 'manifest', digest: sha(`manifest:${appId}`), bytes: 412 }
];

const releasesFor = (appId: string, latestVersion?: string): AppRelease[] => {
  const versions = releaseVersions[appId] ?? (latestVersion === undefined ? ['0.1.0'] : [latestVersion]);
  return versions.map((version, i) => ({
    packageVersion: version,
    releaseRef: `release://${appId}-${stableHex(`${appId}@${version}`, 12)}`,
    releaseId: sha(`${appId}@${version}`),
    contentDigest: sha(`content:${appId}@${version}`),
    lockDigest: sha(`lock:${appId}@${version}`),
    compilerBuild: 'mock-compiler/1.0.0',
    createdAt: iso(NOW - (i * 6 + 1) * DAY),
    sourceFilesDigest: sha(`source:${appId}@${version}`),
    ...(i === 0 ? { manifest: manifestFor(appId, version) } : {})
  }));
};

export const mockApps: AppSummary[] = [
  { appId: 'finance-briefing', status: 'active', draftRevision: 0, draftDigest: '', releaseCount: 3, latestVersion: '2.0.0', hasUnpublishedChanges: false, createdAt: iso(NOW - 30 * DAY), updatedAt: iso(NOW - 3 * DAY) },
  { appId: 'release-notes', status: 'active', draftRevision: 0, draftDigest: '', releaseCount: 5, latestVersion: '1.4.2', hasUnpublishedChanges: false, createdAt: iso(NOW - 25 * DAY), updatedAt: iso(NOW - DAY) },
  { appId: 'incident-summary', status: 'active', draftRevision: 0, draftDigest: '', releaseCount: 2, latestVersion: '0.9.0', hasUnpublishedChanges: false, createdAt: iso(NOW - 9 * DAY), updatedAt: iso(NOW - 4 * DAY) },
  { appId: 'data-sync', status: 'disabled', draftRevision: 0, draftDigest: '', releaseCount: 1, latestVersion: '0.1.0', hasUnpublishedChanges: false, createdAt: iso(NOW - 6 * DAY), updatedAt: iso(NOW - 6 * DAY) }
];

const mockReleases = new Map<string, AppRelease[]>(mockApps.map((app) => [app.appId, releasesFor(app.appId, app.latestVersion)]));
const mockDrafts = new Map<string, AppDraft>();

for (const [index, app] of mockApps.entries()) {
  const latest = mockReleases.get(app.appId)?.[0];
  const files = sourceFilesFor(app.appId, latest?.packageVersion ?? '0.1.0');
  const draft: AppDraft = {
    schemaVersion: 'AppDraft.v1', appId: app.appId, revision: index + 1,
    digest: latest?.sourceFilesDigest ?? sha(`source:${app.appId}@0.1.0`), files, updatedAt: app.updatedAt
  };
  mockDrafts.set(app.appId, draft);
  app.draftRevision = draft.revision;
  app.draftDigest = draft.digest;
}

const appSummaryOf = (appId: string): AppSummary | undefined => mockApps.find((app) => app.appId === appId);
const draftOf = (appId: string): AppDraft | undefined => mockDrafts.get(appId);
const releasesOf = (appId: string): AppRelease[] => mockReleases.get(appId) ?? [];

function refreshSummary(appId: string): void {
  const app = appSummaryOf(appId);
  const draft = draftOf(appId);
  if (app === undefined || draft === undefined) return;
  const releases = releasesOf(appId);
  const latest = releases[0];
  app.draftRevision = draft.revision;
  app.draftDigest = draft.digest;
  app.releaseCount = releases.length;
  if (latest === undefined) delete app.latestVersion; else app.latestVersion = latest.packageVersion;
  app.hasUnpublishedChanges = Object.keys(draft.files).length > 0 && latest?.sourceFilesDigest !== draft.digest;
  app.updatedAt = draft.updatedAt;
}

const appDetailFor = (appId: string): AppDetail | undefined => {
  const summary = appSummaryOf(appId);
  if (summary === undefined) return undefined;
  const releases = releasesOf(appId);
  const latest = releases[0];
  return {
    ...summary,
    ...(latest?.manifest === undefined ? {} : { manifest: latest.manifest }),
    ...(releases.length === 0 ? {} : { assets: assetsFor(appId) }),
    releases
  };
};

const provenanceFor = (appId: string, release: AppRelease) => ({
  compilerRef: 'build://compiler/mock',
  compilerDigest: sha('compiler:mock'),
  compilerBuild: release.compilerBuild,
  sourceDigest: release.sourceFilesDigest ?? sha(`source:${appId}@${release.packageVersion}`),
  lockDigest: release.lockDigest,
  sbomDigest: sha(`sbom:${release.releaseId}`),
  provenanceDigest: sha(`provenance:${release.releaseId}`),
  policyDigest: sha(`policy:${release.releaseId}`),
  signatureDigest: sha(`signature:${release.releaseId}`)
});

const releaseDetailFor = (appId: string, releaseId: string): AppReleaseDetail | undefined => {
  const release = releasesOf(appId).find((entry) => entry.releaseId === releaseId);
  if (release === undefined) return undefined;
  return {
    schemaVersion: 'AppReleaseDetail.v1', appId, ...release,
    provenance: provenanceFor(appId, release),
    assets: assetsFor(appId)
  };
};

const versionOf = (files: Record<string, string>): string => {
  const match = /^version:\s*['"]?([^'"\s]+)['"]?\s*$/m.exec(files['app.yaml'] ?? '');
  return match?.[1] ?? '0.1.0';
};

const taskTypeForApp: Record<string, string> = {
  'finance-briefing': 'finance-brief',
  'release-notes': 'release-notes',
  'incident-summary': 'incident-summary',
  'data-sync': 'data-sync'
};

export const mockAppRuns: Record<string, AppRun[]> = Object.fromEntries(mockApps.map((app) => {
  const releases = releasesFor(app.appId, app.latestVersion);
  const tasks = mockTasks.filter((task) => task.taskType === taskTypeForApp[app.appId]).slice(0, 5);
  const appTaskNames = app.appId === 'finance-briefing' ? ['market-brief', 'close-review'] : [app.appId];
  const appSched = mockSchedules.find((s) => s.appId === app.appId);
  const runs: AppRun[] = tasks.map((task, i) => {
    const release = releases[i % releases.length]!;
    const at = String(task.projectionUpdatedAt ?? iso(NOW - i * DAY));
    const isSchedule = i % 3 === 2;
    return {
      taskId: task.taskId,
      releaseId: release.releaseId,
      releaseVersion: release.packageVersion,
      taskName: appTaskNames[i % appTaskNames.length]!,
      ...(isSchedule && appSched ? { scheduleId: appSched.definition.scheduleId } : {}),
      source: isSchedule ? 'schedule' : 'manual',
      status: task.status,
      ...(task.projectionFreshness === undefined ? {} : { freshness: String(task.projectionFreshness) }),
      ...(task.status === 'failed' ? { failureCode: 'MODEL_PROVIDER_TIMEOUT' } : {}),
      createdAt: at,
      updatedAt: at
    };
  });
  runs.push({
    taskId: `pkg-${stableHex(`${app.appId}:pending`, 12)}`,
    releaseId: releases[0]!.releaseId,
    releaseVersion: releases[0]!.packageVersion,
    taskName: appTaskNames[0]!,
    source: 'manual',
    status: 'pending',
    createdAt: iso(NOW - 2 * 3_600_000)
  });
  return [app.appId, runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt))];
}));

const providers = [
  { id: 'conn-openai', name: 'openai-prod', providerName: 'OpenAI', source: 'user', adapterKind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', modelId: 'gpt-4o-mini', models: ['gpt-4o-mini', 'gpt-5.4', 'gpt-5.4-mini'], enabled: true, credentialPresent: true, createdAt: iso(NOW - 30 * DAY), updatedAt: iso(NOW - 2 * DAY) },
  { id: 'conn-anthropic', name: 'anthropic', providerName: 'Anthropic', source: 'user', adapterKind: 'anthropic', baseUrl: 'https://api.anthropic.com', modelId: 'claude-sonnet', models: ['claude-sonnet', 'claude-haiku-4-5'], enabled: true, credentialPresent: true, createdAt: iso(NOW - 20 * DAY), updatedAt: iso(NOW - 6 * DAY) },
  { id: 'conn-env', name: 'minimax-cn', source: 'deployment-env', adapterKind: 'openai-compatible', baseUrl: 'https://api.minimax.chat/v1', modelId: 'MiniMax-M3', models: ['MiniMax-M3'], enabled: true, credentialPresent: true, createdAt: iso(NOW - 40 * DAY), updatedAt: iso(NOW - 40 * DAY) }
];

// models.dev snapshot stand-in for the Add-connection provider/model pickers.
const catalogProviders: CatalogProviderItem[] = [
  { providerId: 'openai', name: 'OpenAI', npm: '@ai-sdk/openai' },
  { providerId: 'anthropic', name: 'Anthropic', npm: '@ai-sdk/anthropic' },
  { providerId: 'openrouter', name: 'OpenRouter', api: 'https://openrouter.ai/api/v1', npm: '@openrouter/ai-sdk-provider' },
  { providerId: 'deepseek', name: 'DeepSeek', api: 'https://api.deepseek.com', npm: '@ai-sdk/openai-compatible' },
  { providerId: 'minimax-cn', name: 'MiniMax (minimax.cn)', api: 'https://api.minimax.cn/anthropic/v1', npm: '@ai-sdk/anthropic' },
  { providerId: 'zhipuai', name: 'Zhipu AI', api: 'https://open.bigmodel.cn/api/paas/v4', npm: '@ai-sdk/openai-compatible' }
];
const catalogModels: CatalogModelItem[] = [
  { modelId: 'gpt-5.4', providerId: 'openai', name: 'GPT-5.4', status: 'active', capabilities: ['input:text', 'output:text', 'tool_call'], releaseDate: '2026-03-05' },
  { modelId: 'gpt-5.4-mini', providerId: 'openai', name: 'GPT-5.4 mini', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2026-03-05' },
  { modelId: 'gpt-4o-mini', providerId: 'openai', name: 'GPT-4o mini', status: 'deprecated', capabilities: ['input:text', 'output:text'], releaseDate: '2024-07-18' },
  { modelId: 'claude-opus-4-5', providerId: 'anthropic', name: 'Claude Opus 4.5 (latest)', status: 'active', capabilities: ['input:text', 'output:text', 'tool_call'], releaseDate: '2025-11-24' },
  { modelId: 'claude-haiku-4-5', providerId: 'anthropic', name: 'Claude Haiku 4.5 (latest)', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2025-10-15' },
  { modelId: 'anthropic/claude-opus-4-5', providerId: 'openrouter', name: 'Claude Opus 4.5', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2025-11-24', effectiveBaseUrl: 'https://openrouter.ai/api/v1' },
  { modelId: 'deepseek/deepseek-chat', providerId: 'openrouter', name: 'DeepSeek V3', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2025-12-01', effectiveBaseUrl: 'https://openrouter.ai/api/v1' },
  { modelId: 'deepseek-chat', providerId: 'deepseek', name: 'DeepSeek Chat', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2025-09-29' },
  { modelId: 'deepseek-reasoner', providerId: 'deepseek', name: 'DeepSeek Reasoner', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2025-09-29' },
  { modelId: 'MiniMax-M3', providerId: 'minimax-cn', name: 'MiniMax M3', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2026-01-10', effectiveBaseUrl: 'https://api.minimax.cn/anthropic/v1' },
  { modelId: 'MiniMax-M2.1', providerId: 'minimax-cn', name: 'MiniMax M2.1', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2025-11-20', effectiveBaseUrl: 'https://api.minimax.cn/anthropic/v1' },
  { modelId: 'glm-5', providerId: 'zhipuai', name: 'GLM-5', status: 'active', capabilities: ['input:text', 'output:text'], releaseDate: '2026-01-15' },
  { modelId: 'glm-4.6', providerId: 'zhipuai', name: 'GLM-4.6', status: 'deprecated', capabilities: ['input:text', 'output:text'], releaseDate: '2025-10-30' }
];

type MockQuery = Record<string, string | number | boolean | undefined>;
const catalogFilter = <T extends { name: string }>(query: MockQuery, items: readonly T[], text: (item: T) => string, limit: number) => {
  const q = String(query.q ?? '').trim().toLowerCase();
  const matching = items.filter((item) => !q || text(item).toLowerCase().includes(q));
  return { matching, items: matching.slice(0, limit), truncated: matching.length > limit };
};
const limitOf = (query: MockQuery, fallback: number) => Math.min(Math.max(Number(query.limit ?? fallback) || fallback, 1), 100);

/** Local HTTP-shaped failure so `api.ts` can surface the same ApiError shape as agent-api. */
export class MockHttpError {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly message: string,
    readonly details?: Readonly<Record<string, unknown>>
  ) {}
}

function mockRead(path: string, query: MockQuery): unknown {
  const p = path.split('?')[0]!;
  const m = (re: RegExp) => p.match(re);
  if (p === '/livez') return { status: 'alive' };
  if (p === '/readyz') return { status: 'ready', mode: 'mock' };
  if (p === '/v1/chat/sessions') return { schemaVersion: '1', items: mockSessions, nextCursor: null };
  let r = m(/^\/v1\/chat\/sessions\/([^/]+)\/events$/); if (r) return { events: eventsBySession.get(decodeURIComponent(r[1]!)) ?? [] };
  r = m(/^\/v1\/chat\/sessions\/([^/]+)$/); if (r) {
    const id = decodeURIComponent(r[1]!); const s = mockSessions.find((x) => x.sessionId === id);
    return s ? { session: s, messages: messagesBySession.get(id) ?? [], runs: runsBySession.get(id) ?? [], summaries: [] } : undefined;
  }
  if (p === '/v1/tasks') return { tasks: mockTasks };
  r = m(/^\/v1\/tasks\/([^/]+)\/events$/); if (r) {
    const t = mockTasks.find((x) => x.taskId === decodeURIComponent(r![1]!)); const base = new Date(String(t?.projectionUpdatedAt ?? iso(NOW))).getTime() - 600_000;
    return { events: ['task.created', 'task.routed', 'attempt.started', 'checkpoint.saved', 'tool.completed', `task.${t?.status ?? 'succeeded'}`].map((type, i) => ({ eventId: `evt-${i}`, type, occurredAt: iso(base + i * 95_000) })) };
  }
  r = m(/^\/v1\/tasks\/([^/]+)\/run-logs$/); if (r) return { attempts: [{ runId: 'run-1', attemptId: 'attempt-1' }], selected: { runId: 'run-1', attemptId: 'attempt-1' }, events: ['agent.started', 'model.request', 'model.response', 'tool.call', 'tool.result', 'agent.completed'].map((type, i) => ({ eventId: `rl-${i}`, runId: 'run-1', attemptId: 'attempt-1', sequence: i + 1, type, payload: { tokens: 120 + i * 37 } })) };
  r = m(/^\/v1\/tasks\/([^/]+)\/artifacts$/); if (r) return {
    artifacts: [
      { artifactId: 'art-1', name: 'briefing.md', mediaType: 'text/markdown', sizeBytes: 4182, role: 'file' },
      { artifactId: 'art-2', name: 'output.json', mediaType: 'application/json', sizeBytes: 912, role: 'file' }
    ],
    bundle: { artifactId: 'art-pkg', name: 'output.tar.gz', mediaType: 'application/gzip', sizeBytes: 2048, role: 'bundle' }
  };
  r = m(/^\/v1\/tasks\/([^/]+)\/artifacts\/([^/]+)$/); if (r) {
    const id = r[2]!;
    if (id === 'art-pkg') return { artifactId: id, name: 'output.tar.gz', mediaType: 'application/gzip', encoding: 'base64', content: mockArtifactArchiveB64 };
    if (id === 'art-2') return { artifactId: id, name: 'output.json', mediaType: 'application/json', content: '{\n  "ok": true\n}\n', encoding: 'utf8' };
    return { artifactId: id, name: 'briefing.md', mediaType: 'text/markdown', content: '# Morning brief\n\nUSD/CNY 7.12 …', encoding: 'utf8' };
  }
  r = m(/^\/v1\/tasks\/([^/]+)$/); if (r) return mockTasks.find((x) => x.taskId === decodeURIComponent(r![1]!));
  r = m(/^\/v1\/apps\/([^/]+)\/runs$/); if (r) {
    const appId = decodeURIComponent(r[1]!);
    if (appSummaryOf(appId) === undefined) return undefined;
    let filtered = mockAppRuns[appId] ?? [];
    if (typeof query.releaseId === 'string' && query.releaseId) filtered = filtered.filter((run) => run.releaseId === query.releaseId);
    if (typeof query.task === 'string' && query.task) filtered = filtered.filter((run) => run.taskName === query.task);
    if (typeof query.scheduleId === 'string' && query.scheduleId) filtered = filtered.filter((run) => run.scheduleId === query.scheduleId);
    if (typeof query.source === 'string' && query.source) filtered = filtered.filter((run) => run.source === query.source);
    const limit = Number(query.limit ?? 50);
    return { schemaVersion: 'AppRunList.v1', appId, runs: Number.isFinite(limit) && limit > 0 ? filtered.slice(0, limit) : filtered };
  }
  r = m(/^\/v1\/apps\/([^/]+)\/schedules$/); if (r) {
    const appId = decodeURIComponent(r[1]!);
    if (appSummaryOf(appId) === undefined) return undefined;
    const schedules = mockSchedules
      .filter((s) => s.state !== 'DELETED' && s.appId === appId)
      .map((s) => {
        const latestTrigger = (mockTriggers[s.definition.scheduleId] ?? [])[0];
        return { ...s, ...(latestTrigger ? { latestTrigger } : {}) };
      });
    return { schemaVersion: 'AppScheduleListResult.v1', appId, schedules };
  }
  r = m(/^\/v1\/apps\/([^/]+)\/runtime-env$/); if (r) {
    const appId = decodeURIComponent(r[1]!);
    return {
      tenantId: 'tenant-local',
      appId,
      profileId: 'ops-default',
      override: { envVars: { MARKET_API_URL: 'https://market.example.invalid' }, vaultSecretNames: ['demo_webhook_token'] },
      updatedAt: iso(NOW - DAY)
    };
  }
  r = m(/^\/v1\/apps\/([^/]+)\/runs\/([^/]+)$/); if (r) {
    const appId = decodeURIComponent(r[1]!);
    const taskId = decodeURIComponent(r[2]!);
    const run = (mockAppRuns[appId] ?? []).find((entry) => entry.taskId === taskId);
    return run === undefined ? undefined : { schemaVersion: 'AppRunDetail.v1', appId, run };
  }
  r = m(/^\/v1\/apps\/([^/]+)\/draft$/); if (r) {
    const appId = decodeURIComponent(r[1]!);
    return appSummaryOf(appId) === undefined ? undefined : draftOf(appId);
  }
  r = m(/^\/v1\/apps\/([^/]+)\/releases$/); if (r) {
    const appId = decodeURIComponent(r[1]!);
    if (appSummaryOf(appId) === undefined) return undefined;
    return { schemaVersion: 'AppReleaseList.v1', appId, releases: releasesOf(appId) };
  }
  r = m(/^\/v1\/apps\/([^/]+)\/releases\/([^/]+)$/); if (r) {
    return releaseDetailFor(decodeURIComponent(r[1]!), decodeURIComponent(r[2]!));
  }
  if (p === '/v1/apps') return { schemaVersion: 'AppList.v1', apps: mockApps };
  r = m(/^\/v1\/apps\/([^/]+)$/); if (r) return appDetailFor(decodeURIComponent(r[1]!));
  if (p === '/v1/schedules') {
    let filtered = mockSchedules.filter((s) => s.state !== 'DELETED');
    if (typeof query.appId === 'string' && query.appId) filtered = filtered.filter((s) => s.appId === query.appId);
    if (typeof query.task === 'string' && query.task) filtered = filtered.filter((s) => s.definition.invocation.task === query.task);
    if (typeof query.state === 'string' && query.state) filtered = filtered.filter((s) => s.state === query.state);
    return { schemaVersion: 'ScheduleListResult.v1', schedules: filtered };
  }
  r = m(/^\/v1\/schedules\/([^/]+)\/runtime-env$/); if (r) {
    const scheduleId = decodeURIComponent(r[1]!);
    const sched = mockSchedules.find((s) => s.definition.scheduleId === scheduleId);
    const inherited = {
      schemaVersion: 'RuntimeEnvSnapshot.v1',
      profileId: 'ops-default',
      harness: { kind: 'native' as const },
      provider: { connectionId: 'conn-openai', modelId: 'gpt-4o-mini' },
      skillSlugs: ['finance-brief'],
      mcpServerIds: [],
      vaultSecretNames: ['demo_webhook_token'],
      notify: { channelIds: [], onEvents: ['failed'], enableAgentTool: false, maxAgentAlerts: 5 },
      capabilities: ['capability://web-snapshot-reader/v1'],
      envVars: { MARKET_API_URL: 'https://market.example.invalid' },
      executionPolicy: { permissionMode: 'readonly' as const, maxTurns: 12 }
    };
    return {
      tenantId: 'tenant-local',
      scheduleId,
      ...(sched?.appId ? { appId: sched.appId } : {}),
      override: {},
      inherited,
      effective: inherited,
      updatedAt: null
    };
  }
  r = m(/^\/v1\/schedules\/([^/]+)\/triggers$/); if (r) return { schemaVersion: 'ScheduleTriggerHistory.v1', scheduleId: r[1], events: mockTriggers[decodeURIComponent(r[1]!)] ?? [] };
  r = m(/^\/v1\/schedules\/([^/]+)$/); if (r) return mockSchedules.find((s) => s.definition.scheduleId === decodeURIComponent(r![1]!));
  if (p === '/v1/api-stats/overview') return mockApiStatsOverview();
  if (p === '/v1/api-stats/routes') return { items: mockApiStatsRoutes(String(query.sort ?? 'count')) };
  if (p === '/v1/api-stats/errors') return { items: mockApiStatsErrors() };
  if (p === '/v1/api-stats/api-keys') return mockApiStatsKeys();
  r = m(/^\/v1\/api-stats\/api-keys\/([^/]+)$/); if (r) return mockApiStatsKeyDetail(decodeURIComponent(r[1]!));
  if (p === '/v1/vault/secrets') return { items: [{ name: 'demo_webhook_token', description: 'Demo webhook secret', tags: ['notify'], secretPresent: true, keyVersion: 0, createdAt: iso(NOW - 3 * DAY), updatedAt: iso(NOW - DAY) }] };
  if (p === '/v1/runtime-profiles') return { items: [{ id: 'ops-default', name: 'Ops Default', description: 'Standard ops profile', isDefault: true, config: { harness: { kind: 'native' }, executionPolicy: { permissionMode: 'readonly', maxTurns: 8 } }, createdAt: iso(NOW - 2 * DAY), updatedAt: iso(NOW - DAY) }] };
  if (p === '/v1/provider-connections') return { schemaVersion: 'ProviderConnections.v1', connections: providers };
  if (p === '/v1/run-agent/settings') return {
    schemaVersion: 'RunAgentSettings.v2',
    unset: false,
    providerConnectionId: 'conn-openai',
    harnixSettings: {
      version: 1,
      defaultKind: 'native',
      native: { providerInstanceId: 'conn-openai', model: 'gpt-4o-mini', maxTurns: 8, maxToolCalls: 32, maxToolCallsPerTurn: 4, timeoutMs: 180_000, includeUsage: true, permissionMode: 'readonly' },
      pi: { providerInstanceId: 'conn-openai', model: 'gpt-4o-mini', reasoning: false, contextWindow: 128_000, maxTokens: 4_096, maxTurns: 8, maxToolCalls: 32, maxToolCallsPerTurn: 4, timeoutMs: 180_000, permissionMode: 'readonly' },
      acp: { defaultAgentId: '', maxConcurrentSessions: 4, defaults: { readonlyOnly: true, onUnavailable: 'error' }, agents: {} }
    },
    acpAgentsStatus: [],
    updatedAt: iso(NOW - 2 * DAY),
    updatedBy: 'principal://demo',
    providers: providers.map((x) => ({ id: x.id, name: x.name, modelId: x.modelId, models: x.models, available: true }))
  };
  if (p === '/v1/harness/descriptors') return {
    descriptors: [
      { id: 'native', name: 'Native Harness', summary: 'Built-in fetch + SSE loop', requiresProvider: true, capabilities: ['streaming', 'tools'] },
      { id: 'pi', name: 'Pi Harness', summary: '@harnix/pi adapter', requiresProvider: true, capabilities: ['streaming', 'thinking', 'tools'] },
      { id: 'acp', name: 'ACP Agent', summary: 'External stdio JSON-RPC ACP agent', requiresProvider: false, capabilities: ['streaming', 'tools', 'plan'] }
    ]
  };
  if (p === '/v1/provider-catalog/status') return { source: 'models-dev', availability: 'available', projection: 'ready', providerCount: catalogProviders.length, modelCount: catalogModels.length, lastSuccessAt: iso(NOW - 6 * 3_600_000), nextSyncAt: iso(NOW + 18 * 3_600_000) };
  if (p === '/v1/provider-catalog/providers') {
    const { items, truncated } = catalogFilter(query, catalogProviders, (item) => `${item.name}\n${item.providerId}`, limitOf(query, 50));
    return { schemaVersion: '1', snapshotId: 'mock-snapshot-models-dev', activeSince: iso(NOW - 8 * DAY), stale: false, items, ...(truncated ? { nextCursor: 'mock-next' } : {}) };
  }
  if (p === '/v1/provider-catalog/models') {
    const providerId = String(query.providerId ?? '');
    const status = String(query.status ?? 'active');
    const scoped = catalogModels.filter((item) => (providerId === '' || item.providerId === providerId) && (status === 'all' || item.status === status));
    const { items, truncated } = catalogFilter(query, scoped, (item) => `${item.name}\n${item.modelId}`, limitOf(query, 50));
    return { schemaVersion: '1', snapshotId: 'mock-snapshot-models-dev', activeSince: iso(NOW - 8 * DAY), stale: false, items, ...(truncated ? { nextCursor: 'mock-next' } : {}) };
  }
  return undefined;
}

function createMockApp(body: unknown): AppSummary {
  const input = body as { appId?: string; name?: string; description?: string } | undefined;
  if (input?.appId === undefined || input.appId === '') throw new MockHttpError(400, 'APP_INVALID', 'appId is required');
  if (appSummaryOf(input.appId) !== undefined) throw new MockHttpError(409, 'APP_ALREADY_EXISTS', 'An app with this id already exists');
  const now = iso(NOW + mockApps.length * 1_000);
  const app: AppSummary = {
    appId: input.appId,
    ...(input.name === undefined ? {} : { name: input.name }),
    ...(input.description === undefined ? {} : { description: input.description }),
    status: 'active', draftRevision: 0, draftDigest: sha('files:'), releaseCount: 0, hasUnpublishedChanges: false,
    createdAt: now, updatedAt: now
  };
  mockApps.push(app);
  mockDrafts.set(app.appId, { schemaVersion: 'AppDraft.v1', appId: app.appId, revision: 0, digest: sha('files:'), files: {}, updatedAt: now });
  return app;
}

function putMockDraft(appId: string, body: unknown): AppDraft {
  const draft = draftOf(appId);
  if (draft === undefined) throw new MockHttpError(404, 'APP_NOT_FOUND', 'App not found');
  const files = (body as { files?: Record<string, string> } | undefined)?.files;
  if (files === undefined) throw new MockHttpError(400, 'APP_INVALID', 'files is required');
  const next: AppDraft = {
    schemaVersion: 'AppDraft.v1', appId, revision: draft.revision + 1,
    digest: sha(JSON.stringify(files)), files, updatedAt: iso(NOW + (draft.revision + 1) * 1_000)
  };
  mockDrafts.set(appId, next);
  refreshSummary(appId);
  return next;
}

function publishMockRelease(appId: string, body: unknown): AppReleaseResult {
  const app = appSummaryOf(appId);
  const draft = draftOf(appId);
  if (app === undefined || draft === undefined) throw new MockHttpError(404, 'APP_NOT_FOUND', 'App not found');
  const baseRevision = (body as { baseRevision?: number } | undefined)?.baseRevision;
  if (baseRevision !== draft.revision) throw new MockHttpError(409, 'APP_DRAFT_CONFLICT', 'App draft revision changed', { currentRevision: draft.revision });
  if (Object.keys(draft.files).length === 0) throw new MockHttpError(400, 'APP_DRAFT_EMPTY', 'App draft is empty; upload files before publishing');
  const version = versionOf(draft.files);
  const releases = releasesOf(appId);
  const existing = releases.find((release) => release.packageVersion === version);
  if (existing !== undefined && existing.sourceFilesDigest !== draft.digest) {
    throw new MockHttpError(409, 'RELEASE_VERSION_CONFLICT', `Version ${version} already exists with different content`);
  }
  const createdAt = iso(NOW + (releases.length + 1) * 1_000);
  const release: AppRelease = existing ?? {
    packageVersion: version,
    releaseRef: `release://${appId}-${stableHex(`${appId}@${version}:${draft.digest}`, 12)}`,
    releaseId: sha(`release:${appId}@${version}:${draft.digest}`),
    contentDigest: sha(`content:${appId}@${version}:${draft.digest}`),
    lockDigest: sha(`lock:${appId}@${version}:${draft.digest}`),
    compilerBuild: 'mock-compiler/1.0.0',
    createdAt,
    sourceFilesDigest: draft.digest,
    manifest: manifestFor(appId, version)
  };
  if (existing === undefined) mockReleases.set(appId, [release, ...releases]);
  refreshSummary(appId);
  return {
    schemaVersion: 'AppReleaseResult.v1', status: existing === undefined ? 'stored' : 'existing',
    appId, packageVersion: release.packageVersion, releaseRef: release.releaseRef, releaseId: release.releaseId,
    contentDigest: release.contentDigest, lockDigest: release.lockDigest, compilerBuild: release.compilerBuild,
    sourceFilesDigest: release.sourceFilesDigest ?? draft.digest, createdAt: release.createdAt
  };
}

/** Resolve any mock request. Writes keep in-memory app state; unknown writes fall back to read-only errors in `api.ts`. */
export function mockSend(method: string, path: string, body?: unknown, query: MockQuery = {}): unknown {
  const p = path.split('?')[0]!;
  if (method === 'GET') return mockRead(path, query);
  let r = p.match(/^\/v1\/tasks\/([^/]+)$/);
  if (method === 'PATCH' && r) {
    const task = mockTasks.find((item) => item.taskId === decodeURIComponent(r![1]!));
    if (task === undefined) throw new MockHttpError(404, 'TASK_NOT_FOUND', 'Task not found');
    const input = body as { description?: string | null } | undefined;
    const trimmed = typeof input?.description === 'string' ? input.description.trim() : '';
    if (trimmed.length > 0) task.description = trimmed;
    else delete task.description;
    return task;
  }
  if (method === 'POST' && p === '/v1/apps') return createMockApp(body);
  r = p.match(/^\/v1\/apps\/([^/]+)\/schedules\/sync$/);
  if (method === 'POST' && r) {
    const appId = decodeURIComponent(r[1]!);
    const detail = appDetailFor(appId);
    if (!detail) throw new MockHttpError(404, 'APP_NOT_FOUND', 'App not found');
    const latest = detail.releases[0];
    if (!latest) throw new MockHttpError(404, 'RELEASE_NOT_FOUND', 'No release found');
    const dryRun = (body as { dryRun?: boolean } | undefined)?.dryRun !== false;
    const blueprints = (latest.manifest?.tasks ?? []).filter((t) => t.defaultSchedule !== undefined);
    const create: { scheduleId: string; task: string; initialState: 'ACTIVE' | 'PAUSED' }[] = [];
    const unchanged: { scheduleId: string; task: string }[] = [];
    const unmanaged: { scheduleId: string; task: string; reason: string }[] = [];
    for (const task of blueprints) {
      const bp = task.defaultSchedule!;
      const existing = mockSchedules.find((s) => s.definition.scheduleId === bp.scheduleId && s.state !== 'DELETED');
      if (!existing) create.push({ scheduleId: bp.scheduleId, task: task.name, initialState: bp.enabled ? 'ACTIVE' : 'PAUSED' });
      else if (!existing.managedByApp) unmanaged.push({ scheduleId: bp.scheduleId, task: task.name, reason: 'existing schedule is manually managed' });
      else unchanged.push({ scheduleId: bp.scheduleId, task: task.name });
    }
    return {
      schemaVersion: 'AppScheduleSyncResult.v1',
      appId,
      releaseId: latest.releaseId,
      dryRun,
      create,
      update: [],
      unchanged,
      unmanaged,
      conflicts: [],
      ...(dryRun ? {} : { applied: { created: create.map((c) => c.scheduleId), updated: [] } })
    };
  }
  r = p.match(/^\/v1\/schedules\/([^/]+)\/trigger$/);
  if (method === 'POST' && r) {
    const scheduleId = decodeURIComponent(r[1]!);
    const sched = mockSchedules.find((s) => s.definition.scheduleId === scheduleId);
    if (!sched) throw new MockHttpError(404, 'SCHEDULE_NOT_FOUND', 'Schedule not found');
    if (sched.state === 'PAUSED') throw new MockHttpError(409, 'SCHEDULE_PAUSED', 'Schedule is paused');
    return { schemaVersion: 'ScheduleTriggerResult.v1', scheduleId, status: 'triggered', triggeredAt: iso(Date.now()) };
  }
  r = p.match(/^\/v1\/schedules\/([^/]+)\/runtime-env$/);
  if (method === 'DELETE' && r) return { deleted: true, scheduleId: decodeURIComponent(r[1]!) };
  r = p.match(/^\/v1\/apps\/([^/]+)\/runtime-env$/);
  if (method === 'DELETE' && r) return { deleted: true, appId: decodeURIComponent(r[1]!) };
  r = p.match(/^\/v1\/apps\/([^/]+)\/draft$/);
  if (method === 'PUT' && r) return putMockDraft(decodeURIComponent(r[1]!), body);
  r = p.match(/^\/v1\/apps\/([^/]+)\/releases$/);
  if (method === 'POST' && r) return publishMockRelease(decodeURIComponent(r[1]!), body);
  r = p.match(/^\/v1\/apps\/([^/]+)$/);
  if (method === 'PATCH' && r) {
    const app = appSummaryOf(decodeURIComponent(r[1]!));
    if (app === undefined) throw new MockHttpError(404, 'APP_NOT_FOUND', 'App not found');
    const input = body as { name?: string; description?: string } | undefined;
    if (input?.name !== undefined) app.name = input.name;
    if (input?.description !== undefined) app.description = input.description;
    app.updatedAt = iso(NOW);
    return app;
  }
  if (method === 'DELETE' && r) {
    const appId = decodeURIComponent(r[1]!);
    const index = mockApps.findIndex((app) => app.appId === appId);
    if (index >= 0) mockApps.splice(index, 1);
    mockDrafts.delete(appId);
    mockReleases.delete(appId);
    return { schemaVersion: 'AppDelete.v1', appId, status: 'deleted' };
  }
  if (method === 'POST' && p === '/v1/provider-connections/models') {
    const input = body as { connectionId?: string } | undefined;
    const name = providers.find((item) => item.id === input?.connectionId)?.providerName;
    const providerId = catalogProviders.find((item) => item.name === name || item.providerId === name)?.providerId;
    const models = catalogModels.filter((item) => providerId !== undefined && item.providerId === providerId).map((item) => item.modelId);
    return { schemaVersion: 'ProviderConnectionModels.v1', models, fetchedAt: iso(NOW) };
  }
  if (method === 'POST' && p === '/v1/provider-catalog/check-connection') {
    const apiKey = (body as { apiKey?: string } | undefined)?.apiKey;
    return apiKey ? { status: 'connected', checkedAt: iso(NOW), message: 'Connected' } : { status: 'unauthorized', checkedAt: iso(NOW), message: 'API key was rejected' };
  }
  return undefined;
}

const encoder = new TextEncoder();

/** Minimal ustar writer so mock downloads are real tar.gz archives. */
function tarHeader(name: string, size: number): Uint8Array<ArrayBuffer> {
  const header = new Uint8Array(512);
  const write = (offset: number, value: string) => header.set(encoder.encode(value), offset);
  write(0, name.slice(0, 100));
  write(100, '0000644\0');
  write(108, '0000000\0');
  write(116, '0000000\0');
  write(124, `${size.toString(8).padStart(11, '0')}\0`);
  write(136, `${Math.floor(NOW / 1000).toString(8).padStart(11, '0')}\0`);
  write(148, '        ');
  header[156] = '0'.charCodeAt(0);
  write(257, 'ustar\0');
  write(263, '00');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  write(148, `${checksum.toString(8).padStart(6, '0')}\0 `);
  return header;
}

async function archive(files: Record<string, string>): Promise<Blob> {
  const chunks: BlobPart[] = [];
  for (const [name, content] of Object.entries(files)) {
    const bytes = new Uint8Array(encoder.encode(content));
    const padding = (512 - (bytes.length % 512)) % 512;
    chunks.push(tarHeader(name, bytes.length), bytes);
    if (padding > 0) chunks.push(new Uint8Array(padding));
  }
  chunks.push(new Uint8Array(1024));
  const raw = new Blob(chunks, { type: 'application/gzip' });
  if (typeof CompressionStream === 'undefined') return raw;
  return await new Response(raw.stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

/** Mock archive downloads (draft export + release source/bundle export). */
export async function mockDownload(path: string): Promise<Blob | undefined> {
  const p = path.split('?')[0]!;
  let r = p.match(/^\/v1\/apps\/([^/]+)\/draft\/export$/);
  if (r) {
    const draft = draftOf(decodeURIComponent(r[1]!));
    return draft === undefined ? undefined : await archive(draft.files);
  }
  r = p.match(/^\/v1\/apps\/([^/]+)\/releases\/([^/]+)\/export$/);
  if (r) {
    const appId = decodeURIComponent(r[1]!);
    const release = releasesOf(appId).find((entry) => entry.releaseId === decodeURIComponent(r![2]!));
    if (release === undefined) return undefined;
    const files = sourceFilesFor(appId, release.packageVersion);
    const query = new URLSearchParams(path.split('?')[1] ?? '');
    if (query.get('format') === 'bundle') files['release.json'] = `${JSON.stringify(release, null, 2)}\n`;
    return await archive(files);
  }
  return undefined;
}

/** Mock "provider usage" — runs attributed to connections (not available from the real API). */
export const mockProviderUsage = [{ name: 'openai-prod', value: 182 }, { name: 'anthropic', value: 97 }, { name: 'minimax-cn', value: 41 }];

/** Deterministic pseudo-usage series for mock mode (sparklines, provider metrics). */
export function mockSeries(seed: string, n: number, base = 6): number[] {
  let h = 2166136261; for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  const r = () => { h ^= h << 13; h ^= h >>> 17; h ^= h << 5; return ((h >>> 0) % 1000) / 1000; };
  return Array.from({ length: n }, (_, i) => Math.max(0, Math.round(base * (0.55 + r() * 0.9) * (0.75 + (i / n) * 0.5))));
}
export const mockTokensPerRun = 3_800;
export const mockCostPer1k = 0.0042;

function mockApiStatsOverview(): ApiStatsOverview {
  const series = Array.from({ length: 12 }, (_, i) => ({
    bucket: iso(NOW - (11 - i) * 3_600_000),
    total: 120 + ((i * 37) % 90),
    error_4xx: 2 + (i % 4),
    error_5xx: i % 5 === 0 ? 1 : 0,
    p95_ms: 42 + ((i * 13) % 35),
  }));
  return {
    capabilities: { has_api_keys: true, scope: 'global' },
    summary: {
      total_requests: 1942,
      rps: 0.02,
      success_rate: 0.978,
      error_4xx_rate: 0.018,
      error_5xx_rate: 0.004,
      avg_duration_ms: 19.4,
      p50_ms: 14,
      p95_ms: 58,
      p99_ms: 112,
      active_routes: 11,
    },
    series,
    status_distribution: [
      { status_class: '2xx', count: 1899 },
      { status_class: '3xx', count: 0 },
      { status_class: '4xx', count: 35 },
      { status_class: '5xx', count: 8 },
    ],
    auth_sources: [
      { auth_type: 'session', count: 1420 },
      { auth_type: 'api_key', count: 486 },
      { auth_type: 'anonymous', count: 22 },
      { auth_type: 'invalid_key', count: 14 },
    ],
  };
}

function mockApiStatsRoutes(sort: string): ApiStatsRouteItem[] {
  const items: ApiStatsRouteItem[] = [
    { method: 'GET', route_template: '/v1/tasks', count: 642, error_4xx: 4, error_5xx: 1, error_rate: 0.008, avg_ms: 14.2, p95_ms: 36, p99_ms: 68 },
    { method: 'POST', route_template: '/mcp', count: 486, error_4xx: 14, error_5xx: 2, error_rate: 0.033, avg_ms: 28.5, p95_ms: 74, p99_ms: 142 },
    { method: 'POST', route_template: '/v1/chat/sessions/:sessionId/messages', count: 318, error_4xx: 3, error_5xx: 4, error_rate: 0.022, avg_ms: 31.1, p95_ms: 82, p99_ms: 155 },
    { method: 'GET', route_template: '/v1/chat/sessions', count: 290, error_4xx: 0, error_5xx: 0, error_rate: 0, avg_ms: 9.8, p95_ms: 22, p99_ms: 41 },
    { method: 'GET', route_template: '/_unmatched', count: 14, error_4xx: 14, error_5xx: 0, error_rate: 1, avg_ms: 2.1, p95_ms: 4, p99_ms: 6 },
  ];
  if (sort === 'error_rate') return [...items].sort((a, b) => b.error_rate - a.error_rate);
  if (sort === 'p95') return [...items].sort((a, b) => b.p95_ms - a.p95_ms);
  return items;
}

function mockApiStatsErrors(): ApiStatsErrorItem[] {
  return [
    { id: 101, occurred_at: iso(NOW - 120_000), method: 'POST', route_template: '/mcp', status_code: 401, duration_ms: 3, auth_type: 'invalid_key', api_key_id: null, api_key_prefix: null, auth_outcome: 'unauthorized_401', client_ip: '10.0.0.42', error_code: 'MCP_AUTHENTICATION_REQUIRED' },
    { id: 100, occurred_at: iso(NOW - 340_000), method: 'GET', route_template: '/v1/api-stats/overview', status_code: 403, duration_ms: 2, auth_type: 'api_key', api_key_id: 'a1b2c3d4', api_key_prefix: 'tok_a1b2c3d4', auth_outcome: 'forbidden_403', client_ip: '10.0.0.15', error_code: 'API_STATS_SERVICE_TOKEN_FORBIDDEN' },
    { id: 99, occurred_at: iso(NOW - 900_000), method: 'GET', route_template: '/_unmatched', status_code: 404, duration_ms: 1, auth_type: 'anonymous', api_key_id: null, api_key_prefix: null, auth_outcome: 'ok', client_ip: '10.0.0.99', error_code: 'HTTP_404' },
  ];
}

function mockApiStatsKeys(): ApiStatsKeysResponse {
  return {
    summary: { total_key_requests: 486, active_key_count: 2, unauthorized_401_count: 14, forbidden_403_count: 3 },
    items: [
      { api_key_id: 'a1b2c3d4', api_key_prefix: 'tok_a1b2c3d4', api_key_name: 'mcp-prod#a1b2c3d4', user_id: null, status: 'active', total_requests: 340, share_rate: 0.7, error_4xx: 3, error_5xx: 1, p95_ms: 68, last_seen_at: iso(NOW - 45_000) },
      { api_key_id: 'e5f60718', api_key_prefix: 'tok_e5f60718', api_key_name: 'worker#e5f60718', user_id: null, status: 'active', total_requests: 120, share_rate: 0.247, error_4xx: 0, error_5xx: 1, p95_ms: 52, last_seen_at: iso(NOW - 300_000) },
      { api_key_id: '99887766', api_key_prefix: 'tok_99887766', api_key_name: 'legacy#99887766', user_id: null, status: 'revoked', total_requests: 26, share_rate: 0.053, error_4xx: 2, error_5xx: 0, p95_ms: 41, last_seen_at: iso(NOW - 6 * 3_600_000) },
    ],
  };
}

function mockApiStatsKeyDetail(keyId: string): ApiStatsKeyDetailResponse {
  const isInvalid = keyId === '__invalid__';
  return {
    key: {
      api_key_id: keyId,
      api_key_prefix: isInvalid ? 'invalid' : `tok_${keyId}`,
      api_key_name: isInvalid ? 'Invalid / Revoked Bearer Attempts' : `service-token#${keyId}`,
      status: isInvalid ? 'invalid' : keyId === '99887766' ? 'revoked' : 'active',
      total_requests: isInvalid ? 14 : 340,
      error_4xx: isInvalid ? 14 : 3,
      error_5xx: isInvalid ? 0 : 1,
      p95_ms: isInvalid ? 4 : 68,
      last_seen_at: iso(NOW - 45_000),
    },
    series: Array.from({ length: 8 }, (_, i) => ({
      bucket: iso(NOW - (7 - i) * 3_600_000),
      total: isInvalid ? (i % 3) + 1 : 35 + i * 3,
      error_4xx: isInvalid ? (i % 3) + 1 : i % 2,
      error_5xx: isInvalid ? 0 : i === 4 ? 1 : 0,
      p95_ms: isInvalid ? 4 : 45 + i * 3,
    })),
    top_routes: [{ method: 'POST', route_template: '/mcp', count: isInvalid ? 14 : 310, error_rate: isInvalid ? 1 : 0.01, p95_ms: isInvalid ? 4 : 68 }],
    error_routes: isInvalid ? [{ method: 'POST', route_template: '/mcp', count: 14, error_4xx: 14, error_5xx: 0 }] : [{ method: 'GET', route_template: '/v1/api-stats/overview', count: 3, error_4xx: 3, error_5xx: 0 }],
    recent_errors: mockApiStatsErrors().slice(0, isInvalid ? 1 : 2),
  };
}
