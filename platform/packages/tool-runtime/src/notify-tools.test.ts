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
      { id: 'h', name: 'Hela', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid', apiKey: 'tok' } },
      msg,
      1_700_000_000_000
    );
    expect(hela.url).toBe('https://notify.example.invalid/api/v1/messages');
    expect(hela.headers['Authorization']).toBe('Bearer tok');
    const helaParsed = JSON.parse(hela.body);
    expect(helaParsed).toMatchObject({
      title: 'Disk Full',
      content: '95% used',
      format: 'markdown',
      level: 'warning',
      source: 'Sage',
      meta: {
        version: 1,
        sender: { app: 'Sage', trigger: 'system' },
        subject: { kind: 'task', id: 't-1' },
        summary: '95% used',
        occurredAt: '2023-11-14T22:13:20.000Z',
        fields: [{ label: '任务 ID', value: 't-1', mono: true }],
      },
    });
    expect(helaParsed.severity).toBeUndefined();
    expect(helaParsed.taskId).toBeUndefined();

    const helaCrit = buildChannelRequest(
      { id: 'h', name: 'Hela', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
      { severity: 'critical', title: 'Alert', message: 'Boom' },
      1_700_000_000_000
    );
    const helaCritParsed = JSON.parse(helaCrit.body);
    expect(helaCritParsed).toMatchObject({ format: 'markdown', level: 'error', source: 'Sage' });
    expect(helaCritParsed.severity).toBeUndefined();
    expect(helaCritParsed.meta.subject).toBeUndefined();

    const helaInfo = buildChannelRequest(
      { id: 'h', name: 'Hela', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
      { severity: 'info', title: 'OK', message: 'All good' },
      1_700_000_000_000
    );
    const helaInfoParsed = JSON.parse(helaInfo.body);
    expect(helaInfoParsed).toMatchObject({ format: 'markdown', level: 'info', source: 'Sage' });
    expect(helaInfoParsed.severity).toBeUndefined();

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
        instanceName: 'edge-1',
        publicUrl: 'https://sage.example.invalid/',
        appId: 'host-guard',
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

    expect(msg.title).toBe('任务超时/取消：host-guard@2.2.2');
    expect(msg.message).toContain('Sage (edge-1)');
    expect(msg.message).toContain('host-guard@2.2.2');
    expect(msg.message).toContain('glm-5.3-flash');
    expect(msg.message).toContain('298.0s');
    expect(msg.message).toContain('300.0s');
    expect(msg.message).toContain('29');
    expect(msg.message).toContain('notify_send');
    expect(msg.message).toContain('https://sage.example.invalid/tasks/pkg-123');

    const hela = buildChannelRequest(
      { id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
      msg,
      1_700_000_000_000
    );
    const helaBody = JSON.parse(hela.body);
    expect(helaBody).toMatchObject({
      title: '任务超时/取消：host-guard@2.2.2',
      format: 'markdown',
      level: 'warning',
      source: 'Sage',
      groupKey: 'sage:edge-1:host-guard:lifecycle',
      tags: ['sage', 'edge-1', 'host-guard'],
      meta: {
        version: 1,
        sender: { app: 'Sage', instance: 'edge-1', module: 'host-guard', trigger: 'system' },
        subject: {
          kind: 'task',
          name: 'host-guard@2.2.2',
          host: 'edge-1',
          id: 'pkg-123',
          url: 'https://sage.example.invalid/tasks/pkg-123',
        },
        summary: 'ACTIVITY_CANCELLED_OR_TIMED_OUT — TASK_SLICE_CANCELLED',
        eventType: 'task.timeout',
        occurredAt: '2023-11-14T22:13:20.000Z',
        actions: [{ label: '打开运行日志', url: 'https://sage.example.invalid/tasks/pkg-123', style: 'primary' }],
      },
    });
    expect(helaBody.severity).toBeUndefined();
    expect(helaBody.taskId).toBeUndefined();
    expect(helaBody.meta.fields).toEqual([
      { label: '实例', value: 'edge-1', mono: true },
      { label: '触发方式', value: '手动' },
      { label: '任务', value: 'host-guard@2.2.2', mono: true },
      { label: '模型', value: 'glm-5.3-flash', mono: true },
      { label: '耗时', value: '298.0s / 300.0s', tone: 'warning', mono: true },
      { label: '工具调用', value: '29 次（通知 1 次）' },
      { label: '任务 ID', value: 'pkg-123', mono: true },
    ]);
    expect(helaBody.content).not.toContain('来源：');

    const okMsg = formatLifecycleNotification({
      event: 'succeeded',
      severity: 'info',
      taskId: 'pkg-sched-guard-1',
      context: {
        instanceName: 'edge-1',
        publicUrl: 'https://sage.example.invalid',
        appId: 'host-guard',
        releaseVersion: '2.2.3',
        triggerSource: 'schedule',
        scheduleId: 'host-guard-hourly',
        durationMs: 42_500,
      },
      detail: 'Slice 1 执行完成',
    });
    const helaOk = JSON.parse(
      buildChannelRequest(
        { id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
        okMsg
      ).body
    );
    expect(helaOk.title).toBe('任务完成：host-guard@2.2.3');
    expect(helaOk.level).toBe('success');
    expect(helaOk.tags).toEqual(['sage', 'edge-1', 'host-guard']);
    expect(helaOk.meta.sender.trigger).toBe('schedule');
    expect(helaOk.meta.eventType).toBe('task.succeeded');
    expect(helaOk.meta.summary).toBe('Slice 1 执行完成');
    expect(helaOk.content).toContain('schedule:host-guard-hourly');

    const webhook = JSON.parse(
      buildChannelRequest({ id: 'wh', name: 'WH', kind: 'webhook', config: { url: 'https://hooks.example.invalid/wh' } }, msg).body
    );
    expect(webhook.groupKey).toBe('sage:edge-1:host-guard:lifecycle');
    expect(webhook.context.taskUrl).toBe('https://sage.example.invalid/tasks/pkg-123');
  });

  it('uses structured meta for hela agent_alert without footer while keeping footer for feishu/dingtalk and test metadata', async () => {
    const capturedBodies: Record<string, string> = {};
    const tool = createNotifySendTool({
      channels: [
        { id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
        { id: 'fs-ops', name: 'Feishu Ops', kind: 'feishu', config: { webhookUrl: 'https://hooks.example.invalid/feishu' } },
        { id: 'dt-ops', name: 'DingTalk Ops', kind: 'dingtalk', config: { webhookUrl: 'https://hooks.example.invalid/dingtalk' } },
      ],
      maxAlerts: 2,
      urlPolicy: { deploymentMode: 'local' },
      taskId: 'pkg-abc',
      context: {
        instanceName: 'edge-1',
        publicUrl: 'https://sage.example.invalid',
        appId: 'host-guard',
        releaseVersion: '2.2.3',
        triggerSource: 'schedule',
        scheduleId: 'host-guard-hourly',
      },
      sendImpl: async (ch, m) => {
        capturedBodies[ch.kind] = buildChannelRequest(ch, m, 1_700_000_000_000).body;
        return { ok: true, status: 'sent', httpStatus: 201, payloadPreview: 'ok' };
      },
    });

    const res = await tool.execute({ severity: 'info', title: '公网安全巡检', message: '一切正常' }, new AbortController().signal);
    expect(res.isError).toBe(false);

    const parsedHela = JSON.parse(capturedBodies['hela']!);
    expect(parsedHela.title).toBe('公网安全巡检');
    expect(parsedHela.source).toBe('Sage');
    expect(parsedHela.content).toBe('一切正常');
    expect(parsedHela.content).not.toContain('来源：');
    expect(parsedHela.severity).toBeUndefined();
    expect(parsedHela.taskId).toBeUndefined();
    expect(parsedHela.groupKey).toBe('sage:edge-1:host-guard:agent');
    expect(parsedHela.tags).toEqual(['sage', 'edge-1', 'host-guard']);
    expect(parsedHela.meta).toMatchObject({
      version: 1,
      sender: { app: 'Sage', instance: 'edge-1', module: 'host-guard', trigger: 'agent' },
      subject: {
        kind: 'task',
        name: 'host-guard@2.2.3',
        host: 'edge-1',
        id: 'pkg-abc',
        url: 'https://sage.example.invalid/tasks/pkg-abc',
      },
      summary: '一切正常',
      eventType: 'agent_alert',
      occurredAt: '2023-11-14T22:13:20.000Z',
      actions: [{ label: '打开运行日志', url: 'https://sage.example.invalid/tasks/pkg-abc', style: 'primary' }],
    });

    // Non-Hela channels keep the source footer
    const parsedFeishu = JSON.parse(capturedBodies['feishu']!);
    expect(parsedFeishu.content.text).toContain('来源：Sage (edge-1) · host-guard@2.2.3 (schedule:host-guard-hourly) · pkg-abc · https://sage.example.invalid/tasks/pkg-abc');
    const parsedDing = JSON.parse(capturedBodies['dingtalk']!);
    expect(parsedDing.text.content).toContain('来源：Sage (edge-1) · host-guard@2.2.3 (schedule:host-guard-hourly) · pkg-abc · https://sage.example.invalid/tasks/pkg-abc');

    const testMsg = formatChannelTestNotification({
      channelId: 'hela-ops',
      channelName: 'Hela Ops',
      channelKind: 'hela',
      instanceName: 'edge-1',
      publicUrl: 'https://sage.example.invalid',
    });
    expect(testMsg.title).toBe('渠道测试：Hela Ops');
    expect(deriveNotificationGroupKey(testMsg.context)).toBe('sage:edge-1:hela-ops:test');
    const testHela = JSON.parse(
      buildChannelRequest(
        { id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
        testMsg,
        1_700_000_000_000
      ).body
    );
    expect(testHela.tags).toEqual(['sage', 'edge-1']);
    expect(testHela.meta).toMatchObject({
      version: 1,
      sender: { app: 'Sage', instance: 'edge-1', trigger: 'manual' },
      subject: { kind: 'service', name: 'Hela Ops', host: 'edge-1', id: 'hela-ops', url: 'https://sage.example.invalid' },
      summary: '连通性测试消息，通道收信正常。',
      eventType: 'test',
    });
    expect(testHela.meta.actions).toBeUndefined();

    expect(
      deriveNotificationTags({
        instanceName: ' edge-1 ',
        appId: 'host-guard',
        taskName: 'host-guard',
        triggerKind: 'agent_alert',
        event: 'failed',
        tags: ['#ops', '__untagged__', 'a,b', 'timeout', 'lifecycle', 'succeeded', 'effect_unknown', 'test'],
      })
    ).toEqual(['sage', 'edge-1', 'host-guard', 'ops', 'a-b']);
    expect(resolveSageInstanceIdentity({ SAGE_INSTANCE_NAME: 'node-2', SAGE_PUBLIC_URL: 'https://sage.example.invalid/' })).toEqual({
      instanceName: 'node-2',
      publicUrl: 'https://sage.example.invalid',
    });
  });

  it('omits non-http urls from hela meta subject and actions', () => {
    const req = buildChannelRequest(
      { id: 'hela-ops', name: 'Hela Ops', kind: 'hela', config: { baseUrl: 'https://notify.example.invalid' } },
      {
        severity: 'info',
        title: 'Run Done',
        message: 'Done',
        taskId: 'pkg-unsafe-1',
        context: {
          instanceName: 'edge-1',
          publicUrl: 'javascript:alert(1)',
          appId: 'demo-app',
          triggerKind: 'agent_alert',
        },
      },
      1_700_000_000_000
    );
    const parsed = JSON.parse(req.body);
    expect(parsed.meta.subject.url).toBeUndefined();
    expect(parsed.meta.actions).toBeUndefined();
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

    expect(premarketFail.title).toBe('任务失败：market-schedules / premarket-intel@2.0.0');
    expect(eodFail.title).toBe('任务失败：market-schedules / eod-review@2.0.0');
    expect(deriveNotificationGroupKey(premarketFail.context)).toBe('sage:edge-1:market-schedules:market-premarket-intel:lifecycle');
    expect(deriveNotificationGroupKey(eodFail.context)).toBe('sage:edge-1:market-schedules:market-eod-review:lifecycle');
    expect(deriveNotificationGroupKey(premarketFail.context)).not.toBe(deriveNotificationGroupKey(eodFail.context));
    expect(deriveNotificationTags(premarketFail.context)).toContain('premarket-intel');
    expect(deriveNotificationTags(premarketFail.context)).not.toContain('failed');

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
