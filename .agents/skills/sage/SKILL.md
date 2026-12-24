---
name: sage
description: 在 Sage（思极，通用 Agent 平台）仓库里开发、排障、跑本地服务、编写 AI App 包或演进架构时使用（platform/ 单仓：agent-api / agent-worker / agent-web + 领域包；Temporal 持久化 Host、Postgres、MinIO；OpenSpec 变更）。
metadata:
  short-description: Sage 通用 Agent 平台的代码、本地服务、AI App 与架构指南
---

# sage — 思极通用 Agent 平台（仓内通用指南）

> 角色：Sage 仓库的开发者、本地排障者与架构导航。本文只给通用入口、契约与硬约束，**具体行为以仓库代码、测试和 runbook 为准**；不确定时先读源码，不凭本文推断。

## 触发场景

- 「Sage / 思极怎么在本地跑起来」「agent-api / agent-worker / agent-web 本地排障」
- 「Sage 的 Kernel / Engine / AgentTaskSpec / Capability / Schedule 在哪实现」
- 「改 Sage 的 xxx」「新增 package / tool / workflow / AI App」「补 OpenSpec 变更」

## 仓库速查表

| 项 | 值 |
| --- | --- |
| 工作区根 | `platform/`（`pnpm@10.33.0` / Node `24.14.0`，经 Corepack） |
| 应用 | `platform/apps/agent-api`（Fastify + HTTP/SSE + MCP）、`agent-worker`（Temporal Activity / schedule dispatcher）、`agent-web`（Vite 控制台） |
| 领域包 | `platform/packages/`：`agent-contracts` `agent-lib` `agent-run-admission` `agent-package-release` `tool-runtime` `model-broker` `context-resolver` `harness-pi` `agent-state-postgres` `temporal-*` 等 |
| 示例 AI Apps | `platform/examples/ai-apps/`（`github-trending` / `finance-briefing` / `lifecycle-probe`，规范见 `README.md`） |
| 基础设施 | `platform/compose.yaml`：postgres（`15432`）、temporal（`17233`，namespace `sage-dev`）、artifact-store=MinIO（`19000/19001`） |
| 默认端口 | `agent-api` `9610`（`/readyz`）、`agent-worker` 健康口 `9611`、`agent-web` 静态托管 `9620`（容器内 `80`） |
| 架构终版 | `platform/architecture/generic-agent-platform-final-architecture.md`（Proposed baseline，不等于已实现）；机器可校验输入：同目录 `.system-model.json` / `.runtime.dsl.yaml` / `.architecture-review.yaml` |
| 运维 runbook | `platform/architecture/runbooks/`（`data-operations` / `worker-versioning` / `schedule` / `routing` / `production-governance` 等） |
| 规格 | `openspec/specs/`、`openspec/changes/`；契约演进走 OpenSpec `propose → apply → archive` |
| 本机服务说明 | 仓库根 `.service-manager.md`（已 gitignore，不入库，只读参考） |

## 工作流

### 1. 先定位事实

1. 先读仓库 `README.md` 与目标目录相邻代码/测试，再看架构文档。
2. 代码问题用 `rg` 找符号、测试和边界检查脚本；结论必须落到文件、测试或命令输出。
3. 架构问题区分两层：**目标态**看 `platform/architecture/generic-agent-platform-final*`，**当前实现**看 `apps/` + `packages/` + 测试，不要混用。
4. 判断改动是否触碰 canonical boundary 时，跑 `platform/scripts/agent-platform-final/check-*.mjs` 与 `check-deps`，必要时读 `platform/package-ownership.json`。

### 2. 本地开发与验证

```bash
cd platform
corepack pnpm install --frozen-lockfile     # 首次或缺 node_modules
docker compose up -d --wait postgres temporal artifact-store
docker compose up -d --build --wait agent-api agent-worker
corepack pnpm --filter @sage/agent-web dev   # 本地开发控制台
```

验证按改动面选择，**不要默认跑全量**；至少跑相关包测试 + `typecheck`：

