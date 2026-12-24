import { createHmac } from 'node:crypto';
import { hostname } from 'node:os';
import type { RuntimeToolBinding, RuntimeToolExecutionResult } from './net-probe.js';
import type { SecretScrubber } from './secret-scrubber.js';
import { authorizeOutboundTarget, type OutboundUrlPolicyOptions } from './ssrf-policy.js';

export const RUNTIME_NOTIFY_CAPABILITY_REF = 'capability://runtime-notify/v1' as const;
export const INSTANCE_NAME_ENV = 'SAGE_INSTANCE_NAME' as const;
export const PUBLIC_URL_ENV = 'SAGE_PUBLIC_URL' as const;

export type NotifyAdapterKind = 'webhook' | 'hela' | 'feishu' | 'dingtalk';
export type NotifySeverityLevel = 'info' | 'warning' | 'critical';
export type NotificationTriggerKind = 'lifecycle' | 'agent_alert' | 'test';
export type NotificationLifecycleEvent = 'succeeded' | 'failed' | 'timeout' | 'effect_unknown';
export type NotificationTriggerSource = 'manual' | 'schedule' | 'standalone' | 'chat';

export type HelaNotificationTrigger = 'event' | 'schedule' | 'alert' | 'agent' | 'manual' | 'system';
export type HelaNotificationSubjectKind =
  | 'service'
  | 'device'
  | 'host'
  | 'backup'
  | 'stock'
  | 'task'
  | 'space'
  | 'repo'
  | 'general';
export type HelaNotificationFieldTone = 'default' | 'muted' | 'info' | 'success' | 'warning' | 'error';
export type HelaNotificationActionStyle = 'primary' | 'default' | 'danger';

export interface HelaNotificationSender {
  readonly app: string;
  readonly instance?: string;
  readonly module?: string;
  readonly trigger?: HelaNotificationTrigger;
}

export interface HelaNotificationSubject {
  readonly kind?: HelaNotificationSubjectKind;
  readonly name?: string;
  readonly host?: string;
  readonly id?: string;
  readonly url?: string;
}

export interface HelaNotificationField {
  readonly label: string;
  readonly value: string;
  readonly tone?: HelaNotificationFieldTone;
  readonly mono?: boolean;
}

export interface HelaNotificationAction {
  readonly label: string;
  readonly url: string;
  readonly style?: HelaNotificationActionStyle;
}

export interface HelaNotificationMeta {
  readonly version: 1;
  readonly sender: HelaNotificationSender;
  readonly subject?: HelaNotificationSubject;
  readonly summary?: string;
  readonly eventType?: string;
  readonly occurredAt: string;
  readonly fields?: readonly HelaNotificationField[];
  readonly actions?: readonly HelaNotificationAction[];
}

export interface NotificationContext {
  readonly serviceName?: string;
  readonly instanceName?: string;
  readonly publicUrl?: string;
  readonly taskId?: string;
  readonly appId?: string;
  readonly appName?: string;
  readonly taskName?: string;
  readonly releaseVersion?: string;
  readonly taskTitle?: string;
  readonly triggerSource?: NotificationTriggerSource;
  readonly scheduleId?: string;
  readonly triggerKind?: NotificationTriggerKind;
  readonly event?: NotificationLifecycleEvent;
  readonly modelId?: string;
  readonly durationMs?: number;
  readonly timeoutMs?: number;
  readonly toolCallsCompleted?: number;
  readonly agentNotifySentCount?: number;
  readonly channelId?: string;
  readonly channelName?: string;
  readonly groupKey?: string;
  readonly tags?: readonly string[];
}

export interface NotificationAdapterChannel {
  readonly id: string;
  readonly name: string;
  readonly kind: NotifyAdapterKind;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface NotificationMessage {
  readonly severity: NotifySeverityLevel;
  readonly title: string;
  readonly message: string;
  readonly taskId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly context?: NotificationContext;
}

export interface BuiltNotificationRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly payloadPreview: string;
}

export interface SendNotificationResult {
  readonly ok: boolean;
  readonly status: 'sent' | 'failed';
  readonly httpStatus?: number;
  readonly errorMessage?: string;
  readonly payloadPreview: string;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined;
}

function asHeaders(v: unknown): Record<string, string> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string') out[k] = val;
  }
  return out;
}

