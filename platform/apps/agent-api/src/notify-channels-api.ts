import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { SecretBackend } from '@sage/secret-vault';
import {
  NOTIFY_CHANNEL_ID_PATTERN,
  RuntimeEnvValidationError,
  resolveVaultTemplates,
  type NotificationChannelKind,
  type NotificationChannelRecord,
  type NotificationDeliveryRecord,
  type NotificationStore,
  type VaultSecretStore,
} from '@sage/task-domain';
import {
  LOCAL_EGRESS_ALLOWLIST_ENV,
  SecretScrubber,
  formatChannelTestNotification,
  resolveSageInstanceIdentity,
  sendNotification,
  type NotificationAdapterChannel,
  type NotificationMessage,
  type OutboundDeploymentMode,
  type SendNotificationResult,
} from '@sage/tool-runtime';

export interface NotifyPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterNotifyChannelsRoutesOptions {
  readonly tenantId: string;
  readonly store: NotificationStore;
  readonly vaultSecrets?: VaultSecretStore;
  readonly secretBackend?: SecretBackend;
  readonly authenticator: NotifyPrincipalAuthenticator;
  readonly deploymentMode?: OutboundDeploymentMode;
  readonly localAllowlist?: string;
  readonly instanceName?: string;
  readonly publicUrl?: string;
  readonly sendImpl?: (
    channel: NotificationAdapterChannel,
    message: NotificationMessage,
    scrubber: SecretScrubber
  ) => Promise<SendNotificationResult>;
  readonly now?: () => Date;
}

const CHANNEL_KINDS = new Set<NotificationChannelKind>(['webhook', 'hela', 'feishu', 'dingtalk']);
const SENSITIVE_KEY_RE = /(api_?key|secret|token|password|passwd|authorization|credential)/i;
const CREDENTIAL_PREFIXES = ['sk-', 'ghp_', 'github_pat_', 'xoxb-', 'xoxp-', 'AKIA'] as const;
const VAULT_REF_RE = /\{\{vault:[a-zA-Z][a-zA-Z0-9_.-]{0,63}\}\}/;

const sendError = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable: false } });

function assertNoPlaintextSecrets(obj: unknown, path = 'config'): string | undefined {
  if (typeof obj === 'string') {
    if (!VAULT_REF_RE.test(obj) && CREDENTIAL_PREFIXES.some((p) => obj.startsWith(p))) {
      return `Plaintext credential prefix detected at '${path}'; store it in Vault and use {{vault:key}}`;
    }
    return undefined;
  }
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      const err = assertNoPlaintextSecrets(obj[i], `${path}[${i}]`);
      if (err) return err;
    }
    return undefined;
  }
  if (obj && typeof obj === 'object') {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'string' && SENSITIVE_KEY_RE.test(k) && v.trim().length > 0 && !VAULT_REF_RE.test(v)) {
        return `Sensitive field '${path}.${k}' must reference Vault via {{vault:key}} instead of plaintext`;
      }
      const err = assertNoPlaintextSecrets(v, `${path}.${k}`);
      if (err) return err;
    }
  }
  return undefined;
}

function validateChannelConfig(kind: NotificationChannelKind, config: Record<string, unknown>): string | undefined {
  const secretErr = assertNoPlaintextSecrets(config);
  if (secretErr) return secretErr;
  const str = (key: string) => typeof config[key] === 'string' && (config[key] as string).trim().length > 0;
  if (kind === 'webhook' && !str('url')) return 'webhook channel requires config.url';
  if (kind === 'hela' && !str('baseUrl') && !str('url')) return 'hela channel requires config.baseUrl or config.url';
  if ((kind === 'feishu' || kind === 'dingtalk') && !str('webhookUrl') && !str('url')) {
    return `${kind} channel requires config.webhookUrl`;
  }
  return undefined;
}

