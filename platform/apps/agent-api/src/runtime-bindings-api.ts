import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  RUNTIME_PROFILE_ID_PATTERN,
  type AppRuntimeBindingStore,
  type RunAgentSettingsStore,
  type RuntimeProfileStore,
  type ScheduleRuntimeBindingStore,
} from '@sage/task-domain';
import { previewScheduleRuntimeEnv } from './runtime-env-resolver.js';
import { parseTaskRuntimeEnvInput } from './runtime-profiles-api.js';

export interface RuntimeBindingsPrincipalAuthenticator {
  authenticateRequest?(request: FastifyRequest): { readonly principalId: string; readonly tenantId: string } | undefined;
}

export interface RegisterRuntimeBindingsRoutesOptions {
  readonly tenantId: string;
  readonly appBindings: AppRuntimeBindingStore;
  readonly scheduleBindings: ScheduleRuntimeBindingStore;
  readonly runtimeProfiles?: Pick<RuntimeProfileStore, 'getRuntimeProfile' | 'getDefaultRuntimeProfile'>;
  readonly settingsStore?: Pick<RunAgentSettingsStore, 'getRunAgentSettings'>;
  /** 可选：根据 scheduleId 反查所属 appId，用于在 GET /v1/schedules/:id/runtime-env 中返回 App 继承预览。 */
  readonly resolveScheduleAppId?: (tenantId: string, scheduleId: string) => Promise<string | undefined>;
  readonly authenticator: RuntimeBindingsPrincipalAuthenticator;
  readonly now?: () => Date;
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const sendError = (reply: FastifyReply, status: number, code: string, message: string): FastifyReply =>
  reply.code(status).send({ error: { code, message, retryable: false } });

async function parseBindingBody(
  body: unknown,
  tenantId: string,
  runtimeProfiles?: Pick<RuntimeProfileStore, 'getRuntimeProfile'>
): Promise<{ readonly profileId?: string; readonly override?: ReturnType<typeof parseTaskRuntimeEnvInput>['value']; readonly error?: string; readonly notFound?: string }> {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'body must be an object' };
  }
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key !== 'profileId' && key !== 'override') {
      return { error: `unsupported field '${key}'` };
    }
  }

  let profileId: string | undefined;
  if (raw.profileId !== undefined && raw.profileId !== null && raw.profileId !== '') {
    if (typeof raw.profileId !== 'string' || !RUNTIME_PROFILE_ID_PATTERN.test(raw.profileId)) {
      return { error: 'profileId must match ^[a-z0-9][a-z0-9-]{0,63}$' };
    }
    if (runtimeProfiles) {
      const found = await runtimeProfiles.getRuntimeProfile(tenantId, raw.profileId);
      if (found === undefined) {
        return { notFound: `Runtime profile '${raw.profileId}' was not found` };
      }
    }
    profileId = raw.profileId;
  }

  const parsedOverride = parseTaskRuntimeEnvInput(raw.override);
  if (parsedOverride.error) {
    return { error: parsedOverride.error };
  }
  return {
    ...(profileId === undefined ? {} : { profileId }),
    override: parsedOverride.value ?? {},
  };
}