export function resolveSageInstanceIdentity(
  env: Readonly<Record<string, string | undefined>> = process.env,
  fallbackHostname?: string
): { readonly instanceName: string; readonly publicUrl?: string } {
  const configuredName = asString(env[INSTANCE_NAME_ENV]);
  const fallback = asString(fallbackHostname) ?? asString(hostname()) ?? 'local';
  const publicUrl = asString(env[PUBLIC_URL_ENV])?.replace(/\/+$/, '');
  return {
    instanceName: configuredName ?? fallback,
    ...(publicUrl === undefined ? {} : { publicUrl }),
  };
}

export function buildTaskUrl(publicUrl: string | undefined, taskId: string | undefined): string | undefined {
  const base = asString(publicUrl)?.replace(/\/+$/, '');
  const id = asString(taskId);
  if (!base || !id) return undefined;
  return `${base}/tasks/${encodeURIComponent(id)}`;
}

const STATUS_NOISE_TAGS = new Set([
  'agent_alert',
  'lifecycle',
  'failed',
  'timeout',
  'succeeded',
  'effect_unknown',
  'test',
]);

function truncateText(text: string, maxRunes: number): string {
  const chars = Array.from(text);
  return chars.length <= maxRunes ? text : chars.slice(0, maxRunes).join('');
}

function normalizeServiceName(raw: string | undefined): string {
  const trimmed = asString(raw);
  if (!trimmed) return 'Sage';
  return `${trimmed.charAt(0).toUpperCase()}${trimmed.slice(1)}`;
}

function sanitizeHttpUrl(raw: string | undefined, maxLen = 512): string | undefined {
  const trimmed = asString(raw);
  if (!trimmed || trimmed.length > maxLen) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    return trimmed;
  } catch {
    return undefined;
  }
}

