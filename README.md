# 思极（Sage）

> 不止于思，极致于行

> 通用 Agent 平台 — Agent-first shared Kernel、可插拔 Engine、AgentPackageRelease → AgentTaskSpec → AgentExecutionEnvelope、Interactive/Durable 双 Host、Capability/MCP、Context/Model、Artifact/Checkpoint、Effect/Consumption Ledger 与单一 authority。

Sage 是一个面向多产品复用的 Agent 执行内核与运行时平台。当前仓库是 **Sage 单仓**：同时承载 Agent Library 与 Agent Application 两层，Chat Service 与 Temporal Activity 都通过同一个 Agent Library 执行 Agent Run，不复制 Agent Loop。

## 仓库结构

```
.
├── platform/         # 工作区根：apps / packages / examples / fixtures / architecture / evidence
│   ├── apps/         # agent-api、agent-worker
│   ├── packages/     # agent-contracts、tool-runtime、agent-state-postgres、…
│   └── architecture/ # 架构模型 / Runtime DSL / 架构评审 / 运维 runbook（机器校验输入）
├── openspec/         # OpenSpec 变更与 spec 演进
└── .service-manager.md  # 本机服务启停说明（已 gitignore，不进版本控制）
```

## 技术栈

- **Language**: TypeScript (Node.js `24.14.0`)
- **Package Manager**: pnpm `10.33.0` (via Corepack)
- **API**: Fastify + HTTP/JSON + SSE
- **Workflow**: Temporal TypeScript SDK (`temporalio/auto-setup:1.29.1`)
- **Storage**: PostgreSQL `17.6` (Chat / Task Projection / Agent State) + S3-compatible Artifact Store (MinIO)
- **Harness**: PiHarness（首版固定）

## 快速开始（本地开发）

```bash
# 进入工作区
cd platform

# 启动本地基础设施（Postgres / Temporal / MinIO）
docker compose up -d --wait postgres temporal artifact-store

# 启动应用服务（MCP 需先配置 dev API key；web 控制台暂不校验凭据）
TOKEN=$(openssl rand -hex 32)
printf 'SAGE_SERVICE_TOKEN=%s\nSAGE_SERVICE_TOKEN_HASHES=%s\n' "$TOKEN" "$(printf '%s' "$TOKEN" | sha256sum | cut -d' ' -f1)" >> .env

docker compose up -d --build --wait agent-api agent-worker

# 控制台（静态托管，宿主端口 SAGE_WEB_HOST_PORT，默认 9620）；本地开发控制台仍用 pnpm --filter @sage/agent-web dev
docker compose up -d --build --wait agent-web

# 健康检查
curl http://127.0.0.1:9610/readyz
curl http://127.0.0.1:9611/readyz
curl http://127.0.0.1:14173/
```

端口与启动细节见 `platform/architecture/runbooks/` 与本机 `.service-manager.md`。

## MCP 接入

agent-api 暴露 MCP server（Streamable HTTP，stateless），把全部 `/v1/*` 操作映射为 MCP tools，外部 MCP client（如 Claude Code）配 URL + API key 即可操作平台。

```bash
# Claude Code
claude mcp add --transport http sage http://127.0.0.1:9610/mcp \
  --header "Authorization: Bearer $SAGE_SERVICE_TOKEN"
```

- **URL**：`http://<host>:9610/mcp`
- **控制台**：agent-web 设置页「MCP」区可直接填写 API key、复制接入地址与 `claude mcp add` 命令、并对端点跑一次 initialize + tools/list 连通性测试。浏览器访问的 `/v1/*` 接口不带凭据，等用户登录/鉴权功能接入。
- **鉴权**：`Authorization: Bearer <api-key>`。API key 集合来自 `SAGE_SERVICE_TOKEN_HASHES`（sha256 hash，逗号分隔可轮换）；fail-closed——未配置该 env 时全部 MCP 请求 401。key 明文（如 `SAGE_SERVICE_TOKEN`）与 hash 同源，MCP API key 与 agent-worker 调内部 schedule-dispatch 的 token 共用这把 key。
- **生成 key**：`openssl rand -hex 32`，hash 入 `SAGE_SERVICE_TOKEN_HASHES`（见上「快速开始」）。
- **tools**：约 50 个，`{group}_{action}` 命名（chat / task / package / app / run / provider_catalog / provider_connection / schedule / effect / run_agent_settings）。SSE 流式端点不映射，用 `chat_get_events`（`afterSequence` 游标）等拉取替代。
- **说明**：按 MCP 规范 authorization 为可选项，本实现用静态 `Bearer <api-key>`，不支持 OAuth 2.1 发现流程；持有该 key 即可通过 MCP 调用全部 tools。
- **运行态证据**：`cd platform/apps/agent-api && node scripts/mcp-evidence.mjs http://127.0.0.1:9610 $SAGE_SERVICE_TOKEN`，跑判据闭环 + 各资源组代表 tool + 鉴权失败路径，输出落 `platform/.evidence/mcp-server/`（gitignored）。

