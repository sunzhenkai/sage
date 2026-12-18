import { describe, expect, it } from 'vitest';
import { SecretScrubber } from './secret-scrubber.js';
import { buildChannelRequest, createNotifySendTool, sendNotification } from './notify-tools.js';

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
});
