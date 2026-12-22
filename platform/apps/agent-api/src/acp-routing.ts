import { createHash } from 'node:crypto';
import type { ResolvedRuntimeEnvSnapshot } from '@sage/task-domain';
import type { TrustedRouteAuthorities } from '@sage/temporal-routing';

const ACP_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TASK_QUEUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/**
 * 解析服务端环境变量 `SAGE_ACP_TASK_QUEUES`（格式：`kimi=sage-agent-task-kimi-v1,codex=...`）。
 * 仅在服务端控制面生效，外部客户端无法覆盖或伪造队列路由。
 */
export function parseAcpTaskQueues(raw: string | undefined): Readonly<Record<string, string>> {
  if (raw === undefined || raw.trim().length === 0) return {};
  const map: Record<string, string> = {};
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0 || eqIndex === trimmed.length - 1) {
      throw new Error(`INVALID_SAGE_ACP_TASK_QUEUES: expected '<acpAgentId>=<taskQueue>', got '${trimmed}'`);
    }
    const agentId = trimmed.slice(0, eqIndex).trim();
    const taskQueue = trimmed.slice(eqIndex + 1).trim();
    if (!ACP_AGENT_ID_PATTERN.test(agentId)) {
      throw new Error(`INVALID_SAGE_ACP_TASK_QUEUES: invalid acpAgentId '${agentId}'`);
    }
    if (!TASK_QUEUE_ID_PATTERN.test(taskQueue)) {
      throw new Error(`INVALID_SAGE_ACP_TASK_QUEUES: invalid taskQueue '${taskQueue}' for agent '${agentId}'`);
    }
    map[agentId] = taskQueue;
  }
  return map;
}

export function acpTargetIdFor(acpAgentId: string): string {
  return `sage-local-acp-${acpAgentId}`;
}

/**
 * 当任务冻结的运行时环境指向 ACP harness 且其 acpAgentId 命中服务端配置的专用队列映射时，
 * 返回受信路由约束，强制将工作流分发到对应的隔离 Worker 队列。
 */
export function buildAcpRouteAuthorities(
  runtimeEnv: ResolvedRuntimeEnvSnapshot | undefined,
  acpTaskQueues: Readonly<Record<string, string>> | undefined
): TrustedRouteAuthorities | undefined {
  if (runtimeEnv?.harness.kind !== 'acp' || acpTaskQueues === undefined) return undefined;
  const acpAgentId = runtimeEnv.harness.acpAgentId?.trim();
  if (!acpAgentId || !(acpAgentId in acpTaskQueues)) return undefined;
  const targetId = acpTargetIdFor(acpAgentId);
  const requirementsDigest = `sha256:${createHash('sha256').update(`acp-target:${acpAgentId}:${targetId}`).digest('hex')}` as `sha256:${string}`;
  return {
    releaseRuntimeRequirements: {
      requirementsDigest,
      allowedTargetIds: [targetId],
    },
  };
}