export function registerNotifyChannelsRoutes(app: FastifyInstance, options: RegisterNotifyChannelsRoutesOptions): void {
  const now = options.now ?? (() => new Date());
  const deploymentMode: OutboundDeploymentMode = options.deploymentMode ?? 'local';
  const localAllowlist = options.localAllowlist ?? process.env[LOCAL_EGRESS_ALLOWLIST_ENV];

  const authenticate = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.authenticator.authenticateRequest?.(request);
    if (principal === undefined || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'AUTHENTICATION_REQUIRED', 'Authenticated tenant principal is required');
      return undefined;
    }
    return principal;
  };

  app.get<{ Querystring: { enabled?: string } }>('/v1/notify-channels', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    let items = await options.store.listNotificationChannels(options.tenantId);
    if (request.query.enabled === 'true') items = items.filter((c) => c.enabled);
    else if (request.query.enabled === 'false') items = items.filter((c) => !c.enabled);
    return reply.code(200).send({ schemaVersion: 'NotificationChannelList.v1', items });
  });

  app.get<{ Params: { id: string } }>('/v1/notify-channels/:id', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const channel = await options.store.getNotificationChannel(options.tenantId, request.params.id);
    if (channel === undefined) {
      return sendError(reply, 404, 'NOTIFY_CHANNEL_NOT_FOUND', `Notification channel '${request.params.id}' was not found`);
    }
    return reply.code(200).send({ channel });
  });

  app.post<{ Body: unknown }>('/v1/notify-channels', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'body must be a JSON object');
    }
    const id = typeof body['id'] === 'string' ? body['id'].trim() : '';
    if (!NOTIFY_CHANNEL_ID_PATTERN.test(id)) {
      return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'id must match ^[a-z0-9][a-z0-9-]{0,63}$');
    }
    const existing = await options.store.getNotificationChannel(options.tenantId, id);
    if (existing !== undefined) {
      return sendError(reply, 409, 'NOTIFY_CHANNEL_ALREADY_EXISTS', `Notification channel '${id}' already exists`);
    }
    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : '';
    if (!name) return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'name is required');
    const kind = typeof body['kind'] === 'string' && CHANNEL_KINDS.has(body['kind'] as NotificationChannelKind)
      ? (body['kind'] as NotificationChannelKind)
      : undefined;
    if (!kind) return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'kind must be webhook, hela, feishu, or dingtalk');
    const config = body['config'];
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'config must be a JSON object');
    }
    const cfgErr = validateChannelConfig(kind, config as Record<string, unknown>);
    if (cfgErr) return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', cfgErr);

    const channel: NotificationChannelRecord = await options.store.upsertNotificationChannel(
      options.tenantId,
      id,
      {
        name,
        kind,
        config: config as Readonly<Record<string, unknown>>,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : true,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(201).send({ channel });
  });

  app.put<{ Params: { id: string }; Body: unknown }>('/v1/notify-channels/:id', async (request, reply) => {
    const principal = authenticate(request, reply);
    if (!principal) return;
    const existing = await options.store.getNotificationChannel(options.tenantId, request.params.id);
    if (existing === undefined) {
      return sendError(reply, 404, 'NOTIFY_CHANNEL_NOT_FOUND', `Notification channel '${request.params.id}' was not found`);
    }
    const body = request.body as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'body must be a JSON object');
    }
    const name = typeof body['name'] === 'string' && body['name'].trim() ? body['name'].trim() : existing.name;
    const kind = body['kind'] === undefined
      ? existing.kind
      : CHANNEL_KINDS.has(body['kind'] as NotificationChannelKind)
        ? (body['kind'] as NotificationChannelKind)
        : undefined;
    if (!kind) return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'kind must be webhook, hela, feishu, or dingtalk');
    const config = body['config'] === undefined ? existing.config : body['config'];
    if (!config || typeof config !== 'object' || Array.isArray(config)) {
      return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', 'config must be a JSON object');
    }
    const cfgErr = validateChannelConfig(kind, config as Record<string, unknown>);
    if (cfgErr) return sendError(reply, 400, 'NOTIFY_CHANNEL_INVALID', cfgErr);

    const channel = await options.store.upsertNotificationChannel(
      options.tenantId,
      existing.id,
      {
        name,
        kind,
        config: config as Readonly<Record<string, unknown>>,
        enabled: typeof body['enabled'] === 'boolean' ? body['enabled'] : existing.enabled,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(200).send({ channel });
  });

  app.delete<{ Params: { id: string } }>('/v1/notify-channels/:id', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const deleted = await options.store.deleteNotificationChannel(options.tenantId, request.params.id);
    if (!deleted) {
      return sendError(reply, 404, 'NOTIFY_CHANNEL_NOT_FOUND', `Notification channel '${request.params.id}' was not found`);
    }
    return reply.code(200).send({ deleted: true, id: request.params.id });
  });

  app.post<{ Params: { id: string }; Body: unknown }>('/v1/notify-channels/:id/test', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const channel = await options.store.getNotificationChannel(options.tenantId, request.params.id);
    if (channel === undefined) {
      return sendError(reply, 404, 'NOTIFY_CHANNEL_NOT_FOUND', `Notification channel '${request.params.id}' was not found`);
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const customTitle = typeof body['title'] === 'string' && body['title'].trim() ? body['title'].trim() : undefined;
    const customMessage = typeof body['message'] === 'string' && body['message'].trim() ? body['message'].trim() : undefined;
    const defaultIdentity = resolveSageInstanceIdentity();
    const instanceName = options.instanceName?.trim() || defaultIdentity.instanceName;
    const publicUrl = options.publicUrl?.trim().replace(/\/+$/, '') || defaultIdentity.publicUrl;

    const scrubber = new SecretScrubber();
    const lookupSecret = async (name: string): Promise<string | undefined> => {
      if (!options.vaultSecrets || !options.secretBackend) return undefined;
      const sealed = await options.vaultSecrets.getVaultSecretValue(options.tenantId, name);
      if (!sealed) return undefined;
      return options.secretBackend.open({ ciphertext: sealed.ciphertext, keyVersion: sealed.keyVersion });
    };

    let resolvedConfig: Readonly<Record<string, unknown>>;
    try {
      const resolved = await resolveVaultTemplates(channel.config, lookupSecret);
      for (const s of resolved.usedSecrets) scrubber.register(s.name, s.plaintext);
      resolvedConfig = resolved.value;
    } catch (cause) {
      if (cause instanceof RuntimeEnvValidationError) {
        return sendError(reply, 409, cause.code, cause.message);
      }
      throw cause;
    }

    const adapterChannel: NotificationAdapterChannel = {
      id: channel.id,
      name: channel.name,
      kind: channel.kind,
      config: resolvedConfig,
    };
    const msg: NotificationMessage = formatChannelTestNotification({
      channelId: channel.id,
      channelName: channel.name,
      channelKind: channel.kind,
      instanceName,
      ...(publicUrl === undefined ? {} : { publicUrl }),
      ...(customTitle === undefined ? {} : { title: customTitle }),
      ...(customMessage === undefined ? {} : { message: customMessage }),
    });
    const result = options.sendImpl
      ? await options.sendImpl(adapterChannel, msg, scrubber)
      : await sendNotification(adapterChannel, msg, {
          urlPolicy: { deploymentMode, ...(localAllowlist ? { localAllowlist } : {}) },
          scrubber,
        });

    const delivery: NotificationDeliveryRecord = await options.store.appendNotificationDelivery(options.tenantId, {
      id: `dlv_${randomUUID()}`,
      channelId: channel.id,
      triggerKind: 'test',
      severity: 'info',
      status: result.status,
      ...(result.httpStatus === undefined ? {} : { httpStatus: result.httpStatus }),
      ...(result.errorMessage === undefined ? {} : { errorMessage: result.errorMessage }),
      payloadPreview: result.payloadPreview,
      createdAt: now().toISOString(),
    });
    return reply.code(result.ok ? 200 : 502).send({ ok: result.ok, delivery });
  });

  app.get<{ Querystring: { taskId?: string; channelId?: string; limit?: string } }>('/v1/notify-deliveries', async (request, reply) => {
    if (!authenticate(request, reply)) return;
    const limit = Math.min(Math.max(Number(request.query.limit ?? 50) || 50, 1), 200);
    const items = await options.store.listNotificationDeliveries(options.tenantId, {
      ...(request.query.taskId ? { taskId: request.query.taskId } : {}),
      ...(request.query.channelId ? { channelId: request.query.channelId } : {}),
      limit,
    });
    return reply.code(200).send({ schemaVersion: 'NotificationDeliveryList.v1', items });
  });
}