export function registerRuntimeBindingsRoutes(app: FastifyInstance, options: RegisterRuntimeBindingsRoutesOptions): void {
  const now = options.now ?? (() => new Date());

  const principalOf = (request: FastifyRequest, reply: FastifyReply) => {
    const principal = options.authenticator.authenticateRequest?.(request);
    if (!principal || principal.tenantId !== options.tenantId) {
      void sendError(reply, 401, 'RUNTIME_BINDINGS_AUTH_REQUIRED', 'Authentication required');
      return undefined;
    }
    return principal;
  };

  app.get<{ Params: { appId: string } }>('/v1/apps/:appId/runtime-env', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { appId } = request.params;
    if (!ID_PATTERN.test(appId)) return sendError(reply, 400, 'APP_ID_INVALID', 'Invalid appId');
    const binding = await options.appBindings.getAppRuntimeBinding(options.tenantId, appId);
    return reply.code(200).send(
      binding ?? { tenantId: options.tenantId, appId, override: {}, updatedAt: null }
    );
  });

  app.put<{ Params: { appId: string } }>('/v1/apps/:appId/runtime-env', async (request, reply) => {
    const principal = principalOf(request, reply);
    if (!principal) return;
    const { appId } = request.params;
    if (!ID_PATTERN.test(appId)) return sendError(reply, 400, 'APP_ID_INVALID', 'Invalid appId');

    const parsed = await parseBindingBody(request.body, options.tenantId, options.runtimeProfiles);
    if (parsed.notFound) return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', parsed.notFound);
    if (parsed.error || !parsed.override) return sendError(reply, 400, 'RUNTIME_BINDING_INVALID', parsed.error ?? 'invalid binding');

    const saved = await options.appBindings.upsertAppRuntimeBinding(
      options.tenantId,
      appId,
      {
        ...(parsed.profileId === undefined ? {} : { profileId: parsed.profileId }),
        override: parsed.override,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(200).send(saved);
  });

  app.delete<{ Params: { appId: string } }>('/v1/apps/:appId/runtime-env', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { appId } = request.params;
    if (!ID_PATTERN.test(appId)) return sendError(reply, 400, 'APP_ID_INVALID', 'Invalid appId');
    const deleted = await options.appBindings.deleteAppRuntimeBinding(options.tenantId, appId);
    return reply.code(200).send({ deleted, appId });
  });

  app.get<{ Params: { scheduleId: string }; Querystring: { appId?: string } }>('/v1/schedules/:scheduleId/runtime-env', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { scheduleId } = request.params;
    if (!ID_PATTERN.test(scheduleId)) return sendError(reply, 400, 'SCHEDULE_ID_INVALID', 'Invalid scheduleId');
    const binding = await options.scheduleBindings.getScheduleRuntimeBinding(options.tenantId, scheduleId);
    const base = binding ?? { tenantId: options.tenantId, scheduleId, override: {}, updatedAt: null };
    const resolvedAppId =
      (options.resolveScheduleAppId ? await options.resolveScheduleAppId(options.tenantId, scheduleId).catch(() => undefined) : undefined) ??
      (typeof request.query.appId === 'string' && ID_PATTERN.test(request.query.appId) ? request.query.appId : undefined);
    const shouldPreview =
      options.settingsStore !== undefined ||
      options.runtimeProfiles !== undefined ||
      resolvedAppId !== undefined;
    if (!shouldPreview) {
      return reply.code(200).send(base);
    }
    const preview = await previewScheduleRuntimeEnv({
      tenantId: options.tenantId,
      scheduleId,
      ...(resolvedAppId === undefined ? {} : { appId: resolvedAppId }),
      stores: {
        ...(options.settingsStore ? { settingsStore: options.settingsStore } : {}),
        ...(options.runtimeProfiles ? { runtimeProfiles: options.runtimeProfiles } : {}),
        appBindings: options.appBindings,
        scheduleBindings: options.scheduleBindings,
      },
    });
    return reply.code(200).send({
      ...base,
      ...(preview.appId === undefined ? {} : { appId: preview.appId }),
      inherited: preview.inherited,
      effective: preview.effective,
    });
  });

  app.put<{ Params: { scheduleId: string } }>('/v1/schedules/:scheduleId/runtime-env', async (request, reply) => {
    const principal = principalOf(request, reply);
    if (!principal) return;
    const { scheduleId } = request.params;
    if (!ID_PATTERN.test(scheduleId)) return sendError(reply, 400, 'SCHEDULE_ID_INVALID', 'Invalid scheduleId');

    const parsed = await parseBindingBody(request.body, options.tenantId, options.runtimeProfiles);
    if (parsed.notFound) return sendError(reply, 404, 'RUNTIME_PROFILE_NOT_FOUND', parsed.notFound);
    if (parsed.error || !parsed.override) return sendError(reply, 400, 'RUNTIME_BINDING_INVALID', parsed.error ?? 'invalid binding');

    const saved = await options.scheduleBindings.upsertScheduleRuntimeBinding(
      options.tenantId,
      scheduleId,
      {
        ...(parsed.profileId === undefined ? {} : { profileId: parsed.profileId }),
        override: parsed.override,
        updatedBy: principal.principalId,
      },
      now().toISOString()
    );
    return reply.code(200).send(saved);
  });

  app.delete<{ Params: { scheduleId: string } }>('/v1/schedules/:scheduleId/runtime-env', async (request, reply) => {
    if (!principalOf(request, reply)) return;
    const { scheduleId } = request.params;
    if (!ID_PATTERN.test(scheduleId)) return sendError(reply, 400, 'SCHEDULE_ID_INVALID', 'Invalid scheduleId');
    const deleted = await options.scheduleBindings.deleteScheduleRuntimeBinding(options.tenantId, scheduleId);
    return reply.code(200).send({ deleted, scheduleId });
  });
}