```bash
corepack pnpm exec vitest run <test-file>   # 局部单文件单测（最快，直接输出 vitest 结果）
corepack pnpm --filter @sage/<pkg> test     # 单包单测（所有含测试包均由 check:test-scripts 保证 vitest 自动发现）
corepack pnpm check:test-scripts            # 校验各包 scripts.test 无漏配或硬编码文件清单
corepack pnpm typecheck
corepack pnpm test                          # 全量单测（较慢）
corepack pnpm lint
corepack pnpm check:deps
corepack pnpm scan:agent-platform-final     # 架构边界/模型/追踪性
corepack pnpm check:agent-platform-final    # 终版架构完整门禁（重）
```

- 修改 `HarnixLiveHarness` 真实执行行为（如输出契约修复、权限、工具调用）时，单测须覆盖 `packages/harness-harnix/src/index.test.ts` 中的本地 mock OpenAI SSE / mock ACP 真实路径，不可仅测 `createFakeLiveInvoker` 桩路径。

### 3. 本地服务与运行态契约

- 状态与健康：`docker compose ps`、`curl -fsS http://127.0.0.1:9610/readyz`、`curl -fsS http://127.0.0.1:9611/readyz`。
- Service Token：`platform/.env` 中 `SAGE_SERVICE_TOKEN` 明文与 `SAGE_SERVICE_TOKEN_HASHES`（`= sha256(token)`，逗号分隔可轮换）成对；缺失或不匹配时强认证链路 fail-closed 401。
- 鉴权自检：`curl -H "Authorization: Bearer $SAGE_SERVICE_TOKEN" http://127.0.0.1:9610/v1/schedules`（`200` 为通）。
- 持久化：schedule 控制面（`PostgresScheduleStore`）与 release registry（`postgres-release-store.ts`）均持久化在 Postgres，重建 `agent-api`/`agent-worker` 不会清空已注册 release 与 schedule。
- App / 多子任务与源包契约：
  - `POST /v1/releases/:releaseId/runs` 返回 `taskId`，轮询状态、事件与产物走 `/v1/tasks/:taskId`（非 `/v1/runs/:id`）；多子任务 Release 须显式指定 `task`，请求体由 TypeBox `Value.Check(CreatePackageRunRequestSchema)` 无强转严格校验（`number` 类型参数保持数值，无需改写为 string）；
  - `app.yaml`（`schemaVersion: '2'`，v2.1 扩展）支持最多 16 个子任务 `tasks[]`，每个子任务可独立声明 `entry` / `references` / `inputs`（`string | number | enum`，与顶层合并）/ `params`（含 `${inputs.<name>}` 绑定）/ `budgets` / `modelRoute` / `capabilityRefs` / `dataSources` / `output` 与声明式定时蓝图 `defaultSchedule`（`scheduleId`、`displayName`、`enabled`、`trigger` cron/interval、`overlapPolicy`、`misfirePolicy`、`budgetRunsPerDay`、`params`、`preflight`）；
  - 双产物（JSON + Markdown）AI App 源包约定见 `platform/examples/ai-apps/README.md`；源包根只允许 `app.yaml` / `output.schema.json` / `prompts/*.md` / `references/*.md`。
