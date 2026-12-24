# 更新上游 sage Skill：移除过时 coerceTypes 绕行并补齐 v2.1 调度、Pre-flight 与单测契约

- target: .agents/skills/sage
- mode: update
- patch: 20261224-103200-v21-schedule-preflight-test-contracts
- risk: low
- status: proposed

## Intent

同步上游 `sage` Skill（`.agents/skills/sage/SKILL.md`）与仓库当前实现：

1. 移除已失效的 `CreatePackageRunRequestSchema` AJV `coerceTypes` 绕行提示（`runs-api.ts` 已改为 TypeBox `Value.Check` 无强转严格校验，数字参数无需写成 `type: string`）；
2. 补齐 `app.yaml` v2.1 多子任务 `tasks[]` / `defaultSchedule`、定时调度控制面端点（`GET /v1/apps/:appId/schedules`、`POST /v1/apps/:appId/schedules/sync` 默认 `dryRun: true` 与 `managedByApp` 边界、`PUT /v1/schedules/:scheduleId`、`POST /v1/schedules/:scheduleId/trigger`）、零 LLM Pre-flight 守卫（含 `key[field=val]` 静态数组按键筛选与 `SAGE_LOCAL_EGRESS_ALLOWLIST`）以及多子任务调度新增 MCP 工具说明；
3. 在「本地开发与验证」段补齐局部单测入口（单文件 `vitest run`、包级自动发现与 `check:test-scripts` 门禁）及 `HarnixLiveHarness` 真实执行行为须覆盖本地 mock OpenAI SSE / mock ACP 路径的单测要求。

非目标：不修改触发条件、安全红线或架构边界，不引入自进化目录，不写入任何私有实例或内部环境信息。

## Conflict check

- 与现有 frontmatter、触发场景及安全边界无冲突；
- 与下游私有实例覆盖层职责清晰分离：本 patch 仅覆盖通用公开仓开发与契约，私有实例排障入口由下游覆盖层独立维护。

## Rationale

- 保留已修复的 `coerceTypes` 临时绕行说明会误导调用方把数值型输入错写为 `type: string`；
- v2.1 多子任务定时调度、Pre-flight 与 MCP 工具已合入主干并成为日常 AI App 开发高频契约；
- 明确单文件 vitest 入口与 `HarnixLiveHarness` 真实路径单测约束可避免仅测桩路径漏过真实执行回归。

## Files

- `.agents/skills/sage/SKILL.md`：更新「2. 本地开发与验证」「3. 本地服务与运行态契约」「MCP 接入」三节，删除过时 `coerceTypes` 条目并补齐 v2.1 调度、Pre-flight、MCP 工具与单测契约。

## Validation

- 应用前：在仓库根执行 `git apply --check --recount .agents/skills/sage/patches/20261224-103200-v21-schedule-preflight-test-contracts/change.patch`；
- 应用后：执行 `git diff --check -- .agents/skills/sage/SKILL.md`，对照 `runs-api.ts`、`schedules-api.ts`、`schedule-preflight.ts`、`ssrf-policy.ts`、`source-manifest.ts`、`mcp/tools/` 与 `packages/harness-harnix/src/index.test.ts` 逐条核验契约与脱敏检查。
