/**
 * English source dictionary — values are the exact strings the UI renders today (never rewritten here).
 * Every other locale must stay key-aligned with this object; `locales.test.ts` enforces that.
 * Keys are dotted paths (`nav.overview` → `t('nav.overview')`) organized as nested namespaces:
 * `common.*` is shared across pages, the rest follows the page/structure that renders it.
 */
export const en = {
  /** Browser tab title, kept in sync by `lib/i18n.ts` (index.html ships the English default). */
  app: {
    title: 'Sage Agent Console'
  },
  common: {
    save: 'Save',
    cancel: 'Cancel',
    delete: 'Delete',
    create: 'Create',
    search: 'Search',
    retry: 'Retry',
    pause: 'Pause',
    resume: 'Resume',
    refresh: 'Refresh',
    copy: 'Copy',
    copied: 'Copied',
    untitledSession: 'Untitled session'
  },
  nav: {
    /** Sidebar group headings (nav.ts stores the group keys, not the labels). */
    groups: {
      workspace: 'Workspace',
      agents: 'Agents',
      runtime: 'Runtime',
      configure: 'Configure'
    },
    overview: 'Overview',
    chat: 'Chat',
    tasks: 'Tasks',
    schedules: 'Schedules',
    apps: 'Apps',
    providers: 'Providers',
    runtimeProfiles: 'Profiles',
    runtimeSkills: 'Skills',
    runtimeMcp: 'MCP Servers',
    runtimeNotifications: 'Notifications',
    runtimeVault: 'Vault',
    runtimeCapabilities: 'Capabilities',
    settings: 'Settings'
  },
  /** Status vocabulary rendered by more than one page (en keeps the raw enum wording). */
  status: {
    succeeded: 'Succeeded',
    completed: 'Completed',
    failed: 'Failed',
    running: 'Running',
    paused: 'Paused',
    active: 'Active',
    available: 'Available',
    alive: 'Alive',
    ready: 'Ready',
    disabled: 'Disabled',
    stale: 'Stale',
    unavailable: 'Unavailable',
    promoted: 'Promoted',
    cancelled: 'Cancelled',
    skipped: 'Skipped',
    missed: 'Missed',
    pending: 'Pending',
    effectUnknown: 'Effect unknown'
  },
  /** Relative-time units and suffix — composed by `lib/utils.ts` (`3m ago` / `3 分钟前`). */
  time: {
    secondsShort: '{count}s',
    minutesShort: '{count}m',
    hoursShort: '{count}h',
    daysShort: '{count}d',
    ago: '{value} ago',
    later: '{value} later',
    justNow: 'just now'
  },
  overview: {
    header: {
      runsFromSessions: '{runs} runs from {sessions} sessions'
    },
    range: {
      days: '{days}d'
    },
    stats: {
      sessions: 'Sessions',
      runSuccessRate: 'Run success rate',
      activeTasks: 'Active tasks',
      medianRunTime: 'Median run time',
      lastDays: 'last {days}d',
      finishedRuns: '{done}/{total} runs',
      tasksTotal: '{count} total',
      completedRuns: '{count} completed'
    },
    insights: {
      up: 'up',
      down: 'down',
      runs: {
        snapshot: 'Runs per day · last {range}d',
        prompt: 'Why did the failed runs fail?',
        lead: 'Run success over the last {range} days is',
        middle: '— failures are',
        tail: 'versus the first half of the range.',
        finishedDelta: '{pct} of finished'
      },
      sessions: {
        snapshot: 'Sessions per day · last {range}d',
        prompt: 'Summarize this week’s sessions',
        lead: 'You started',
        middle: 'sessions,',
        tail: 'in the recent half; median run takes',
        end: '.'
      },
      schedules: {
        snapshot: 'Schedule triggers per day',
        prompt: 'Which schedules are unhealthy?',
        lead: 'Schedules fired',
        middle: 'times;',
        tail: 'failed or were missed across {schedules} schedules.'
      }
    },
    charts: {
      insights: 'Insights',
      insightsEmpty: 'Insights appear once runs exist',
      runsByStatus: 'Runs by status',
      runsByStatusDescription: 'Chat runs started per day',
      sessionsPerDay: 'Sessions per day',
      successRate: 'Success rate',
      successRateDescription: 'Succeeded ÷ finished runs',
      runDuration: 'Run duration',
      runDurationMedian: 'median {seconds}s',
      runDurationFallback: 'Completed runs',
      latency: 'Latency',
      latencyDescription: 'Run duration per day · p50 / p95 (s)',
      tokensCost: 'Tokens & cost',
      tokensCostMock: 'Estimated from runs (mock)',
      tokensCostUnavailable: 'Not reported by agent-api yet',
      tokensLegend: 'k tokens',
      tokensEmpty: 'Token usage is not exposed by the API',
      activity: 'Activity',
      activityDescription: 'Runs, sessions and task updates · last 12 weeks',
      scheduleTriggers: 'Schedule triggers',
      scheduleTriggersCount: '{count} occurrences across {schedules} schedules',
      scheduleTriggersEmpty: 'No triggers in this range',
      providerUsage: 'Provider usage',
      providerUsageMock: 'Runs per connection',
      providerUsageLive: 'Connections (per-run attribution not exposed by API)',
      providerUsageEmpty: 'No providers',
      topApps: 'Top apps · tasks',
      inFlight: 'In flight',
      inFlightDescription: '{inflight} running or waiting · {total} tasks total',
      inFlightEmpty: 'Nothing running',
      tasksByStatus: 'Tasks by status',
      tasksByStatusEmpty: 'No tasks yet',
      series: {
        succeeded: 'Succeeded',
        failed: 'Failed',
        active: 'Active',
        skipped: 'Skipped',
        missed: 'Missed',
        sessions: 'Sessions',
        runs: 'Runs',
        successPct: 'Success %',
        failedOrMissed: 'Failed / missed'
      },
      durations: {
        under5: '<5s',
        to10: '5–10s',
        to20: '10–20s',
        to40: '20–40s',
        over40: '>40s'
      }
    },
    inFlight: {
      workflow: 'Workflow',
      updated: 'Updated'
    },
    recentSessions: {
      title: 'Recent sessions'
    }
  },
  chat: {
    newSession: 'New session',
    filterSessions: 'Filter sessions',
    empty: {
      archived: 'No archived sessions',
      none: 'No sessions yet',
      hint: 'Start a conversation with the run agent.'
    },
    noSelection: {
      title: 'No session selected',
      hint: 'Pick a session from the list, or start a new one.'
    },
    commandMenu: 'Command menu',
    header: {
      archivedBadge: 'Archived',
      created: 'created {time}',
      run: 'run',
      runs: 'runs'
    },
    tabs: {
      chatHint: 'Conversation',
      runs: 'Runs',
      runsHint: 'Run history'
    },
    archive: 'Archive',
    unarchive: 'Unarchive',
    deleteSession: 'Delete session',
    deleteConfirm: 'Delete this session permanently?',
    sessionTitleAttr: 'Session {id}',
    runs: {
      empty: 'No runs yet.',
      started: 'Started',
      completed: 'Completed',
      attempt: 'Attempt',
      durationTitle: 'Run duration',
      durationDescription: 'Seconds per run, colored by outcome'
    },
    activity: {
      empty: 'No activity yet. Write the first message below — each one starts a run you can follow live.'
    },
    run: {
      started: 'Run started',
      attempt: 'attempt {attempt}',
      called: 'Called {tool}',
      calling: 'Calling {tool}',
      calledChip: 'Called',
      callingChip: 'Calling',
      taskStatus: 'Task {status}',
      task: 'Task',
      reason: 'Reason',
      writing: 'Writing the answer',
      waiting: 'Waiting for the model',
      failed: 'Run failed',
      completed: 'Run completed',
      thinking: 'Thinking',
      failedAfter: 'Failed after {took}',
      workedFor: 'Worked for {took}',
      generating: 'Generating',
      toolCallsOne: '{tools} tool call',
      toolCallsMany: '{tools} tool calls',
      artifactOne: '{artifacts} artifact',
      artifactMany: '{artifacts} artifacts',
      toolCallsAndArtifacts: '{tools}, {artifacts}'
    },
    followUps: {
      summarize: 'Summarize that in 3 bullets',
      next: 'What should I do next?'
    },
    composer: {
      mockPlaceholder: 'Mock mode is read-only — sending is disabled',
      placeholder: 'Ask the run agent — @ to reference a task, / for commands'
    },
    commands: {
      new: 'Start a new session',
      archive: 'Archive this session',
      unarchive: 'Unarchive this session',
      retry: 'Retry the last failed run',
      runs: 'Show run history'
    },
    sources: {
      taskTypeFallback: 'task'
    },
    stream: {
      live: 'Live',
      connecting: 'Connecting',
      reconnecting: 'Reconnecting',
      closed: 'Offline'
    }
  },
  tasks: {
    tabs: {
      all: 'All tasks',
      active: 'Active',
      done: 'Completed',
      properties: 'Properties',
      activity: 'Activity',
      runLogs: 'Run logs',
      artifacts: 'Artifacts',
      raw: 'Raw'
    },
    empty: {
      title: 'No tasks',
      hint: 'Tasks appear here when chat messages are promoted or schedules fire.'
    },
    health: {
      title: 'Health',
      description: 'Status mix and daily activity across all tasks.',
      statusDistribution: 'Status distribution',
      totalTasks: '{count} tasks',
      succeeded: 'succeeded',
      updatesPerDay: 'Updates per day',
      updatesPerDayDescription: 'Last 14 days, by current status'
    },
    inFlight: {
      title: 'In flight',
      description: 'Running or waiting tasks, newest first.',
      workflow: 'Workflow',
      target: 'Target',
      updated: 'Updated'
    },
    all: {
      title: 'All tasks',
      description: 'Click a row to open the task.'
    },
    columns: {
      task: 'Task',
      description: 'Description',
      status: 'Status',
      type: 'Type',
      target: 'Target',
      attempt: 'Attempt',
      lastUpdate: 'Last update'
    },
    footer: '{inflight} in flight · {failed} failed',
    detail: {
      cancelConfirm: 'Cancel this task?',
      properties: 'Properties',
      description: 'Description',
      noDescription: 'No description',
      addDescription: 'Add description',
      editDescription: 'Edit description',
      descriptionPlaceholder: 'Add notes or context for this task…',
      status: 'Status',
      type: 'Type',
      attempt: 'Attempt',
      revision: 'Revision',
      lifecycle: 'Lifecycle',
      execution: 'Execution',
      workflow: 'Workflow',
      target: 'Target',
      freshness: 'Freshness',
      session: 'Session',
      timestamps: 'Timestamps',
      updated: 'Updated',
      observed: 'Observed',
      taskFallback: 'Task'
    },
    approval: {
      pausedEyebrow: 'Paused — waiting for you',
      effectUnknownEyebrow: 'Effect unknown — needs a decision',
      pausedQuestion: 'This task is paused. How should it continue?',
      effectUnknownQuestion: 'The last side effect could not be confirmed. How should the agent proceed?',
      resumeDescription: 'Send the resume signal and continue from the checkpoint',
      cancelLabel: 'Cancel task',
      cancelDescription: 'Stop the workflow; it will not run again',
      retryLabel: 'Retry the task',
      retryDescription: 'Start a new attempt (the effect may happen twice)',
      cancelAndInvestigate: 'Stop here and investigate the run logs'
    },
    events: {
      empty: 'No activity yet.',
      steps: '{count} steps',
      stepsOver: '{count} steps over {span}',
      waiting: 'Waiting for the next step'
    },
    runLogs: {
      empty: 'No run logs.',
      eventsIn: '{count} events in {attempt}',
      more: 'More events available…',
      loadEarlier: 'Load earlier',
      loadingEarlier: 'Loading…',
      follow: 'Follow latest',
      following: 'Following latest',
      jumpToBottom: 'Jump to bottom',
      refresh: 'Refresh logs',
      newerAttempt: 'Newer attempt',
      attemptSummary: '{count} events',
      rawPayload: 'Raw payload',
      sectionError: 'Error',
      sectionArgs: 'Arguments',
      sectionResult: 'Result',
      sectionOutput: 'Model output preview',
      expandAll: 'Expand all',
      collapseAll: 'Collapse all',
      historicalHint: 'Events that were never collected for this run cannot be reconstructed later.',
      sparseHint: 'Only lifecycle summaries are present; finer model/tool events depend on what was collected at the time.'
    },
    artifacts: {
      empty: 'No artifacts.',
      download: 'Download',
      downloadAll: 'Download all',
      bundleOnly: 'No file manifest is available; the packaged output can still be downloaded.',
      select: 'Select an artifact to preview it.',
      selectEntry: 'Select a file inside the archive to preview it.',
      files: '{count} files',
      archiveEmpty: 'This archive has no files.',
      archiveFailed: 'Could not open this archive. Download it instead.'
    }
  },
  schedules: {
    new: 'New schedule',
    dialog: {
      description: 'Run an agent app task on a cron or interval.'
    },
    empty: {
      title: 'No schedules',
      hint: 'Run an agent app task on a cron or interval.'
    },
    trigger: {
      cron: 'cron {expression} ({timezone})',
      every: 'every {minutes} min'
    },
    activity: {
      title: 'Activity',
      description: 'Trigger outcomes over the last 14 days and what fires next.',
      triggerHistory: 'Trigger history',
      occurrences: '{count} occurrences',
      nextRuns: 'Next runs',
      minutesUntilNext: 'Minutes until next fire',
      hoursMinutes: '{hours}h {minutes}m',
      minutes: '{minutes}m'
    },
    sections: {
      active: 'Active',
      paused: 'Paused',
      activeDescription: 'Firing on their trigger.',
      pausedDescription: 'Will not fire until resumed.'
    },
    row: {
      revision: 'REV {revision}',
      next: 'next {time}'
    },
    form: {
      paramsError: 'params must be valid JSON',
      scheduleId: 'Schedule ID',
      scheduleIdHint: 'lowercase, [a-z0-9._-], ≥3 chars',
      displayName: 'Display name',
      app: 'App',
      selectApp: 'Select an app',
      release: 'Release',
      selectRelease: 'Select a release',
      releaseHint: 'FIXED pins this release; FOLLOW runs whatever is latest at fire time, anchored to the newest release now.',
      binding: 'Release binding',
      followLatest: 'Follow latest release',
      noReleases: 'This app has no releases yet. Publish one first.',
      trigger: 'Trigger',
      cronExpression: 'Cron expression',
      timezone: 'Timezone',
      every: 'Every (minutes, ≥1)',
      overlapPolicy: 'Overlap policy',
      misfirePolicy: 'Misfire policy',
      environment: 'Environment',
      budgetRunsLimit: 'Budget: runs limit',
      invocationTask: 'Invocation task',
      invocationTaskHint: '^[a-z][a-z0-9-]*$, e.g. finance-brief',
      invocationParams: 'Invocation params (JSON)',
      tenantPrefix: 'tenantId:',
      tenantSuffix: '(change in Settings)',
      submit: 'Create schedule'
    },
    detail: {
      rev: 'rev {revision}',
      deleteConfirm: 'Delete schedule {schedule}?',
      properties: 'Properties',
      state: 'State',
      trigger: 'Trigger',
      task: 'Task',
      binding: 'Binding',
      followLatest: 'Follow latest',
      overlap: 'Overlap',
      misfire: 'Misfire',
      constraints: 'Constraints',
      envs: 'Envs',
      budget: 'Budget',
      timestamps: 'Timestamps',
      nextFire: 'Next fire',
      created: 'Created',
      updated: 'Updated',
      revision: 'Revision',
      workflow: 'Workflow',
      workflowDescription: 'Trigger → guard rails → task.',
      triggerHistory: 'Trigger history',
      triggerHistoryDescription: 'Most recent 30 occurrences.',
      noTriggers: 'No triggers yet.',
      occurrence: 'Occurrence',
      error: 'Error',
      detail: 'Detail',
      rawDefinition: 'Raw definition',
      edit: 'Edit',
      editTitle: 'Edit Schedule',
      displayName: 'Display name',
      paramsJson: 'Invocation params (JSON)'
    },
    flow: {
      trigger: 'Trigger',
      policy: 'Policy',
      task: 'Run task',
      guardRails: 'Guard rails',
      pausedNoFire: 'Paused — will not fire',
      nextFire: 'Next fire {time}',
      pinned: 'Pinned {release}',
      followsLatest: 'Follows latest release',
      overlap: 'overlap',
      misfire: 'misfire'
    }
  },
  apps: {
    new: {
      action: 'New app',
      title: 'New app',
      description: 'Create the mutable app first; the source files live in its draft until you publish a release.',
      appId: 'App ID',
      appIdHint: 'lowercase, [a-z0-9._-], ≥3 chars',
      name: 'Name',
      nameHint: 'Optional; defaults to the app ID',
      descriptionLabel: 'Description',
      submit: 'Create app',
      creating: 'Creating…'
    },
    import: {
      action: 'Import example app',
      title: 'Import example app',
      description: 'Bundled source packages from this repository. Existing apps are never overwritten.',
      choose: 'Example',
      loading: 'Loading example…',
      importing: 'Importing…',
      success: 'Imported {app}. {files} source files are now available in the app.',
      exists: '{app} is already registered. Nothing was changed.',
      failed: 'Import failed.',
      view: 'View app',
      done: 'Done',
      retry: 'Retry',
      existsHidden: 'An app with this id already exists server-side but is not listed (for example, it was deleted). Example app ids are restored only when the app is newly created, so choose another example.',
      existsBadge: 'Registered'
    },
    empty: {
      title: 'No apps',
      hint: 'Create an empty app and edit its draft, or start from a bundled example.'
    },
    noSelection: {
      title: 'Select an app',
      hint: 'Pick an app from the list, or create a new one.'
    },
    filterApps: 'Filter apps',
    filterEmpty: {
      title: 'No matching apps',
      hint: 'Try another name, or clear the filter.'
    },
    menu: { more: 'More' },
    all: {
      title: 'All apps',
      description: 'Mutable agent apps. Click a row to edit the draft, publish releases and inspect runs.'
    },
    columns: {
      app: 'App',
      status: 'Status',
      latestVersion: 'Latest version',
      versionMeta: 'v{version} · {count}',
      runs: 'Runs · 14d',
      releases: 'Releases',
      draft: 'Draft',
      unpublished: 'Unpublished',
      created: 'Created',
      lastUpdate: 'Last update'
    },
    examples: {
      finance: {
        name: 'Finance briefing',
        description: 'Fetches FX rates and global index snapshots, then writes a structured market brief.'
      },
      github: {
        name: 'GitHub trending',
        description: 'Reads a GitHub trending snapshot and produces a ranked digest with highlights.'
      },
      lifecycle: {
        name: 'Lifecycle probe',
        description: 'Smallest package with no inputs or references; useful for a create → release → run smoke test.'
      }
    },
    draft: {
      title: 'Draft',
      description: 'Edit source files, save a revision, then publish an immutable release.',
      revision: 'r{revision}',
      files: '{count} files',
      version: 'Version',
      digest: 'Digest',
      noFiles: 'No source files yet. Upload an archive to start.',
      unsaved: 'Unsaved changes',
      unpublished: 'Unpublished changes',
      clean: 'Matches latest release',
      statusLine: '{revision} · {files} · {state}',
      stateCleanVersion: 'Matches v{version}',
      save: 'Save draft',
      saving: 'Saving…',
      saved: 'Saved as r{revision}.',
      reload: 'Reload draft',
      upload: 'Upload archive',
      uploading: 'Uploading…',
      uploadDone: 'Draft replaced from archive (r{revision}).',
      uploadUnsupported: 'Archive import is not available in mock mode.',
      download: 'Download draft',
      downloadFailed: 'Draft download failed.',
      publish: 'Publish release',
      publishing: 'Publishing…',
      published: 'Published v{version}.',
      existing: 'v{version} already exists with identical content; no new release was created.',
      empty: 'The draft is empty — add files before publishing.',
      conflict: 'This draft was updated elsewhere (now r{revision}). Your local edits are kept; reload to discard them.',
      versionConflict: 'v{version} already exists with different content. Bump the version in app.yaml before publishing.',
      saveFirst: 'Save the draft before publishing.',
      selectFile: 'Select a source file to edit.'
    },
    release: {
      description: 'Immutable app snapshot with build provenance.',
      manifest: 'Manifest',
      assets: 'Assets',
      assetsEmpty: 'No assets in this release.',
      provenance: 'Provenance',
      downloadSource: 'Download source',
      downloadBundle: 'Download bundle',
      downloading: 'Preparing…',
      downloadFailed: 'Release download failed.',
      raw: 'Raw release detail',
      run: 'Run',
      fields: {
        version: 'Version',
        releaseRef: 'Release ref',
        releaseId: 'Release ID',
        contentDigest: 'Content digest',
        sourceFilesDigest: 'Source files digest',
        lockDigest: 'Lock digest',
        compilerBuild: 'Compiler build',
        createdAt: 'Created'
      }
    },
    detail: {
      deleteConfirm: 'Delete app {app}?',
      properties: 'Properties',
      status: 'Status',
      version: 'Version',
      entry: 'Entry',
      model: 'Model',
      created: 'Created',
      skills: 'Skills',
      capabilities: 'Capabilities',
      descriptionFallback: 'Agent app manifest, tasks, inputs and bundled assets.',
      tasks: 'Tasks',
      inputs: 'Inputs & data sources',
      input: 'INPUT',
      source: 'SOURCE',
      required: 'required',
      optional: 'optional',
      assets: 'Assets',
      rawManifest: 'Raw manifest',
      releases: 'Releases',
      openRelease: 'Release',
      run: 'Run',
      runs: 'Runs',
      runsEmpty: 'No runs yet. Start one from a release.',
      releasesEmpty: 'No releases yet. Publish the draft to create one.',
      definitionEmpty: 'This app has no tasks, inputs, or data sources.',
      tabs: {
        properties: 'Properties',
        draft: 'Draft',
        releases: 'Releases',
        runs: 'Runs'
      },
      unknownVersion: 'Unknown version',
      sourceManual: 'Manual',
      sourceSchedule: 'Schedule'
    },
    run: {
      title: 'Run {app}',
      description: 'Start a new run from release v{version}. Parameters come from the manifest inputs.',
      task: 'Task',
      taskDescription: 'Description (optional)',
      taskDescriptionPlaceholder: 'Brief summary of this run…',
      required: '{name} is required',
      number: '{name} must be a number',
      numberHint: 'Sent as a number',
      enumEmpty: '—',
      dataSources: 'Data sources',
      dataSourcesHint: 'Read-only declarations from the manifest; the runtime resolves them, this form does not send them.',
      providerMissing: 'No enabled workspace provider with a stored credential matches this manifest. Add one and select it as the run agent default.',
      openProviders: 'Open providers',
      mockDisabled: 'Mock mode is read-only — start a run against agent-api to try this.',
      submit: 'Start run',
      starting: 'Starting…'
    },
    runDetail: {
      properties: 'Properties',
      status: 'Status',
      version: 'Version',
      source: 'Source',
      task: 'Task',
      taskDescription: 'Description',
      created: 'Created',
      updated: 'Updated',
      release: 'Release',
      releaseId: 'Release ID',
      freshness: 'Freshness',
      failureCode: 'Failure code',
      description: 'App run detail, logs and artifacts.',
      updatedAgo: 'updated {time}',
      openTask: 'Open task',
      overview: 'Overview',
      statusHint: 'Status comes from the task projection; pending means no projection has been observed yet.',
      failureDetail: 'Failure reason',
      failedTitle: 'Run failed — no artifacts were produced',
      failedHint: 'See Overview for failure details and Logs for the execution trace.',
      viewOverview: 'View overview',
      viewLogs: 'View logs',
      noArtifactsYet: 'The run is still in progress; artifacts appear when it finishes.',
      pendingHint: 'The run was admitted and is waiting for the first task projection. Logs and artifacts appear once the task starts.',
      tabs: {
        overview: 'Overview',
        logs: 'Logs',
        artifacts: 'Artifacts'
      }
    }
  },
  providers: {
    description: 'Model provider connections used by the run agent. Pick from the models.dev catalog or enter a custom endpoint; API keys are sealed server-side and never returned.',
    addConnection: 'Add connection',
    dialog: {
      title: 'Add provider connection',
      description: 'Auto-filled from the models.dev snapshot — base URL and model stay editable. The API key is sealed server-side and never returned.',
      editTitle: 'Edit provider connection',
      editDescription: 'Change the model, endpoint, or name. Leave the API key blank to keep the sealed credential.',
      copyTitle: 'Copy as new connection',
      copyDescription: 'Env connections come from the deployment config and cannot be edited — copy one into your own connection to add or switch models and make it the default.'
    },
    connections: {
      title: 'Connections',
      configured: '{count} configured',
      empty: 'No connections',
      emptyHint: 'Add one to let the agent call a model.',
      default: 'Default',
      env: 'env',
      edit: 'Edit',
      copy: 'Copy as new connection',
      copyName: '{name} copy',
      makeDefault: 'Make default',
      deleteConfirm: 'Delete {name}?',
      moreModels: '+{count} more'
    },
    usage: {
      title: 'Usage',
      descriptionMock: 'Requests and errors per provider connection · last 14 days (mock).',
      descriptionLive: 'Per-provider request metrics are not exposed by agent-api yet.',
      empty: 'No usage metrics available.',
      chartTitle: 'Requests by provider',
      chartDescription: '{requests} requests · {errors} errors',
      requests: 'Requests',
      errors: 'Errors'
    },
    runAgent: {
      title: 'Run agent',
      description: 'Default connection used when a chat message does not choose one.',
      editConnection: 'Edit default connection',
      defaultConnection: 'Default connection',
      updatedBy: 'Updated {time} by {user}',
      unset: 'Unset'
    },
    harness: {
      title: 'Agent Harness',
      description: 'Select and configure the execution harness (native / pi / acp). Switching preserves previous harness settings.',
      kindLabel: 'Default harness',
      providerLabel: 'Bound provider',
      modelLabel: 'Bound model',
      permissionLabel: 'Permission mode',
      maxTurnsLabel: 'Max turns',
      maxToolCallsLabel: 'Max tool calls',
      maxToolCallsPerTurnLabel: 'Max calls / turn',
      timeoutMsLabel: 'Timeout (ms)',
      includeUsageLabel: 'Include usage',
      reasoningLabel: 'Enable reasoning',
      contextWindowLabel: 'Context window',
      maxTokensLabel: 'Max tokens',
      acpDefaultAgentLabel: 'Default ACP agent',
      acpMaxConcurrentLabel: 'Max concurrent sessions',
      acpReadonlyOnlyLabel: 'Read-only only',
      acpAgentsJsonLabel: 'ACP agents JSON',
      acpEnvStatusLabel: 'Env passthrough status',
      acpHiddenModelHint: 'ACP drives chat externally without provider instances; background package runs still use the default provider below.',
      missingProviderHint: 'Selected provider connection is missing or disabled.',
      save: 'Save harness',
      saved: 'Saved',
      check: 'Check connectivity',
      checking: 'Checking…',
      chatKindAria: 'Session harness',
      chatAcpAgentAria: 'Session ACP agent',
      chatAcpLabel: 'ACP: {agent}',
      acpStructured: 'Structured',
      acpJsonMode: 'JSON',
      acpAddAgent: 'Add ACP agent',
      acpAgentIdPlaceholder: 'Agent ID (e.g. codex)',
      acpCommandPlaceholder: 'Command (e.g. codex)',
      acpArgsPlaceholder: 'Args (space-separated)',
      acpEnvPlaceholder: 'Env passthrough (comma-separated)',
      acpRemoveAgent: 'Remove'
    },
    catalog: {
      title: 'Model catalog',
      description: 'models.dev snapshot used for provider and model metadata.',
      availability: 'Availability',
      providersModels: 'Providers / models',
      lastSync: 'Last sync',
      nextSync: 'Next sync',
      syncNow: 'Sync now',
      syncing: 'Syncing…'
    },
    create: {
      fromCatalog: 'From models.dev',
      manual: 'Manual',
      catalogWarning: 'Catalog snapshot is {availability} (last sync {time}) — provider search may come up empty. Manual mode always works.',
      provider: 'Provider',
      providerCount: '{count} providers in the models.dev snapshot',
      modelHint: 'Candidates come from the models.dev snapshot and the endpoint’s live /models listing.',
      searchProviders: 'Search providers…',
      noProvidersMatch: 'No providers match',
      shown: '{count} shown',
      typeToNarrow: 'type to narrow',
      noModelsMatch: 'No candidate models match',
      pickModel: 'Pick a model…',
      loadingModels: 'Loading model candidates…',
      noCandidateSource: 'No candidates yet — fill in the base URL and API key and the endpoint lists its models.',
      liveModels: 'The endpoint reports {count} available models',
      liveModelsFailed: 'Could not read the endpoint model list — showing models.dev candidates only.',
      noEndpoint: 'no endpoint',
      baseUrl: 'Base URL',
      invalidUrl: 'Must be a public HTTPS URL.',
      useCatalogDefault: 'Use catalog default',
      noCatalogEndpoint: 'models.dev has no endpoint for this provider — enter one (proxy or gateway is fine)',
      publicHttpsHint: 'Public HTTPS endpoint — override it for a proxy or gateway',
      anthropicHint: 'Anthropic calls normalize a trailing /v1',
      adapter: 'Adapter',
      modelId: 'Default model',
      models: 'Models',
      modelsHint: 'Models chat can pick for this connection. The default model is used when none is chosen.',
      modelsCount: '{count} models',
      addModel: 'Add a model…',
      addModelCatalogHint: 'Candidates come from this provider’s models.dev snapshot plus the endpoint’s live /models listing.',
      modelsLimit: 'At most {max} models per connection.',
      defaultBadge: 'default',
      makeDefaultModel: 'Make default',
      removeModel: 'Remove {model}',
      name: 'Name',
      namePlaceholder: 'Shown in the connection list',
      apiKey: 'API key',
      apiKeyKeep: 'Leave blank to keep the sealed credential.',
      apiKeyPlaceholder: '•••••••• (unchanged)',
      testing: 'Testing…',
      test: 'Test connection'
    },
    baseUrlSource: {
      model: 'models.dev model endpoint',
      provider: 'models.dev provider endpoint',
      known: 'known default endpoint (not from models.dev)'
    }
  },
  settings: {
    searchPlaceholder: 'Search {title}',
    resetToDefaults: 'Reset to defaults',
    pages: {
      appearance: { title: 'Appearance', description: 'How the console looks in this browser.' },
      shortcuts: { title: 'Keyboard shortcuts', description: 'Navigate the console without leaving the keyboard.' },
      general: { title: 'Connection', description: 'How the console reaches agent-api. Stored in localStorage only.' },
      mcp: { title: 'MCP', description: 'Let external MCP clients such as Claude Code operate Sage.' },
      capabilities: { title: 'Capabilities', description: 'Dynamic network probe allowlists and sealed read-only SSH inspection targets.' },
      status: { title: 'Status', description: 'Live probes against agent-api.' },
      apiStats: { title: 'API Stats', description: 'Normalized endpoint traffic, latency percentiles, errors, and Service Token usage.' },
      developer: { title: 'Developer', description: 'Tools for UI development and screenshots.' }
    },
    groups: {
      preferences: 'Preferences',
      system: 'System'
    },
    nav: {
      appearance: 'Appearance',
      shortcuts: 'Shortcuts',
      connection: 'Connection',
      mcp: 'MCP',
      capabilities: 'Capabilities',
      status: 'Status',
      apiStats: 'API Stats',
      developer: 'Developer'
    },
    appearance: {
      card: 'Theme',
      title: 'Color theme',
      description: 'System follows your OS preference.',
      language: 'Language',
      languageDescription: 'Follows the browser language; defaults to English.',
      languageAuto: 'Auto',
      languageEnglish: 'English',
      languageChinese: '中文',
      light: 'Light',
      dark: 'Dark',
      system: 'System'
    },
    shortcuts: {
      general: 'General',
      navigation: 'Navigation',
      notSet: 'Not set',
      reset: 'Reset to default',
      resetAria: 'Reset {label}',
      clear: 'Clear shortcut',
      clearAria: 'Clear {label}'
    },
    shell: {
      searchAria: 'Search settings',
      empty: 'No settings match “{query}”.'
    },
    apiStats: {
      tabs: { overview: 'Overview', apiKeys: 'Service Tokens' },
      filters: {
        methodAll: 'All methods',
        statusAll: 'All statuses',
        authAll: 'All sources',
        routePlaceholder: 'Filter route template…',
        clearRoute: 'Clear route filter'
      },
      kpi: {
        totalRequests: 'Total requests',
        successRate: 'Success rate',
        p95Latency: 'P95 latency',
        activeRoutes: 'Active routes',
        totalKeyRequests: 'Token requests',
        activeKeys: 'Active tokens',
        unauthorized401: '401 invalid attempts',
        forbidden403: '403 stats blocked'
      },
      charts: {
        trafficTitle: 'Requests & errors over time',
        latencyTitle: 'P95 latency trend',
        statusSplit: 'Status distribution',
        authSources: 'Auth sources',
        total: 'Total',
        err4xx: '4xx',
        err5xx: '5xx',
        p95: 'P95 (ms)'
      },
      tables: {
        topRoutes: 'Top endpoints',
        recentErrors: 'Recent errors',
        tokens: 'Service tokens',
        sortByCount: 'Count',
        sortByErrorRate: 'Error rate',
        sortByP95: 'P95',
        route: 'Route',
        count: 'Count',
        errorRate: 'Err %',
        avgMs: 'Avg',
        p95Ms: 'P95',
        p99Ms: 'P99',
        time: 'Time',
        status: 'Status',
        source: 'Source',
        errorCode: 'Error code',
        token: 'Token',
        share: 'Share',
        lastSeen: 'Last active',
        inspectInvalid: 'Inspect 401 invalid attempts',
        backToList: 'Back to token list',
        drilldownTitle: 'Token drill-down',
        topRoutesForKey: 'Top routes',
        errorRoutesForKey: 'Error routes',
        empty: 'No data in selected window'
      }
    },
    capabilities: {
      netProbeCard: 'Network probe allowlist',
      netProbeEmpty: 'No rules yet. Add a domain or wildcard (e.g. *.example.com) to enable http_probe / tls_probe / tcp_probe immediately without restarting.',
      ruleIdPlaceholder: 'Rule id (e.g. primary-domain)',
      rulePatternPlaceholder: 'Pattern (e.g. *.example.com)',
      rulePortsPlaceholder: 'Ports (e.g. 443, 8443)',
      ruleDescriptionPlaceholder: 'Description (optional)',
      addOrUpdateRule: 'Save rule',
      sshCard: 'Read-only SSH targets',
      sshEmpty: 'No SSH targets yet. Private keys are sealed with secret-vault and never echoed back.',
      sshAliasPlaceholder: 'Alias (e.g. node-a)',
      sshHostPlaceholder: 'Host or IP',
      sshPortPlaceholder: 'Port (22)',
      sshUsernamePlaceholder: 'Username',
      sshKeyPlaceholder: 'Private key (PEM / OpenSSH, optional when updating metadata)',
      sshKnownHostPlaceholder: 'Known host entry (ssh-ed25519 ..., optional)',
      sshCustomChecksPlaceholder: 'Custom read-only checks JSON (optional, e.g. {"app_check":"echo ok"})',
      addOrUpdateTarget: 'Save target',
      credentialSealed: 'Key sealed',
      credentialMissing: 'No key',
      invalidCustomChecks: 'Custom checks must be a valid JSON object of string commands.',
      remove: 'Delete'
    },
    general: {
      apiBaseUrl: { title: 'API base URL', description: 'Empty = same origin; dev server proxies /v1 to :9610.', placeholder: 'Same origin' },
      tenantId: { title: 'Tenant ID', description: 'Must equal agent-api SAGE_TENANT_ID.' },
      saved: 'Saved',
      save: 'Save changes'
    },
    mcp: {
      card: 'MCP server',
      endpoint: { title: 'Endpoint', description: 'Streamable HTTP URL for MCP clients; derived from the API base URL on the Connection page.' },
      apiKey: {
        title: 'API key',
        description: 'Used only by external MCP clients, sent as Authorization: Bearer. Set the same key as SAGE_SERVICE_TOKEN_HASHES.',
        placeholder: 'Not set',
        reveal: 'Show key',
        hide: 'Hide key'
      },
      command: { title: 'Connect command', description: 'Register Sage in Claude Code or any MCP client.' },
      test: {
        title: 'Connection test',
        description: 'Runs initialize + tools/list against the endpoint with the API key above.',
        button: 'Test connection',
        running: 'Testing…',
        ok: 'Connected: {server} · {count} tools',
        unreachable: 'Cannot reach {url}',
        failed: 'Failed: {status} {code}',
        mock: 'Mock mode is a read-only demo — real connections are not tested.'
      }
    },
    status: {
      card: 'Probes',
      liveness: 'Liveness',
      readiness: 'Readiness',
      unreachable: 'Unreachable'
    },
    developer: {
      card: 'Data',
      mockData: 'Mock data',
      mockDescription: 'Read-only demo dataset. Also toggled with ?mock=1 / ?mock=0.'
    }
  },
  notFound: {
    header: 'Not found',
    title: 'Page not found',
    descriptionLead: 'Nothing lives at',
    descriptionTail: '.',
    back: 'Back to overview'
  },
  /** Shared component chrome: ui primitives, shell, bui blocks and chart defaults. */
  ui: {
    loading: 'Loading',
    error: {
      requestFailed: 'Request failed. '
    },
    combobox: {
      placeholder: 'Search…',
      empty: 'No matches',
      loading: 'Loading…'
    }
  },
  /**
   * Server error codes → console copy, rendered by `lib/error-message.ts` (never shown verbatim as a key).
   * Plain keys are exact agent-api `sendError` codes; `_SUFFIX` keys back passthrough families
   * (`SOURCE_*`, `PACKAGE_LOCK_*`, …) and win by longest prefix. The inventory lives in
   * `lib/error-codes.ts`; an unregistered code falls back to the raw server message.
   */
  errors: {
    // apps-api.ts
    APP_ALREADY_EXISTS: 'An app with this id already exists.',
    APP_AUTHENTICATION_REQUIRED: 'App API requires authentication.',
    APP_DELETED: 'The app was deleted.',
    APP_DRAFT_CONFLICT: 'The draft was updated elsewhere. Reload it or keep your local edits.',
    APP_DRAFT_EMPTY: 'The draft is empty; add source files before publishing.',
    APP_DRAFT_INVALID: 'The draft source failed validation.',
    APP_INVALID: 'The app request is invalid.',
    APP_NOT_FOUND: 'App not found.',
    APP_OPERATION_REJECTED: 'The app operation was rejected.',
    APP_PACKAGE_ID_MISMATCH: 'The uploaded package does not match this app.',
    APP_UNAVAILABLE: 'App API is temporarily unavailable.',
    APP_UPLOAD_UNTRUSTED_FIELD: 'Untrusted fields were rejected.',
    RELEASE_VERSION_CONFLICT: 'This version already exists with different content.',
    // runs-api.ts
    INPUT_REMOVED: 'Free-form input was removed: submit declared params (see manifest inputs) or start from Chat promotion.',
    PACKAGE_RUN_UNTRUSTED_FIELD: 'Untrusted fields were rejected.',
    PACKAGE_RUN_ADMISSION_NOT_AVAILABLE: 'Package run admission is not available in this deployment mode.',
    PACKAGE_RUN_AUTHENTICATION_REQUIRED: 'Package run API requires authentication.',
    IDEMPOTENCY_KEY_INVALID: 'Idempotency-Key must be a single string of 1-255 characters.',
    RELEASE_NOT_FOUND: 'Release not found.',
    PACKAGE_RUN_MANIFEST_MISSING: 'Release has no manifest summary.',
    PROVIDER_DEPENDENCY_MISSING: 'A required provider dependency is missing.',
    PACKAGE_RUN_ENTRY_MISSING: 'Release has no entry prompt content.',
    PACKAGE_PARAMS_INVALID: 'Package parameters are invalid.',
    PACKAGE_SNAPSHOT_SOURCE_UNAVAILABLE: 'The package snapshot source is unavailable.',
    PACKAGE_RUN_ADMISSION_IDEMPOTENCY_CONFLICT: 'Package run idempotency conflict.',
    ADMISSION_SPEC_COMMIT_FAILED: 'Spec commit failed.',
    PACKAGE_RUN_REJECTED: 'The package run was rejected.',
    PACKAGE_RUN_UNAVAILABLE: 'Package run is temporarily unavailable.',
    // schedules-api.ts
    SCHEDULE_RULE_INVALID: 'The schedule definition is invalid.',
    SCHEDULE_FORBIDDEN: 'Schedule tenant mismatch.',
    SCHEDULE_VALIDATION_FAILED: 'Schedule binding validation failed.',
    SCHEDULE_ALREADY_EXISTS: 'Schedule already exists.',
    SCHEDULE_NOT_FOUND: 'Schedule not found.',
    SCHEDULE_REVISION_CONFLICT: 'Schedule revision conflict.',
    SCHEDULE_STORE_UNAVAILABLE: 'Schedule store is unavailable.',
    // catalog-api.ts
    CATALOG_INVALID_REQUEST: 'The provider catalog request is invalid.',
    CATALOG_SYNC_ATTEMPT_NOT_FOUND: 'Provider catalog sync attempt not found.',
    CATALOG_UNAVAILABLE: 'Provider catalog is temporarily unavailable.',
    CATALOG_AUTHENTICATION_REQUIRED: 'Provider catalog requires authentication.',
    CATALOG_SYNC_FORBIDDEN: 'Provider catalog sync is forbidden.',
    CATALOG_PROJECTION_UNAVAILABLE: 'Provider catalog projection is unavailable.',
    CATALOG_CURSOR_SNAPSHOT_CHANGED: 'Provider catalog changed while paging; start again from the first page.',
    CATALOG_SYNC_RATE_LIMITED: 'Provider catalog sync is rate limited; retry later.',
    CATALOG_SHUTTING_DOWN: 'Provider catalog is shutting down.',
    // provider-connections-api.ts
    PROVIDER_CONNECTIONS_AUTHENTICATION_REQUIRED: 'Provider connections API requires authentication.',
    PROVIDER_CONNECTIONS_UNAVAILABLE: 'Provider connection store is unavailable.',
    PROVIDER_CONNECTION_UNTRUSTED_FIELD: 'Untrusted fields were rejected.',
    PROVIDER_CONNECTION_INVALID_REQUEST: 'The provider connection request is invalid.',
    SECRET_BACKEND_UNAVAILABLE: 'The secret backend is unavailable.',
    PROVIDER_CONNECTION_NOT_FOUND: 'Provider connection not found.',
    PROVIDER_CONNECTION_PROTECTED: 'Deployment-env connections are maintained by the trusted bootstrap and cannot be changed here.',
    PROVIDER_CONNECTION_IN_USE: 'This provider connection is referenced by run agent settings; clear the reference before deleting.',
    // run-agent-settings-api.ts
    RUN_AGENT_SETTINGS_AUTHENTICATION_REQUIRED: 'Run agent settings API requires authentication.',
    RUN_AGENT_SETTINGS_UNAVAILABLE: 'Run agent settings store is unavailable.',
    RUN_AGENT_SETTINGS_UNTRUSTED_FIELD: 'Untrusted fields were rejected.',
    RUN_AGENT_SETTINGS_INVALID_PROVIDER: 'Pick a provider connection that is enabled and has a stored credential.',
    RUN_AGENT_SETTINGS_INVALID_HARNIX: 'Invalid Harnix settings configuration.',
    HARNESS_CHECK_INVALID_REQUEST: 'Invalid harness check request.',
    CHAT_ACP_CAPACITY_EXCEEDED: 'ACP concurrent session capacity is full; retry shortly.',
    CHAT_HARNESS_UNAVAILABLE: 'The selected harness or ACP agent is unavailable.',
    // effect-resolutions-api.ts
    EFFECT_RESOLUTION_INVALID: 'The effect resolution request is invalid.',
    // chat kernel (chat-compatibility.ts)
    HARNESS_FAILURE: 'The agent run failed.',
    CANCELLED: 'The agent run was cancelled.',
    // passthrough families — longest prefix wins (see lib/error-codes.ts)
    _SOURCE_ARCHIVE: 'The package source archive is invalid.',
    _SOURCE: 'The package source failed validation.',
    _PACKAGE_LOCK: 'The package dependency lock failed validation.',
    _PACKAGE_OUTPUT: 'The package output failed validation.',
    _PACKAGE: 'The agent package failed validation.',
    _KERNEL: 'The run kernel rejected the operation.',
    _CAPABILITY: 'The capability check failed.',
    _CHECKPOINT: 'The checkpoint operation failed.',
    _LEDGER: 'The effect ledger rejected the operation.',
    _EVENT: 'The run event stream conflicted.',
    _ENVELOPE: 'The run envelope is invalid.',
    _SPEC: 'The run spec is unavailable or invalid.',
    _REPLAY: 'The replay check failed.',
    _RETRY: 'The retry budget is exhausted.',
    _EFFECT: 'The effect outcome is unknown or conflicting.',
    _USAGE: 'The usage ledger rejected the operation.',
    _IDENTITY: 'The identity check failed.',
    _MIGRATION: 'The migration failed.',
    _ADMISSION: 'The run admission check failed.',
    _CANDIDATE: 'The candidate is invalid.',
    _ENGINE: 'The engine binding is invalid.',
    _COMMAND: 'The command conflicted with the current state.',
    _TARGET: 'The effect target is unavailable.',
    _CHAIN: 'The effect chain is missing or conflicting.',
    _RECEIPT: 'The receipt is unavailable.',
    _OBSERVATION: 'The observation is unstable.',
    _RELEASE: 'The release registry operation failed.',
    _API: 'The release registry API call failed.'
  },
  appShell: {
    search: 'Search (⌘K)',
    collapseSidebar: 'Collapse sidebar (⌘B)',
    expandSidebar: 'Expand sidebar (⌘B)',
    mockTitle: 'Demo data — click to exit mock mode',
    mockLabel: 'Mock data · read-only',
    mockExit: 'Exit',
    sameOrigin: 'same-origin',
    online: 'Online',
    offline: 'Offline',
    toggleTheme: 'Toggle theme'
  },
  commandPalette: {
    title: 'Command palette',
    description: 'Navigate and run commands',
    placeholder: 'Type a command or search…',
    empty: 'No results.',
    goTo: 'Go to {page}',
    groups: {
      navigation: 'Navigation',
      actions: 'Actions',
      recentSessions: 'Recent sessions'
    },
    newChat: 'New chat session',
    theme: 'Theme: {theme}'
  },
  /** Keyboard-shortcut vocabulary — `lib/shortcuts.ts` stores these keys (single source of truth). */
  shortcuts: {
    palette: { label: 'Command menu', description: 'Search pages, sessions and actions' },
    sidebar: { label: 'Toggle sidebar', description: 'Collapse or expand the main sidebar' },
    'go-overview': { label: 'Go to Overview', description: 'Charts and recent activity' },
    'go-chat': { label: 'Go to Chat', description: 'Conversations with the run agent' },
    'go-tasks': { label: 'Go to Tasks', description: 'All tasks and their status' },
    'go-schedules': { label: 'Go to Schedules', description: 'Recurring triggers' },
    'go-apps': { label: 'Go to Apps', description: 'Agent apps, drafts and releases' },
    'go-providers': { label: 'Go to Providers', description: 'Model provider connections' },
    'go-settings': { label: 'Go to Settings', description: 'This page' },
    send: { label: 'Send message', description: 'In the chat composer' }
  },
  sessionList: {
    noRuns: 'No runs',
    buckets: {
      today: 'Today',
      yesterday: 'Yesterday',
      earlier: 'Earlier'
    },
    agentPrefix: 'Agent: ',
    youPrefix: 'You: ',
    runOne: 'run',
    runMany: 'runs',
    messages: 'msg',
    recentRuns: 'Recent runs',
    sessionTitle: 'Session title',
    sessionView: 'Session view',
    filterArchived: 'Archived',
    filterActive: 'Active'
  },
  promptBar: {
    placeholder: 'Ask anything — @ to reference, / for commands',
    promptAria: 'Prompt',
    reference: 'Reference (@)',
    model: 'Model',
    defaultModel: 'default',
    serverDefault: 'Server default',
    send: 'Send',
    sendTitle: 'Send (Enter)',
    noMatches: 'No matches',
    footerSources: 'Type to search tasks, apps & schedules',
    footerCommands: 'Commands run locally in this console'
  },
  recordsTable: {
    count: 'count'
  },
  taskRows: {
    details: 'Details'
  },
  thinking: {
    active: 'Thinking'
  },
  loadingState: {
    working: 'Working'
  },
  codeBlock: {
    copyAria: 'Copy code'
  },
  insightCards: {
    title: 'Insights',
    trendSnapshot: 'Trend snapshot',
    previous: 'Previous insight',
    next: 'Next insight',
    points: '{count} pts'
  },
  approvalCard: {
    confirm: 'Continue',
    notNow: 'Not now',
    working: 'Working…'
  },
  charts: {
    noData: 'No data in this range',
    heatmap: 'Activity heatmap'
  },
  runtimeVault: {
    title: 'Vault',
    description: 'Write-only encrypted credentials sealed with AES-256-GCM. Referenced by MCP, Notify, and tasks via {{vault:name}}.',
    createButton: 'New secret',
    rotateButton: 'Rotate',
    editTitle: 'Rotate / Update Secret',
    createTitle: 'Create Vault Secret',
    nameLabel: 'Secret name',
    namePlaceholder: 'e.g. github_token',
    valueLabel: 'Secret value',
    valuePlaceholderCreate: 'Enter secret value (never readable after save)',
    valuePlaceholderRotate: 'Leave blank to keep existing sealed secret',
    descriptionLabel: 'Description',
    tagsLabel: 'Tags (comma-separated)',
    emptyTitle: 'No secrets stored',
    emptyHint: 'Create your first sealed Vault secret to reference in runtime environments.',
    sealedBadge: 'Sealed v{version}',
    deleteConfirm: 'Delete Vault secret "{name}"? Any task or channel referencing it will fail closed.'
  },
  runtimeProfiles: {
    title: 'Runtime Profiles',
    description: 'Reusable harness, provider, tools, and execution policy templates merged into task snapshots.',
    createButton: 'New profile',
    editButton: 'Edit',
    previewButton: 'Resolve preview',
    createTitle: 'Create Runtime Profile',
    editTitle: 'Edit Runtime Profile',
    idLabel: 'Profile ID',
    idPlaceholder: 'e.g. ops-default',
    nameLabel: 'Display name',
    descriptionLabel: 'Description',
    isDefaultLabel: 'Default profile',
    defaultBadge: 'Default',
    harnessLabel: 'Harness',
    acpAgentLabel: 'ACP Agent ID',
    providerLabel: 'Provider Connection ID',
    modelLabel: 'Model ID',
    skillsLabel: 'Skill slugs (comma-separated)',
    mcpLabel: 'MCP server IDs (comma-separated)',
    vaultLabel: 'Vault secrets (comma-separated)',
    capabilitiesLabel: 'Capabilities (comma-separated)',
    envVarsLabel: 'Non-sensitive env vars (KEY=VALUE per line)',
    permissionModeLabel: 'Permission mode',
    maxTurnsLabel: 'Max turns',
    maxToolCallsLabel: 'Max tool calls',
    maxTokensLabel: 'Max total tokens',
    timeoutMsLabel: 'Timeout (ms)',
    emptyTitle: 'No runtime profiles',
    emptyHint: 'Create a reusable Runtime Profile to share harness and environment settings across tasks.',
    previewTitle: 'Resolved Snapshot Preview',
    providerAvailable: 'Provider available',
    providerUnavailable: 'Provider unavailable',
    missingVault: 'Missing Vault secrets: {names}',
    deleteConfirm: 'Delete runtime profile "{id}"?'
  },
  runtimeEnv: {
    tab: 'Runtime Env',
    profileLabel: 'Runtime profile',
    inheritDefault: 'Inherit default',
    overrideTitle: 'Runtime environment override',
    saved: 'Runtime environment saved',
    snapshotTitle: 'Resolved runtime environment',
    adhocButton: 'New task',
    adhocTitle: 'Create one-off task',
    adhocTitleLabel: 'Task title',
    adhocTitlePlaceholder: 'e.g. Check service status',
    adhocDescriptionLabel: 'Description (optional)',
    adhocDescriptionPlaceholder: 'Brief summary of why this task is being run…',
    adhocPromptLabel: 'Prompt',
    adhocPromptPlaceholder: 'Describe what the agent should execute...',
    adhocSubmit: 'Run task',
    capabilitiesLabel: 'Capabilities',
    vaultSecretsLabel: 'Vault secrets'
  },
  skills: {
    title: 'Skills',
    subtitle: 'Manage reusable SKILL.md instruction packages injected into native, pi, or isolated ACP runs.',
    createButton: 'New skill',
    importButton: 'Import',
    createTitle: 'Create Skill',
    editTitle: 'Edit Skill',
    importTitle: 'Import Skill (SKILL.md / ZIP)',
    slugLabel: 'Slug',
    slugPlaceholder: 'e.g. ops-runbook',
    nameLabel: 'Name',
    descriptionLabel: 'Description',
    versionLabel: 'Version',
    tagsLabel: 'Tags (comma-separated)',
    enabledLabel: 'Enabled',
    skillMdLabel: 'SKILL.md',
    assetsLabel: 'Supporting assets',
    addAsset: 'Add asset',
    assetPathPlaceholder: 'references/guide.md',
    assetContentPlaceholder: 'Asset content...',
    importFileLabel: 'Upload .zip or SKILL.md',
    importOverwrite: 'Overwrite if slug exists',
    importSubmit: 'Import skill',
    emptyTitle: 'No managed skills',
    emptyHint: 'Create or import a SKILL.md package to bind it to tasks and profiles.',
    deleteConfirm: 'Delete skill "{slug}"?',
    assetsCount: '{count} assets'
  },
  mcpServers: {
    title: 'MCP Servers',
    subtitle: 'Manage external MCP servers (streamable-http, sse, stdio) with {{vault:key}} templates and tool discovery.',
    createButton: 'New MCP Server',
    createTitle: 'Create MCP Server',
    editTitle: 'Edit MCP Server',
    idLabel: 'Server ID',
    idPlaceholder: 'e.g. docs-mcp',
    nameLabel: 'Display name',
    transportLabel: 'Transport',
    endpointUrlLabel: 'Endpoint URL',
    commandLabel: 'Command',
    argsLabel: 'Arguments (space or comma separated)',
    headersLabel: 'Headers template (KEY=VALUE per line, supports {{vault:key}})',
    envLabel: 'Environment template (KEY=VALUE per line, supports {{vault:key}})',
    allowlistLabel: 'Tool allowlist (comma-separated)',
    denylistLabel: 'Tool denylist (comma-separated)',
    timeoutMsLabel: 'Timeout (ms)',
    enabledLabel: 'Enabled',
    probeButton: 'Probe',
    probing: 'Probing...',
    toolsCount: '{count} tools',
    probeResult: 'Discovered {count} tools in {ms}ms',
    emptyTitle: 'No MCP servers configured',
    emptyHint: 'Add an external MCP server to expose its tools to native, pi, or ACP task runs.',
    deleteConfirm: 'Delete MCP server "{id}"?'
  },
  notifications: {
    title: 'Notifications',
    subtitle: 'Manage Webhook, Hela, Feishu, and DingTalk channels with {{vault:key}} secrets, lifecycle alerts, and delivery logs.',
    channelsTab: 'Channels',
    deliveriesTab: 'Deliveries',
    createButton: 'New channel',
    createTitle: 'Create Notification Channel',
    editTitle: 'Edit Notification Channel',
    idLabel: 'Channel ID',
    idPlaceholder: 'e.g. hela-ops',
    nameLabel: 'Display name',
    kindLabel: 'Kind',
    urlLabel: 'Webhook / Endpoint URL',
    baseUrlLabel: 'Hela Base URL',
    apiKeyLabel: 'API Key ({{vault:key}})',
    webhookUrlLabel: 'Bot Webhook URL',
    secretLabel: 'Signing Secret ({{vault:key}})',
    enabledLabel: 'Enabled',
    testButton: 'Test',
    testSent: 'Test sent to "{id}" ({status})',
    emptyChannelsTitle: 'No notification channels',
    emptyChannelsHint: 'Create a Webhook, Hela, Feishu, or DingTalk channel to receive task lifecycle alerts.',
    emptyDeliveriesTitle: 'No notification deliveries yet',
    deleteConfirm: 'Delete notification channel "{id}"?',
    eventsLabel: 'Notify on events',
    enableAgentToolLabel: 'Allow agent notify_send tool',
    maxAgentAlertsLabel: 'Max agent alerts per run'
  },
  capabilitiesPage: {
    title: 'Capabilities',
    subtitle: 'Manage built-in runtime capabilities: network probe allowlist, read-only SSH targets, and DeepSeek web tools.',
    webToolsTitle: 'Web search & fetch tools',
    webToolsDescription: 'Provides web_search and web_fetch tools backed by @harnix/tools-web when attached to a task or profile.',
    webToolsRef: 'Capability URI',
    webToolsVaultHint: 'Bind Vault secret DEEPSEEK_API_KEY (or SAGE_WEB_TOOLS_API_KEY) to authorize outbound DeepSeek web requests.'
  }
} as const;
