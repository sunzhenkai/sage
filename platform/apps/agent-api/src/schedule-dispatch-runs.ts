import type { FastifyInstance, FastifyReply } from 'fastify';
import { Value } from 'typebox/value';
import type { AuthenticatedPrincipal } from '@sage/app-contracts';
import { CreateTaskRequestSchema, type CreateTaskRequest, type TaskQueryResult } from '@sage/task-domain';
import {
  RoutingUnavailableError,
  TargetClusterUnavailableError,
  TargetOverrideRejectedError,
  WorkflowStartOutcomeUnknownError
} from '@sage/temporal-routing';
import type { ServiceTokenAuthenticator } from './service-token.js';

export const SCHEDULE_DISPATCH_RUNS_PATH = '/internal/schedule-dispatch/runs' as const;

export interface ScheduleDispatchRunController {
  create(request: CreateTaskRequest, principal?: AuthenticatedPrincipal): Promise<TaskQueryResult>;
}

export interface RegisterScheduleDispatchRunRouteOptions {
  readonly controller: ScheduleDispatchRunController;
  readonly principal: AuthenticatedPrincipal;
  readonly serviceToken?: Pick<ServiceTokenAuthenticator, 'verify'>;
}

const allowedBodyKeys = new Set(['taskId', 'inputRef', 'slice']);

function parseDispatchRunBody(body: unknown): CreateTaskRequest | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!allowedBodyKeys.has(key)) return undefined;
  }
  const candidate = {
    taskId: record.taskId,
    inputRef: record.inputRef,
    ...(record.slice === undefined ? {} : { slice: record.slice })
  };
  return Value.Check(CreateTaskRequestSchema, candidate) ? candidate : undefined;
}

function mapControllerError(reply: FastifyReply, cause: unknown): FastifyReply {
  if (cause instanceof RoutingUnavailableError) {
    return reply.code(503).send({ error: { code: cause.code, message: cause.message, retryable: true, decisionId: cause.decision.decisionId } });
  }
  if (cause instanceof TargetClusterUnavailableError) {
    return reply.code(503).send({ error: { code: cause.code, message: cause.message, retryable: true, targetId: cause.targetId } });
  }
  if (cause instanceof WorkflowStartOutcomeUnknownError) {
    return reply.code(503).send({ error: { code: cause.code, message: cause.message, retryable: true, targetId: cause.targetId } });
  }
  if (cause instanceof TargetOverrideRejectedError) {
    return reply.code(400).send({ error: { code: cause.code, message: cause.message, retryable: false } });
  }
  if (cause instanceof Error && cause.message === 'TASK_CREATE_CONFLICT') {
    return reply.code(409).send({ error: { code: 'TASK_CREATE_CONFLICT', message: 'Task already exists with a different start envelope', retryable: false } });
  }
  return reply.code(500).send({
    error: {
      code: 'SCHEDULE_DISPATCH_RUN_UNAVAILABLE',
      message: cause instanceof Error ? cause.message : 'Schedule dispatch run failed',
      retryable: true
    }
  });
}

/**
 * 内部调度启动端点：由 agent-worker schedule dispatcher 经 service token 调用，
 * 复用控制面 TrustedMultiTargetTaskController.create 写入 task_routing 并启动工作流。
 */
export function registerScheduleDispatchRunRoute(app: FastifyInstance, options: RegisterScheduleDispatchRunRouteOptions): void {
  app.post(SCHEDULE_DISPATCH_RUNS_PATH, async (request, reply) => {
    if (options.serviceToken === undefined) {
      return reply.code(503).send({ error: { code: 'SCHEDULE_DISPATCH_AUTH_UNCONFIGURED', retryable: false } });
    }
    const authorization = request.headers.authorization;
    const token = typeof authorization === 'string' && authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (options.serviceToken.verify(token) === undefined) {
      return reply.code(401).send({ error: { code: 'SCHEDULE_AUTHENTICATION_REQUIRED', retryable: false } });
    }
    const parsed = parseDispatchRunBody(request.body);
    if (parsed === undefined) {
      return reply.code(400).send({
        error: {
          code: 'INVALID_SCHEDULE_DISPATCH_RUN',
          message: 'body must specify valid taskId, inputRef, and optional slice',
          retryable: false
        }
      });
    }
    try {
      const result = await options.controller.create(parsed, options.principal);
      return reply.code(202).send({
        schemaVersion: 'ScheduleDispatchRunResult.v1',
        taskId: result.workflow.taskId,
        workflowId: result.workflow.workflowId,
        targetId: result.workflow.targetId,
        status: result.workflow.status
      });
    } catch (cause) {
      return mapControllerError(reply, cause);
    }
  });
}