- Schedule 控制面与零 LLM Pre-flight 契约：
  - `GET /v1/apps/:appId/schedules` 与 `GET /v1/schedules?appId=&task=&state=` 查询调度（App 视角附带 `latestTrigger`）；`DELETE /v1/schedules/:id` 等空 body 请求不要附带 `Content-Type: application/json`（Fastify 报 400）；
  - `POST /v1/apps/:appId/schedules/sync` 按最新（或指定 `releaseId`）Release 的 `tasks[].defaultSchedule` 声明式同步：**默认 `dryRun: true`**（只返回 `create / update / unchanged / unmanaged / conflicts` 计划），显式传 `dryRun: false` 才落库；仅自动更新 `managedByApp: true` 的调度，手工创建的调度（`managedByApp: false`）归入 `unmanaged` 不覆盖；
  - `PUT /v1/schedules/:scheduleId` 字段级/全量更新定义（`displayName` / `trigger` / `invocation` / `params` / `overlapPolicy` / `misfirePolicy` / `releaseBinding` / `targetConstraints` / `budget` / `preflight`）与 `runtimeEnv`，原子同步 Temporal 与控制面并重验 manifest 兼容性；
  - `POST /v1/schedules/:scheduleId/trigger` 对 `ACTIVE` 调度发起一次立即手动触发（返回 `202`；`PAUSED` 返回 `409 SCHEDULE_PAUSED`）；
  - `SchedulePreflightCondition`（`kind: 'http-json'`）：`url` 支持 `{{env:VAR}}`，`headers` 支持 `{{vault:SECRET}}` 并自动脱敏，禁重定向、1–15s 超时、256 KiB 响应体上限；`jsonPath` 支持纯点路径、非负数组下标与静态数组按键筛选 `key[field=val]`（如 `items[id=foo].status`），与 `equals` 或 `in` 二选一匹配——不满足返回 `skip (PREFLIGHT_CONDITION_UNMET)`，探针异常按 `onError`（默认 `run`，可选 `skip | fail`）处理，SSRF 违规一律 `fail (PREFLIGHT_SSRF_DENIED)`；
  - `local` 部署模式下，Pre-flight / MCP / Notify 访问内网目标须在环境变量 `SAGE_LOCAL_EGRESS_ALLOWLIST`（逗号/空白分隔，支持精确主机与 `*.suffix` 通配，如 `*.lan,127.0.0.1`）显式放行；云元数据地址始终禁止；
  - Runtime Profile 的 `permissionMode: readonly` 会以 `policy_denied:other` 拦截写/发布类 MCP 工具，仅绑定受控 MCP 工具的专用 Profile 需设为 `allow_all`。
- 镜像与代码不一致时先 `docker compose up -d --build --wait agent-api agent-worker` 重建；`agent-web` 大改动后显式重启 dev server。
- 排查顺序：`docker compose ps` / readyz → `docker compose logs --tail=200 <svc>` → 测试复现 → 代码。

### 4. 改代码 / 加能力

1. 先判断落在哪条链：**Kernel/Host 通用语义** vs **Engine Adapter（PiHarness / ACP Worker）** vs **Capability/MCP** vs **Package/Release** vs **具体 Host（chat/task/schedule）**。
2. 复用现有 Port 与 canonical contracts；新增依赖前查 `platform/package-ownership.json` 与 `check-deps`。
3. 改 API / 契约 / 状态或新增能力时，走 OpenSpec：`openspec/changes/<change>/` 提案 → apply 验证 → archive。
4. 改架构模型 / DSL / review 时同步跑 `pnpm scan:agent-platform-final`。
5. 改 compose 端口或环境变量时同步检查 `platform/compose.yaml`、`.service-manager.md` 与 `README.md`。

## MCP 接入

`agent-api` 暴露 stateless Streamable HTTP MCP（`http://<host>:9610/mcp`），Bearer API key 复用 `SAGE_SERVICE_TOKEN*`，auth 失败 fail-closed。按 `{group}_{action}` 静态映射 `/v1/*` 资源（`chat`、`task`、`app`、`run`、`schedule`、`runtime_profile`、`vault_secret`、`mcp_server`、`notify_*` 等，清单见 `platform/apps/agent-api/src/mcp/tools/registry.ts`）；SSE 端点不映射，用 `chat_get_events` 等拉取。多子任务定时调度相关工具：`app_list_schedules`、`app_sync_schedules`、`app_list_runs`、`schedule_update`、`schedule_trigger`、`schedule_runtime_env_{get,put,delete}`。连通性证据：`cd platform/apps/agent-api && node scripts/mcp-evidence.mjs http://127.0.0.1:9610 $SAGE_SERVICE_TOKEN`。

## 安全与边界

- 本仓库为公开仓库：`.env`、token、密码、内部 URL、内网主机名/IP 与私有业务数据严禁进入代码、文档或提交。
- 回答「当前如何实现」时以代码或测试为出处；终版架构文档仅代表目标态。
- 生产治理 runbook 中标有 `NO-GO / HUMAN INPUT REQUIRED` 的步骤不得跳过门禁。