## 通过 HTTP 并发运行 App

在 local 模式下，调用方可直接向 `POST /v1/releases/:releaseId/runs` 提交 `{"task":"digest","params":{"window":7}}`，从响应读取 `taskId`。任务名和参数按 Release 声明填写。

同一 App 需要长期接收请求时，先创建常驻实例。

1. `POST /v1/releases/:releaseId/instances` 提交 `{"params":{"window":7}}` 或 `{}`，返回 `201` 和 `instanceId`。每个 API 进程最多保留 256 个实例。
2. 创建者向 `POST /v1/instances/:instanceId/requests` 并发提交运行请求，格式与 `runs` 相同。请求参数覆盖实例默认值，合并后按任务声明校验。每次调用有独立的工作流和输出。重试同一请求可复用同一实例内的 `Idempotency-Key`。
3. `DELETE /v1/instances/:instanceId` 停止接收新请求，已提交的工作流继续执行。

实例在单个 agent-api 进程中保留不可变 Release 和默认参数。多副本需将同一实例的请求路由到同一进程，重启后需重建实例。Worker 按任务调度，并发度取决于 Worker 容量。请求间不共享模型会话或 Worker 内存。

两种调用方式均可按 `taskId` 查询。

- 轮询 `GET /v1/tasks/:taskId` 查看状态，或直接请求 `GET /v1/tasks/:taskId/result`。
- Blocking Query 使用 `GET /v1/tasks/:taskId/result?waitMs=30000`。等待窗口为 0–30000 毫秒，默认 0。窗口结束仍未完成时返回 `202` 和当前状态，可继续查询同一个任务。
- 终态返回 `200`，按 `status` 区分 `succeeded`、`failed`、`cancelled`。成功且存储中有匹配的产物时，`result` 包含 `mediaType`、`encoding` 和 `content`，文本使用 UTF-8，产物包使用 Base64。也可通过 `GET /v1/tasks/:taskId/artifacts` 列出文件。失败时可读取 `failureCode`。

## 任务状态与投影

任务状态分三层，读取顺序固定：

- **工作流状态**（Temporal，权威）：`running / paused / failed / cancelled / effect_unknown / succeeded`
- **分片账本**（`task_effect_ledger`）：每个 slice 一次认领，幂等键含执行代次 `generation`；认领租约默认 2s，执行期间每 500ms 心跳续期
- **投影**（`task_projection`）：控制台与列表接口读取的状态，终态由工作流在返回前写入

约定：

- **手动重试**递增 `generation` 重跑失败 slice，不复用账本里的失败结果
- **暂停**在途分片完成后仍保持 `paused`；分片完成整个任务时以 `succeeded` 收口
- **投影缺失**时 `GET /v1/tasks/:id` 回落到工作流状态并保留 `freshness: unavailable`；`POST /v1/tasks/:id/reconcile` 可从工作流状态重建投影
- **后台巡检**每 60s 补缺失投影并回收超过 1h 未续租的认领；`SAGE_TASK_RECONCILE_INTERVAL_MS=0` 可关闭
- **存量挂死任务**：先 `POST /v1/tasks/:id/cancel` 收口；需要继续执行时再 `retry`，或直接 `reconcile` 修复投影

## 架构产物

- 终版架构：[`platform/architecture/generic-agent-platform-final-architecture.md`](platform/architecture/generic-agent-platform-final-architecture.md)
- System Model / Runtime DSL / Formal Review：`platform/architecture/generic-agent-platform-final.*`
- 运维 runbook 与 phase exit：`platform/architecture/runbooks/`
- OpenSpec 变更：`openspec/`

## 阶段产物与治理

项目按 Phase（P0–P7）滚动交付，每个 Phase 都有：

- `platform/architecture/` 下的架构模型 / DSL / review 与 `openspec/changes/<change>/` 下的提案与 spec 演进
- `platform/architecture/runbooks/pN-*.md` 与 `platform/evidence/agent-platform-*` 下的 exit review / acceptance / 架构评审产物
- `tasks/archive/<date>-T<n>-<slug>/` 下的任务归档

## 状态

- 当前实现基线：v1.1（已交付）
- 长期目标态：[Sage 通用 Agent 平台终版架构](platform/architecture/generic-agent-platform-final-architecture.md)（待 System Model / Runtime DSL / Formal Architecture Review 升级为 validated baseline）

## 许可证

[MITNC-1.1](LICENSE)（MIT + No Capture License）