function stripMarkdownToPlainText(raw: string): string {
  return raw
    .replace(/^(?:>\s*)+/, '')
    .replace(/^#{1,6}\s+/, '')
    .replace(/^(?:[-*+]|\d+\.)\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNotificationSummary(
  message: string,
  triggerKind?: NotificationTriggerKind
): string | undefined {
  if (triggerKind === 'lifecycle') {
    const outcomeMatch = message.match(/^[-*]\s*\*\*(?:结果|原因)\*\*[：:]\s*(.+)$/m);
    if (outcomeMatch?.[1]) {
      const cleaned = stripMarkdownToPlainText(outcomeMatch[1]);
      if (cleaned) return truncateText(cleaned, 200);
    }
  }
  if (triggerKind === 'test') {
    const noteMatch = message.match(/^[-*]\s*\*\*说明\*\*[：:]\s*(.+)$/m);
    if (noteMatch?.[1]) {
      const cleaned = stripMarkdownToPlainText(noteMatch[1]);
      if (cleaned) return truncateText(cleaned, 200);
    }
  }
  for (const rawLine of message.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^[-*_]{3,}$/.test(trimmed)) continue;
    if (/^```/.test(trimmed)) continue;
    if (/^\|[\s:|-]+\|$/.test(trimmed)) continue;
    const cleaned = stripMarkdownToPlainText(trimmed);
    if (cleaned) return truncateText(cleaned, 200);
  }
  return undefined;
}

function normalizeHelaTag(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = truncateText(raw.trim().replace(/^#+/, '').replace(/[,\r\n\s]+/g, '-'), 32);
  if (!cleaned || cleaned === '__untagged__') return undefined;
  return cleaned;
}

export function deriveNotificationTags(context?: NotificationContext): string[] {
  if (!context) return [];
  const raw: Array<string | undefined> = [
    (asString(context.serviceName) ?? 'sage').toLowerCase(),
    context.instanceName,
    context.appId ?? context.appName,
    context.taskName,
    ...(context.tags ?? []),
  ];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const tag = normalizeHelaTag(item);
    if (!tag) continue;
    const dedupKey = tag.toLowerCase();
    if (STATUS_NOISE_TAGS.has(dedupKey) || seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push(tag);
    if (out.length >= 10) break;
  }
  return out;
}

export function deriveNotificationGroupKey(context?: NotificationContext): string | undefined {
  if (!context) return undefined;
  const explicit = asString(context.groupKey);
  if (explicit) return explicit.replace(/[\r\n]+/g, ' ').slice(0, 128);
  const instance = asString(context.instanceName) ?? 'default';
  const subject =
    asString(context.appId) ??
    asString(context.appName) ??
    asString(context.scheduleId) ??
    asString(context.channelId) ??
    (context.triggerSource === 'standalone' ? 'standalone' : undefined) ??
    asString(context.taskId) ??
    'general';
  // 多子任务 App 传入 taskName 时，按 scheduleId 或 taskName 隔离分组键，避免不同子任务告警互相折叠掩盖。
  const taskName = asString(context.taskName);
  const subScope = taskName ? (asString(context.scheduleId) ?? taskName) : undefined;
  const kind = context.triggerKind === 'agent_alert' ? 'agent' : (context.triggerKind ?? 'lifecycle');
  const segments = subScope && subScope !== subject
    ? ['sage', instance, subject, subScope, kind]
    : ['sage', instance, subject, kind];
  return segments.join(':').replace(/\s+/g, '-').slice(0, 128);
}

function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return '0s';
  if (durationMs < 1_000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1_000).toFixed(1)}s`;
}

function formatTriggerLabel(context: NotificationContext): string {
  if (context.triggerSource === 'schedule') {
    return context.scheduleId ? `定时 (\`schedule:${context.scheduleId}\`)` : '定时 (`schedule`)';
  }
  if (context.triggerSource === 'manual') return '手动 (`manual`)';
  if (context.triggerSource === 'standalone') return '独立任务 (`standalone`)';
  if (context.triggerSource === 'chat') return '对话任务 (`chat`)';
  return '运行任务';
}

function formatPlainTriggerLabel(context: NotificationContext): string | undefined {
  if (context.triggerKind === 'test') return '手动测试';
  if (context.triggerSource === 'schedule') {
    return context.scheduleId ? `定时 (${context.scheduleId})` : '定时';
  }
  if (context.triggerSource === 'manual') return '手动';
  if (context.triggerSource === 'standalone') return '独立任务';
  if (context.triggerSource === 'chat') return '对话任务';
  return undefined;
}

function resolveSubjectLabel(context: NotificationContext | undefined): string | undefined {
  if (!context) return undefined;
  const app = asString(context.appName) ?? asString(context.appId);
  const taskName = asString(context.taskName);
  if (app) {
    const withTask = taskName ? `${app} / ${taskName}` : app;
    return context.releaseVersion ? `${withTask}@${context.releaseVersion}` : withTask;
  }
  const title = asString(context.taskTitle);
  if (title) return title;
  if (context.triggerKind === 'test') {
    return asString(context.channelName) ?? asString(context.channelId);
  }
  return undefined;
}

function buildHelaMeta(
  message: NotificationMessage,
  ctx: NotificationContext | undefined,
  effectiveTaskId: string | undefined,
  taskUrl: string | undefined,
  nowMs: number
): HelaNotificationMeta {
  const service = normalizeServiceName(ctx?.serviceName);
  const instance = asString(ctx?.instanceName);
  const moduleName = asString(ctx?.appId) ?? asString(ctx?.appName);
  const trigger: HelaNotificationTrigger =
    ctx?.triggerKind === 'agent_alert'
      ? 'agent'
      : ctx?.triggerKind === 'test'
        ? 'manual'
        : ctx?.triggerSource === 'schedule'
          ? 'schedule'
          : 'system';

  const sender: HelaNotificationSender = {
    app: service,
    ...(instance === undefined ? {} : { instance }),
    ...(moduleName === undefined ? {} : { module: moduleName }),
    trigger,
  };

  const subjectLabel = resolveSubjectLabel(ctx);
  const safeTaskUrl = sanitizeHttpUrl(taskUrl);
  const isChannelTest = ctx?.triggerKind === 'test' && effectiveTaskId === undefined;
  const subjectKind: HelaNotificationSubjectKind = isChannelTest ? 'service' : 'task';
  const subjectId = isChannelTest ? asString(ctx?.channelId) : asString(effectiveTaskId);
  const subjectUrl = isChannelTest ? sanitizeHttpUrl(ctx?.publicUrl) : safeTaskUrl;
  const hasSubjectInfo =
    subjectLabel !== undefined || instance !== undefined || subjectId !== undefined || subjectUrl !== undefined;
  const subject: HelaNotificationSubject | undefined = hasSubjectInfo
    ? {
        kind: subjectKind,
        ...(subjectLabel === undefined ? {} : { name: truncateText(subjectLabel, 120) }),
        ...(instance === undefined ? {} : { host: instance }),
        ...(subjectId === undefined ? {} : { id: subjectId }),
        ...(subjectUrl === undefined ? {} : { url: subjectUrl }),
      }
    : undefined;

  const summary = extractNotificationSummary(message.message, ctx?.triggerKind);
  const rawEventType = ctx?.event ? `task.${ctx.event}` : ctx?.triggerKind;
  const eventType = rawEventType ? truncateText(rawEventType, 64) : undefined;

  const fields: HelaNotificationField[] = [];
  const pushField = (
    label: string,
    value: string | undefined,
    opts?: { readonly tone?: HelaNotificationFieldTone; readonly mono?: boolean }
  ): void => {
    if (fields.length >= 8) return;
    const cleanValue = asString(value);
    if (!cleanValue) return;
    fields.push({
      label: truncateText(label, 24),
      value: truncateText(cleanValue, 120),
      ...(opts?.tone === undefined ? {} : { tone: opts.tone }),
      ...(opts?.mono === undefined ? {} : { mono: opts.mono }),
    });
  };

  pushField('实例', instance, { mono: true });
  if (ctx) {
    pushField('触发方式', formatPlainTriggerLabel(ctx));
    if (isChannelTest) {
      const channelName = asString(ctx.channelName);
      const channelId = asString(ctx.channelId);
      const channelLabel =
        channelName && channelId && channelName !== channelId
          ? `${channelName} (${channelId})`
          : (channelName ?? channelId);
      pushField('渠道', channelLabel, { mono: true });
    } else {
      pushField('任务', subjectLabel, { mono: true });
    }
    pushField('模型', ctx.modelId, { mono: true });
    if (ctx.durationMs !== undefined) {
      const durationText =
        ctx.timeoutMs !== undefined
          ? `${formatDurationMs(ctx.durationMs)} / ${formatDurationMs(ctx.timeoutMs)}`
          : formatDurationMs(ctx.durationMs);
      pushField('耗时', durationText, {
        mono: true,
        ...(ctx.event === 'timeout' ? { tone: 'warning' as const } : {}),
      });
    }
    if (ctx.toolCallsCompleted !== undefined && ctx.toolCallsCompleted > 0) {
      const notifySuffix =
        ctx.agentNotifySentCount !== undefined && ctx.agentNotifySentCount > 0
          ? `（通知 ${ctx.agentNotifySentCount} 次）`
          : '';
      pushField('工具调用', `${ctx.toolCallsCompleted} 次${notifySuffix}`);
    } else if (ctx.agentNotifySentCount !== undefined && ctx.agentNotifySentCount > 0) {
      pushField('已发通知', `${ctx.agentNotifySentCount} 次`);
    }
  }
  pushField('任务 ID', effectiveTaskId, { mono: true });

  const actions: HelaNotificationAction[] = [];
  if (safeTaskUrl) {
    actions.push({
      label: '打开运行日志',
      url: safeTaskUrl,
      style: 'primary',
    });
  }

  return {
    version: 1,
    sender,
    ...(subject === undefined ? {} : { subject }),
    ...(summary === undefined ? {} : { summary }),
    ...(eventType === undefined ? {} : { eventType }),
    occurredAt: new Date(nowMs).toISOString(),
    ...(fields.length > 0 ? { fields } : {}),
    ...(actions.length > 0 ? { actions } : {}),
  };
}

function formatSubjectLabel(context: NotificationContext, fallbackTaskId?: string): string {
  const app = asString(context.appName) ?? asString(context.appId);
  const taskName = asString(context.taskName);
  if (app) {
    const withTask = taskName ? `${app} / ${taskName}` : app;
    return context.releaseVersion ? `${withTask}@${context.releaseVersion}` : withTask;
  }
  const title = asString(context.taskTitle);
  if (title) return title;
  return asString(context.taskId) ?? asString(fallbackTaskId) ?? 'unknown-task';
}

function formatSourceFooter(
  context: NotificationContext,
  taskId: string | undefined,
  format: 'markdown' | 'text'
): string | undefined {
  const service = asString(context.serviceName) ?? 'Sage';
  const instance = asString(context.instanceName);
  const effectiveTaskId = asString(context.taskId) ?? asString(taskId);
  const taskUrl = buildTaskUrl(context.publicUrl, effectiveTaskId);
  const app = asString(context.appName) ?? asString(context.appId);
  const taskName = asString(context.taskName);
  const subject = app
    ? (() => {
        const withTask = taskName ? `${app} / ${taskName}` : app;
        return context.releaseVersion ? `${withTask}@${context.releaseVersion}` : withTask;
      })()
    : asString(context.taskTitle);
  const triggerSuffix =
    context.triggerSource === 'schedule'
      ? (context.scheduleId ? ` (schedule:${context.scheduleId})` : ' (schedule)')
      : context.triggerSource
        ? ` (${context.triggerSource})`
        : '';

  const parts: string[] = [instance ? `${service} (${instance})` : service];
  if (subject) parts.push(`${subject}${triggerSuffix}`);
  else if (triggerSuffix) parts.push(triggerSuffix.trim());
  if (effectiveTaskId) parts.push(format === 'markdown' ? `\`${effectiveTaskId}\`` : effectiveTaskId);
  if (taskUrl) parts.push(format === 'markdown' ? `[查看任务](${taskUrl})` : taskUrl);
  if (parts.length === 0) return undefined;
  return format === 'markdown'
    ? `\n\n---\n> 来源：${parts.join(' · ')}`
    : `\n\n---\n来源：${parts.join(' · ')}`;
}

const LIFECYCLE_EVENT_LABELS: Record<NotificationLifecycleEvent, string> = {
  succeeded: '任务完成',
  failed: '任务失败',
  timeout: '任务超时/取消',
  effect_unknown: '任务状态未明',
};

export function formatLifecycleNotification(input: {
  readonly event: NotificationLifecycleEvent;
  readonly severity: NotifySeverityLevel;
  readonly taskId: string;
  readonly context: Omit<NotificationContext, 'event' | 'triggerKind' | 'taskId'>;
  readonly errorCode?: string;
  readonly detail: string;
}): NotificationMessage {
  const service = asString(input.context.serviceName) ?? 'Sage';
  const instance = asString(input.context.instanceName) ?? 'local';
  const fullContext: NotificationContext = {
    ...input.context,
    serviceName: service,
    instanceName: instance,
    taskId: input.taskId,
    triggerKind: 'lifecycle',
    event: input.event,
  };
  const subject = formatSubjectLabel(fullContext, input.taskId);
  const eventLabel = LIFECYCLE_EVENT_LABELS[input.event];
  const title = truncateText(`${eventLabel}：${subject}`.replace(/[\r\n]+/g, ' '), 180);
  const taskUrl = buildTaskUrl(fullContext.publicUrl, input.taskId);

  const lines: string[] = [
    `- **实例**：\`${service} (${instance})\` · **触发**：${formatTriggerLabel(fullContext)}`,
    `- **任务**：\`${subject}\`${fullContext.modelId ? ` · **模型**：\`${fullContext.modelId}\`` : ''}`,
  ];
  if (fullContext.durationMs !== undefined || fullContext.toolCallsCompleted !== undefined) {
    const execParts: string[] = [];
    if (fullContext.durationMs !== undefined) {
      execParts.push(
        fullContext.timeoutMs !== undefined
          ? `耗时 \`${formatDurationMs(fullContext.durationMs)}\` / 上限 \`${formatDurationMs(fullContext.timeoutMs)}\``
          : `耗时 \`${formatDurationMs(fullContext.durationMs)}\``
      );
    }
    if (fullContext.toolCallsCompleted !== undefined && fullContext.toolCallsCompleted > 0) {
      const notifyNote =
        fullContext.agentNotifySentCount !== undefined && fullContext.agentNotifySentCount > 0
          ? `（已调 \`notify_send\` ${fullContext.agentNotifySentCount} 次）`
          : '';
      execParts.push(`已完成 \`${fullContext.toolCallsCompleted}\` 次工具调用${notifyNote}`);
    } else if (fullContext.agentNotifySentCount !== undefined && fullContext.agentNotifySentCount > 0) {
      execParts.push(`已调 \`notify_send\` ${fullContext.agentNotifySentCount} 次`);
    }
    if (execParts.length > 0) lines.push(`- **执行**：${execParts.join('，')}`);
  }
  const cleanDetail = input.detail.trim().slice(0, 400);
  if (input.event === 'succeeded') {
    lines.push(`- **结果**：${cleanDetail || '执行成功'}`);
  } else {
    const reason = input.errorCode ? `\`${input.errorCode}\`${cleanDetail ? ` — ${cleanDetail}` : ''}` : cleanDetail;
    lines.push(`- **原因**：${reason || eventLabel}`);
  }
  lines.push(`- **定位**：\`${input.taskId}\`${taskUrl ? ` · [打开运行日志](${taskUrl})` : ''}`);

  return {
    severity: input.severity,
    title,
    message: lines.join('\n'),
    taskId: input.taskId,
    context: fullContext,
  };
}

export function formatChannelTestNotification(input: {
  readonly channelId: string;
  readonly channelName: string;
  readonly channelKind: NotifyAdapterKind;
  readonly instanceName: string;
  readonly publicUrl?: string;
  readonly title?: string;
  readonly message?: string;
}): NotificationMessage {
  const title = truncateText((asString(input.title) ?? `渠道测试：${input.channelName}`).replace(/[\r\n]+/g, ' '), 200);
  const defaultLines = [
    `- **实例**：\`Sage (${input.instanceName})\`${input.publicUrl ? ` · ${input.publicUrl}` : ''}`,
    `- **渠道**：\`${input.channelName}\`（ID: \`${input.channelId}\`，类型: \`${input.channelKind}\`）`,
    '- **说明**：连通性测试消息，通道收信正常。',
  ];
  const message = asString(input.message) ?? defaultLines.join('\n');
  return {
    severity: 'info',
    title,
    message,
    context: {
      serviceName: 'Sage',
      instanceName: input.instanceName,
      ...(input.publicUrl === undefined ? {} : { publicUrl: input.publicUrl }),
      channelId: input.channelId,
      channelName: input.channelName,
      triggerKind: 'test',
    },
  };
}

export function buildChannelRequest(
  channel: NotificationAdapterChannel,
  message: NotificationMessage,
  nowMs = Date.now()
): BuiltNotificationRequest {
  const cfg = channel.config;
  const ctx = message.context;
  const effectiveTaskId = message.taskId ?? ctx?.taskId;
  const taskUrl = buildTaskUrl(ctx?.publicUrl, effectiveTaskId);
  const groupKey = deriveNotificationGroupKey(ctx);
  const tags = deriveNotificationTags(ctx);
  const preview = `[${message.severity.toUpperCase()}] ${message.title}: ${message.message}`.slice(0, 500);

  if (channel.kind === 'hela') {
    const baseUrl = asString(cfg['baseUrl'])?.replace(/\/+$/, '');
    const url = asString(cfg['url']) ?? (baseUrl ? `${baseUrl}/api/v1/messages` : undefined);
    if (!url) throw new Error('NOTIFY_CHANNEL_CONFIG_INVALID: hela channel requires baseUrl or url');
    const apiKey = asString(cfg['apiKey']);
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...asHeaders(cfg['headers']),
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const level =
      ctx?.event === 'succeeded'
        ? 'success'
        : message.severity === 'critical'
          ? 'error'
          : message.severity === 'warning'
            ? 'warning'
            : 'info';
    const source = normalizeServiceName(ctx?.serviceName);
    const meta = buildHelaMeta(message, ctx, effectiveTaskId, taskUrl, nowMs);
    const body = JSON.stringify({
      title: truncateText(message.title.replace(/[\r\n]+/g, ' ').trim(), 200),
      content: message.message,
      format: 'markdown',
      level,
      source,
      ...(groupKey ? { groupKey } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      meta,
    });
    return { url, method: 'POST', headers, body, payloadPreview: preview };
  }

  if (channel.kind === 'feishu' || channel.kind === 'dingtalk') {
    const footer = ctx?.triggerKind === 'agent_alert' ? formatSourceFooter(ctx, effectiveTaskId, 'text') : undefined;
    let textContent = `[${message.severity.toUpperCase()}] ${message.title}\n${message.message}`;
    if (footer) {
      textContent += footer;
    } else {
      if (effectiveTaskId && !textContent.includes(effectiveTaskId)) textContent += `\nTask: ${effectiveTaskId}`;
      if (taskUrl && !textContent.includes(taskUrl)) textContent += `\nURL: ${taskUrl}`;
    }

    if (channel.kind === 'feishu') {
      const url = asString(cfg['webhookUrl']) ?? asString(cfg['url']);
      if (!url) throw new Error('NOTIFY_CHANNEL_CONFIG_INVALID: feishu channel requires webhookUrl');
      const secret = asString(cfg['secret']);
      const payload: Record<string, unknown> = {
        msg_type: 'text',
        content: { text: textContent },
      };
      if (secret) {
        const timestamp = String(Math.floor(nowMs / 1000));
        const stringToSign = `${timestamp}\n${secret}`;
        payload['timestamp'] = timestamp;
        payload['sign'] = createHmac('sha256', stringToSign).digest('base64');
      }
      return {
        url,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        payloadPreview: preview,
      };
    }

    const baseWebhook = asString(cfg['webhookUrl']) ?? asString(cfg['url']);
    if (!baseWebhook) throw new Error('NOTIFY_CHANNEL_CONFIG_INVALID: dingtalk channel requires webhookUrl');
    const secret = asString(cfg['secret']);
    let url = baseWebhook;
    if (secret) {
      const timestamp = String(nowMs);
      const stringToSign = `${timestamp}\n${secret}`;
      const sign = encodeURIComponent(createHmac('sha256', secret).update(stringToSign).digest('base64'));
      const sep = url.includes('?') ? '&' : '?';
      url = `${url}${sep}timestamp=${timestamp}&sign=${sign}`;
    }
    const body = JSON.stringify({
      msgtype: 'text',
      text: { content: textContent },
    });
    return {
      url,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
      payloadPreview: preview,
    };
  }

  const url = asString(cfg['url']);
  if (!url) throw new Error('NOTIFY_CHANNEL_CONFIG_INVALID: webhook channel requires url');
  const method = asString(cfg['method'])?.toUpperCase() ?? 'POST';
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...asHeaders(cfg['headers']),
  };
  const body = JSON.stringify({
    severity: message.severity,
    title: message.title,
    message: message.message,
    ...(effectiveTaskId ? { taskId: effectiveTaskId } : {}),
    ...(message.metadata ? { metadata: message.metadata } : {}),
    ...(ctx ? { context: { ...ctx, ...(taskUrl ? { taskUrl } : {}) } } : {}),
    ...(groupKey ? { groupKey } : {}),
    ...(tags.length > 0 ? { tags } : {}),
    timestamp: new Date(nowMs).toISOString(),
  });
  return { url, method, headers, body, payloadPreview: preview };
}

export async function sendNotification(
  channel: NotificationAdapterChannel,
  message: NotificationMessage,
  options: {
    readonly urlPolicy: OutboundUrlPolicyOptions;
    readonly scrubber?: SecretScrubber;
    readonly fetchImpl?: typeof fetch;
    readonly timeoutMs?: number;
    readonly nowMs?: number;
  }
): Promise<SendNotificationResult> {
  const safePreview = options.scrubber
    ? options.scrubber.scrub(`[${message.severity.toUpperCase()}] ${message.title}: ${message.message}`.slice(0, 500))
    : `[${message.severity.toUpperCase()}] ${message.title}: ${message.message}`.slice(0, 500);

  let req: BuiltNotificationRequest;
  try {
    req = buildChannelRequest(channel, message, options.nowMs);
    await authorizeOutboundTarget(req.url, options.urlPolicy);
  } catch (cause) {
    const rawMsg = cause instanceof Error ? cause.message : 'Notification target invalid';
    return {
      ok: false,
      status: 'failed',
      errorMessage: options.scrubber ? options.scrubber.scrub(rawMsg) : rawMsg,
      payloadPreview: safePreview,
    };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const res = await fetchFn(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    if (!res.ok) {
      return {
        ok: false,
        status: 'failed',
        httpStatus: res.status,
        errorMessage: `HTTP ${res.status}`,
        payloadPreview: safePreview,
      };
    }
    return {
      ok: true,
      status: 'sent',
      httpStatus: res.status,
      payloadPreview: safePreview,
    };
  } catch (cause) {
    const rawMsg = cause instanceof Error ? cause.message : 'Notification delivery failed';
    return {
      ok: false,
      status: 'failed',
      errorMessage: options.scrubber ? options.scrubber.scrub(rawMsg) : rawMsg,
      payloadPreview: safePreview,
    };
  }
}

export interface NotifyDeliveryHookInput {
  readonly channelId: string;
  readonly severity: NotifySeverityLevel;
  readonly status: 'sent' | 'failed' | 'rate_limited';
  readonly httpStatus?: number;
  readonly errorMessage?: string;
  readonly payloadPreview: string;
}

export function createNotifySendTool(options: {
  readonly channels: readonly NotificationAdapterChannel[];
  readonly maxAlerts: number;
  readonly urlPolicy: OutboundUrlPolicyOptions;
  readonly scrubber?: SecretScrubber;
  readonly taskId?: string;
  readonly context?: Omit<NotificationContext, 'triggerKind'>;
  readonly fetchImpl?: typeof fetch;
  readonly sendImpl?: typeof sendNotification;
  readonly onDelivery?: (record: NotifyDeliveryHookInput) => Promise<void> | void;
}): RuntimeToolBinding {
  const byId = new Map(options.channels.map((c) => [c.id, c]));
  let sentCount = 0;

  return {
    name: 'notify_send',
    capabilityRef: RUNTIME_NOTIFY_CAPABILITY_REF,
    description: 'Send an alert notification to a bound notification channel during task execution.',
    parameters: {
      type: 'object',
      properties: {
        severity: { type: 'string', enum: ['info', 'warning', 'critical'] },
        title: { type: 'string' },
        message: { type: 'string' },
        channelId: { type: 'string', description: 'Optional specific bound channel ID' },
      },
      required: ['severity', 'title', 'message'],
      additionalProperties: false,
    },
    execute: async (rawInput: unknown): Promise<RuntimeToolExecutionResult> => {
      if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
        return {
          content: JSON.stringify({ ok: false, errorCode: 'NOTIFY_INPUT_INVALID', message: 'Input must be an object' }),
          isError: true,
        };
      }
      const rec = rawInput as Record<string, unknown>;
      const severity: NotifySeverityLevel =
        rec['severity'] === 'warning' || rec['severity'] === 'critical' ? rec['severity'] : 'info';
      const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
      const message = typeof rec['message'] === 'string' ? rec['message'].trim() : '';
      const channelId = typeof rec['channelId'] === 'string' && rec['channelId'].trim() ? rec['channelId'].trim() : undefined;

      if (!title || !message) {
        return {
          content: JSON.stringify({ ok: false, errorCode: 'NOTIFY_INPUT_INVALID', message: 'title and message are required' }),
          isError: true,
        };
      }

      const targets = channelId ? (byId.has(channelId) ? [byId.get(channelId)!] : undefined) : options.channels;
      if (!targets || targets.length === 0) {
        return {
          content: JSON.stringify({
            ok: false,
            errorCode: 'NOTIFY_CHANNEL_NOT_GRANTED',
            message: channelId ? `Channel '${channelId}' is not bound to this task` : 'No notification channels bound',
          }),
          isError: true,
        };
      }

      if (sentCount >= options.maxAlerts) {
        const preview = `[${severity.toUpperCase()}] ${title}: ${message}`.slice(0, 500);
        for (const ch of targets) {
          await Promise.resolve(
            options.onDelivery?.({
              channelId: ch.id,
              severity,
              status: 'rate_limited',
              errorMessage: `Rate limit exceeded (max ${options.maxAlerts} alerts per run)`,
              payloadPreview: options.scrubber ? options.scrubber.scrub(preview) : preview,
            })
          ).catch(() => undefined);
        }
        return {
          content: JSON.stringify({
            ok: false,
            errorCode: 'NOTIFY_RATE_LIMITED',
            message: `Agent alert rate limit exceeded (${options.maxAlerts})`,
          }),
          isError: true,
        };
      }

      sentCount += 1;
      const sendFn = options.sendImpl ?? sendNotification;
      const results: Array<{ channelId: string; status: 'sent' | 'failed'; httpStatus?: number; errorMessage?: string }> = [];
      for (const ch of targets) {
        const messageContext: NotificationContext | undefined = options.context
          ? {
              ...options.context,
              ...(options.taskId ? { taskId: options.taskId } : {}),
              triggerKind: 'agent_alert',
              channelId: ch.id,
              channelName: ch.name,
            }
          : undefined;
        const res = await sendFn(
          ch,
          {
            severity,
            title,
            message,
            ...(options.taskId ? { taskId: options.taskId } : {}),
            ...(messageContext === undefined ? {} : { context: messageContext }),
          },
          {
            urlPolicy: options.urlPolicy,
            ...(options.scrubber ? { scrubber: options.scrubber } : {}),
            ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
          }
        );
        await Promise.resolve(
          options.onDelivery?.({
            channelId: ch.id,
            severity,
            status: res.status,
            ...(res.httpStatus === undefined ? {} : { httpStatus: res.httpStatus }),
            ...(res.errorMessage === undefined ? {} : { errorMessage: res.errorMessage }),
            payloadPreview: res.payloadPreview,
          })
        ).catch(() => undefined);
        results.push({
          channelId: ch.id,
          status: res.status,
          ...(res.httpStatus === undefined ? {} : { httpStatus: res.httpStatus }),
          ...(res.errorMessage === undefined ? {} : { errorMessage: res.errorMessage }),
        });
      }

      const anySent = results.some((r) => r.status === 'sent');
      return {
        content: JSON.stringify({ ok: anySent, results }),
        isError: !anySent,
      };
    },
  };
}
