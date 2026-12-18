import { createHmac } from 'node:crypto';
import type { RuntimeToolBinding, RuntimeToolExecutionResult } from './net-probe.js';
import type { SecretScrubber } from './secret-scrubber.js';
import { authorizeOutboundTarget, type OutboundUrlPolicyOptions } from './ssrf-policy.js';

export const RUNTIME_NOTIFY_CAPABILITY_REF = 'capability://runtime-notify/v1' as const;

export type NotifyAdapterKind = 'webhook' | 'hela' | 'feishu' | 'dingtalk';
export type NotifySeverityLevel = 'info' | 'warning' | 'critical';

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

export function buildChannelRequest(
  channel: NotificationAdapterChannel,
  message: NotificationMessage,
  nowMs = Date.now()
): BuiltNotificationRequest {
  const cfg = channel.config;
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
    const level = message.severity === 'critical' ? 'error' : message.severity === 'warning' ? 'warning' : 'info';
    const body = JSON.stringify({
      title: message.title,
      content: message.message,
      format: 'markdown',
      level,
      severity: message.severity,
      source: 'sage',
      ...(message.taskId ? { taskId: message.taskId } : {}),
    });
    return { url, method: 'POST', headers, body, payloadPreview: preview };
  }

  if (channel.kind === 'feishu') {
    const url = asString(cfg['webhookUrl']) ?? asString(cfg['url']);
    if (!url) throw new Error('NOTIFY_CHANNEL_CONFIG_INVALID: feishu channel requires webhookUrl');
    const secret = asString(cfg['secret']);
    const payload: Record<string, unknown> = {
      msg_type: 'text',
      content: {
        text: `[${message.severity.toUpperCase()}] ${message.title}\n${message.message}${message.taskId ? `\nTask: ${message.taskId}` : ''}`,
      },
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

  if (channel.kind === 'dingtalk') {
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
      text: {
        content: `[${message.severity.toUpperCase()}] ${message.title}\n${message.message}${message.taskId ? `\nTask: ${message.taskId}` : ''}`,
      },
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
    ...(message.taskId ? { taskId: message.taskId } : {}),
    ...(message.metadata ? { metadata: message.metadata } : {}),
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
        const res = await sendFn(
          ch,
          { severity, title, message, ...(options.taskId ? { taskId: options.taskId } : {}) },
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
