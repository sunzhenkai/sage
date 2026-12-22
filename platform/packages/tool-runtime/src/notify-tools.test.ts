import { describe, expect, it } from 'vitest';
import { SecretScrubber } from './secret-scrubber.js';
import {
  buildChannelRequest,
  createNotifySendTool,
  deriveNotificationGroupKey,
  deriveNotificationTags,
  formatChannelTestNotification,
  formatLifecycleNotification,
  resolveSageInstanceIdentity,
  sendNotification,
} from './notify-tools.js';

describe('notify-tools', () => {
  it('builds requests for webhook, hela, feishu (with sign), and dingtalk (with sign)', () => {
    const msg = { severity: 'warning' as const, title: 'Disk Full', message: '95% used', taskId: 't-1' };

    const webhook = buildChannelRequest(
      { id: 'wh', name: 'WH', kind: 'webhook', config: { url: 'https://hooks.example.invalid/wh' } },
      msg,
      1_700_000_000_000
    );
    expect(webhook.url).toBe('https://hooks.example.invalid/wh');
    expect(JSON.parse(webhook.body)).toMatchObject({ severity: 'warning', title: 'Disk Full', taskId: 't-1' });

    const hela = buildChannelRequest(
      { id: 'h', name: 'Hela', kind: 'hela', config: { baseUrl: 'http://hela.lan', apiKey: 'tok' } },
      msg,
      1_700_000_000_000
    );
    expect(hela.url).toBe('http://hela.lan/api/v1/messages');
    expect(hela.headers['Authorization']).toBe('Bearer tok');
    expect(JSON.parse(hela.body)).toMatchObject({
      title: 'Disk Full',
      content: '95% used',
      format: 'markdown',
      level: 'warning',
      severity: 'warning',
      source: 'sage',
      taskId: 't-1',
    });

    const helaCrit = buildChannelRequest(
      { id: 'h', name: 'Hela', kind: 'hela', config: { baseUrl: 'http://hela.lan' } },
      { severity: 'critical', title: 'Alert', message: 'Boom' },
      1_700_000_000_000
    );
    expect(JSON.parse(helaCrit.body)).toMatchObject({ format: 'markdown', level: 'error', severity: 'critical' });

    const helaInfo = buildChannelRequest(
      { id: 'h', name: 'Hela', kind: 'hela', config: { baseUrl: 'http://hela.lan' } },
      { severity: 'info', title: 'OK', message: 'All good' },
      1_700_000_000_000
    );
    expect(JSON.parse(helaInfo.body)).toMatchObject({ format: 'markdown', level: 'info', severity: 'info' });

    const feishu = buildChannelRequest(
      { id: 'fs', name: 'Feishu', kind: 'feishu', config: { webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc', secret: 'sec' } },
      msg,
      1_700_000_000_000
    );
    const fsBody = JSON.parse(feishu.body);
    expect(fsBody.msg_type).toBe('text');
    expect(fsBody.sign).toBeTypeOf('string');

    const ding = buildChannelRequest(
      { id: 'dt', name: 'DingTalk', kind: 'dingtalk', config: { webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=abc', secret: 'sec' } },
      msg,
      1_700_000_000_000
    );
    expect(ding.url).toContain('&timestamp=1700000000000&sign=');
  });

  it('rejects private/metadata URLs via SSRF policy and scrubs secrets on error', async () => {
    const scrubber = new SecretScrubber();
    scrubber.register('hook_secret', 'secret-value-9911');
    const res = await sendNotification(
      { id: 'bad', name: 'Bad', kind: 'webhook', config: { url: 'http://169.254.169.254/secret-value-9911' } },
      { severity: 'info', title: 'Test', message: 'hi secret-value-9911' },
      { urlPolicy: { deploymentMode: 'local', localAllowlist: '*.lan' }, scrubber }
    );
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.payloadPreview).toContain('[REDACTED:vault:hook_secret]');
  });

  it('enforces maxAlerts rate limit in notify_send tool and records deliveries', async () => {
    const statuses: string[] = [];
    const tool = createNotifySendTool({
      channels: [{ id: 'hela-main', name: 'Hela', kind: 'hela', config: { baseUrl: 'http://hela.lan' } }],
      maxAlerts: 1,
      urlPolicy: { deploymentMode: 'local', localAllowlist: '*.lan' },
      sendImpl: async () => ({ ok: true, status: 'sent', httpStatus: 200, payloadPreview: 'ok' }),
      onDelivery: (rec) => { statuses.push(rec.status); },
    });

    const first = await tool.execute({ severity: 'info', title: 'A1', message: 'm1' }, new AbortController().signal);
    expect(first.isError).toBe(false);

    const second = await tool.execute({ severity: 'critical', title: 'A2', message: 'm2' }, new AbortController().signal);
    expect(second.isError).toBe(true);
    expect(JSON.parse(second.content).errorCode).toBe('NOTIFY_RATE_LIMITED');
    expect(statuses).toEqual(['sent', 'rate_limited']);
  });

  it('formats lifecycle notifications with instance, app, progress, and console link across channels', () => {
    const msg = formatLifecycleNotification({
      event: 'timeout',
      severity: 'warning',
      taskId: 'pkg-123',
      context: {
        instanceName: 'lnv',
        publicUrl: 'http://sage.lan/',
        appId: 'public-host-guard',
        releaseVersion: '2.2.2',
        triggerSource: 'manual',
        modelId: 'glm-5.3-flash',
        durationMs: 298_000,
        timeoutMs: 300_000,
        toolCallsCompleted: 29,
        agentNotifySentCount: 1,
      },
      errorCode: 'ACTIVITY_CANCELLED_OR_TIMED_OUT',
      detail: 'TASK_SLICE_CANCELLED',
    });

    expect(msg.title).toBe('[Sage · lnv] 任务超时/取消：public-host-guard@2.2.2');
    expect(msg.message).toContain('Sage (lnv)');
    expect(msg.message).toContain('public-host-guard@2.2.2');
    expect(msg.message).toContain('glm-5.3-flash');
    expect(msg.message).toContain('298.0s');
    expect(msg.message).toContain('300.0s');
    expect(msg.message).toContain('29');
    expect(msg.message).toContain('notify_send');
    expect(msg.message).toContain('http://sage.lan/tasks/pkg-123');

    const hela = buildChannelRequest(
      { id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'http://hela.lan' } },
      msg
    );
    const helaBody = JSON.parse(hela.body);
    expect(helaBody).toMatchObject({
      title: '[Sage · lnv] 任务超时/取消：public-host-guard@2.2.2',
      format: 'markdown',
      level: 'warning',
      groupKey: 'sage:lnv:public-host-guard:lifecycle',
      tags: ['sage', 'lnv', 'public-host-guard', 'timeout'],
    });
    expect(helaBody.content).not.toContain('来源：');

    const okMsg = formatLifecycleNotification({
      event: 'succeeded',
      severity: 'info',
      taskId: 'pkg-sched-guard-1',
      context: {
        instanceName: 'lnv',
        publicUrl: 'http://sage.lan',
        appId: 'public-host-guard',
        releaseVersion: '2.2.3',
        triggerSource: 'schedule',
        scheduleId: 'public-host-guard-hourly',
        durationMs: 42_500,
      },
      detail: 'Slice 1 执行完成',
    });
    const helaOk = JSON.parse(
      buildChannelRequest({ id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'http://hela.lan' } }, okMsg).body
    );
    expect(helaOk.level).toBe('success');
    expect(helaOk.content).toContain('schedule:public-host-guard-hourly');

    const webhook = JSON.parse(
      buildChannelRequest({ id: 'wh', name: 'WH', kind: 'webhook', config: { url: 'https://hooks.example.invalid/wh' } }, msg).body
    );
    expect(webhook.groupKey).toBe('sage:lnv:public-host-guard:lifecycle');
    expect(webhook.context.taskUrl).toBe('http://sage.lan/tasks/pkg-123');
  });

  it('appends automatic source footer and metadata for agent notify_send alerts and test notifications', async () => {
    let capturedBody = '';
    const tool = createNotifySendTool({
      channels: [{ id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'http://hela.lan' } }],
      maxAlerts: 2,
      urlPolicy: { deploymentMode: 'local', localAllowlist: '*.lan' },
      taskId: 'pkg-abc',
      context: {
        instanceName: 'lnv',
        publicUrl: 'http://sage.lan',
        appId: 'public-host-guard',
        releaseVersion: '2.2.3',
        triggerSource: 'schedule',
        scheduleId: 'public-host-guard-hourly',
      },
      sendImpl: async (ch, m) => {
        capturedBody = buildChannelRequest(ch, m).body;
        return { ok: true, status: 'sent', httpStatus: 201, payloadPreview: 'ok' };
      },
    });

    const res = await tool.execute({ severity: 'info', title: '公网安全巡检', message: '一切正常' }, new AbortController().signal);
    expect(res.isError).toBe(false);
    const parsed = JSON.parse(capturedBody);
    expect(parsed.title).toBe('公网安全巡检');
    expect(parsed.content).toContain('一切正常');
    expect(parsed.content).toContain('> 来源：Sage (lnv) · public-host-guard@2.2.3 (schedule:public-host-guard-hourly) · `pkg-abc` · [查看任务](http://sage.lan/tasks/pkg-abc)');
    expect(parsed.groupKey).toBe('sage:lnv:public-host-guard:agent');
    expect(parsed.tags).toEqual(['sage', 'lnv', 'public-host-guard', 'agent_alert']);

    const testMsg = formatChannelTestNotification({
      channelId: 'hela-ops',
      channelName: 'Hela Ops',
      channelKind: 'hela',
      instanceName: 'lnv',
      publicUrl: 'http://sage.lan',
    });
    expect(testMsg.title).toBe('[Sage · lnv] 渠道测试：Hela Ops');
    expect(deriveNotificationGroupKey(testMsg.context)).toBe('sage:lnv:hela-ops:test');
    expect(deriveNotificationTags({ instanceName: ' lnv ', tags: ['#ops', '__untagged__', 'a,b'] })).toEqual(['sage', 'lnv', 'ops', 'a-b']);
    expect(resolveSageInstanceIdentity({ SAGE_INSTANCE_NAME: 'msa', SAGE_PUBLIC_URL: 'http://sage.work.lan/' })).toEqual({
      instanceName: 'msa',
      publicUrl: 'http://sage.work.lan',
    });
  });

  it('includes taskName in lifecycle/alert subject, tags, and isolates groupKey per subtask/schedule', () => {
    const premarketFail = formatLifecycleNotification({
      event: 'failed',
      severity: 'critical',
      taskId: 'pkg-sched-market-pre-1',
      context: {
        instanceName: 'edge-1',
        publicUrl: 'https://sage.example.invalid',
        appId: 'market-schedules',
        taskName: 'premarket-intel',
        releaseVersion: '2.0.0',
        triggerSource: 'schedule',
        scheduleId: 'market-premarket-intel',
      },
      errorCode: 'SLICE_FAILED',
      detail: 'upstream error',
    });
    const eodFail = formatLifecycleNotification({
      event: 'failed',
      severity: 'critical',
      taskId: 'pkg-sched-market-eod-1',
      context: {
        instanceName: 'edge-1',
        publicUrl: 'https://sage.example.invalid',
        appId: 'market-schedules',
        taskName: 'eod-review',
        releaseVersion: '2.0.0',
        triggerSource: 'schedule',
        scheduleId: 'market-eod-review',
      },
      errorCode: 'SLICE_FAILED',
      detail: 'upstream error',
    });

    expect(premarketFail.title).toBe('[Sage · edge-1] 任务失败：market-schedules / premarket-intel@2.0.0');
    expect(eodFail.title).toBe('[Sage · edge-1] 任务失败：market-schedules / eod-review@2.0.0');
    expect(deriveNotificationGroupKey(premarketFail.context)).toBe('sage:edge-1:market-schedules:market-premarket-intel:lifecycle');
    expect(deriveNotificationGroupKey(eodFail.context)).toBe('sage:edge-1:market-schedules:market-eod-review:lifecycle');
    expect(deriveNotificationGroupKey(premarketFail.context)).not.toBe(deriveNotificationGroupKey(eodFail.context));
    expect(deriveNotificationTags(premarketFail.context)).toContain('premarket-intel');

    // Manual subtask run isolates groupKey by taskName
    expect(
      deriveNotificationGroupKey({
        instanceName: 'edge-1',
        appId: 'market-schedules',
        taskName: 'weekly-review',
        triggerSource: 'manual',
        triggerKind: 'lifecycle',
      })
    ).toBe('sage:edge-1:market-schedules:weekly-review:lifecycle');
  });
});
