import type { ToolDef } from './types.js';
import { chatTools } from './chat.js';
import { taskTools } from './task.js';
import { appTools, runTools } from './app.js';
import {
  providerCatalogTools,
  providerConnectionTools,
  scheduleTools,
  effectTools,
  runAgentSettingsTools,
  harnessTools,
} from './provider.js';
import { netProbeRuleTools, sshTargetTools } from './capabilities.js';
import { vaultSecretTools, runtimeProfileTools, runtimeBindingTools, skillTools, mcpServerTools, notifyTools } from './runtime-env.js';

/**
 * 全量 tool registry：1:1 映射 /v1/* 既有端点。
 * - 静态清单（可测试 / 可审阅，不运行时爬 Fastify 路由树）；
 * - 排除清单（design §3）：timeline SSE、/livez、/readyz、/internal/*、/mcp 自身。
 * - 命名规范：{group}_{action} snake_case。
 */
export const allTools: readonly ToolDef[] = [
  ...chatTools,
  ...taskTools,
  ...appTools,
  ...runTools,
  ...providerCatalogTools,
  ...providerConnectionTools,
  ...scheduleTools,
  ...effectTools,
  ...runAgentSettingsTools,
  ...harnessTools,
  ...netProbeRuleTools,
  ...sshTargetTools,
  ...vaultSecretTools,
  ...runtimeProfileTools,
  ...runtimeBindingTools,
  ...skillTools,
  ...mcpServerTools,
  ...notifyTools,
];

/** 判据 10 资源组 → 至少一个 tool 覆盖断言用。 */
export const REQUIRED_GROUPS = [
  'chat',
  'task',
  'app',
  'run',
  'provider_catalog',
  'provider_connection',
  'schedule',
  'effect',
  'run_agent_settings',
  'harness',
  'net_probe_rule',
  'ssh_target',
  'vault_secret',
  'runtime_profile',
  'skill',
  'mcp_server',
  'notify_channel',
  'notify_delivery',
] as const;

/** 被排除端点（SHALL NOT 出现在 tools/list）。 */
export const EXCLUDED_PATHS = [
  '/v1/chat/sessions/:sessionId/timeline',
  '/livez',
  '/readyz',
  '/internal/schedule-dispatch/releases/:releaseId',
  '/internal/schedule-dispatch/runs',
  '/mcp',
] as const;
