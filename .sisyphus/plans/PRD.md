# 飞书私聊本机 Codex MCP PRD

## TL;DR
> **摘要**：构建一个全新的 TypeScript 服务，接收飞书私聊事件，快速确认回调，将回复任务路由到受控的本机 Codex 子进程，在 Postgres 中持久化分层记忆，并暴露一个私有鉴权的 MCP 能力面。
> **交付物**：
> - 飞书事件订阅入站 + 出站回复链路
> - 本机 Codex Worker 编排与异步回复流程
> - 基于 Postgres 的 inbox / jobs / outbox / memory 数据模型（P0/P1/P2/P3）
> - 飞书 Docs/Wiki 的 P1 每日总结发布层
> - 基于鉴权的内部 MCP 服务（streamable HTTP）
> **工作量**：Large
> **并行性**：YES - 3 waves
> **关键路径**：1 → 2 → 3 → 4/5 → 6 → 7 → 8 → 10 → 11

## 背景
### 原始需求
开发一个 MCP，对接飞书进行消息收发，后台通过调用 Codex 来生成回复。

### 访谈结论
- 当前工作区为空，是绿地项目。
- 运行时固定为 TypeScript。
- 飞书范围固定为“自建应用 + 事件订阅 + 仅私聊”。
- 服务形态固定为“单一可部署服务”，同时包含公网 webhook 与私有 MCP 路由。
- 回复引擎固定为“本机 Codex 进程”，不是远端模型 API。
- 慢响应体验固定为“先回复处理中，再异步回复最终结果”。
- 持久化默认固定为 Postgres 作为事实源。
- 记忆模型固定为：P0 原始轮次、P1 每日总结、P2 稳定事实/偏好、P3 长期压缩总结。
- 飞书 Docs/Wiki 仅作为 P1 的只读发布层。
- 自动化测试必须纳入范围，并采用测试优先思路。

### Metis 复核结论（已吸收）
- 默认回调安全策略：支持飞书 URL 校验、签名 / token 校验；当配置 `FEISHU_ENCRYPT_KEY` 时启用加密回调支持。
- 默认 MCP 传输策略：内部 streamable HTTP，绑定 localhost / 私网地址，通过 bearer token 鉴权；不得暴露在公网入口上。
- 默认数据保留策略：P0 保留 90 天，P1 保留 365 天，P2 无限期保留直至被替代或删除，P3 保留当前最新版本，历史版本保留 90 天。
- 默认子进程策略：使用 `child_process.spawn`，禁止 `exec`；必须限制运行时长、输出大小、并发数；超时后先发 `SIGTERM`，5 秒后仍未退出则发 `SIGKILL`。

## 工作目标
### 核心目标
交付一个可用于生产早期阶段的 v1 服务：可靠处理飞书私聊消息，通过受控的本机 Codex 进程生成回复，在 Postgres 中持久化分层记忆，并提供安全的 MCP 能力，同时不阻塞 webhook 的快速响应。

### 交付内容
- 基于 Node.js 20 + TypeScript + Fastify 的服务。
- 基于 Zod 的配置校验与 `.env.example`。
- Postgres 数据库结构：inbox、outbox、jobs、conversation、memory、publish jobs、audit events。
- 支持验签 / 解密 / 去重 / 快速 ack 的飞书 webhook。
- 支持 token 缓存、幂等发送、重试退避的飞书出站客户端。
- 支持受控生命周期的本机 Codex 监督器。
- 支持回复、记忆分层、保留清理、P1 文档发布的异步 worker。
- 支持只读 memory 查询与受控发送工具的内部 MCP 服务。
- 覆盖单测 / 集成测试 / smoke 测试的自动化验证体系。

### 完成定义（可验证）
- `npm run lint` 通过。
- `npm run typecheck` 通过。
- `npm run test` 通过。
- `docker compose up -d postgres && npm run test:integration` 通过。
- `npm run build` 通过。
- `npm run smoke:feishu` 基于本地 mock / fixture 通过。
- `npm run smoke:mcp` 基于本地鉴权 MCP 端点通过。

### 必须具备
- 公网 webhook 只做：验签 / 解密 / 去重 / 入库 / 排队 / 快速确认。
- Codex 调用只能在异步 worker 中执行。
- 同一会话的 Codex 任务必须串行处理。
- “处理中”回复与最终回复都必须具备幂等性。
- P1 / P2 / P3 生成全部异步执行，不能阻塞主回复链路。
- Docs 发布失败不得导致消息处理失败。
- MCP 路由必须私有、鉴权、能力受限。

### 严禁出现
- 不支持群聊。
- 不支持附件、图片、音频、卡片、OCR。
- v1 不接入向量数据库。
- v1 不做管理后台。
- 不允许把 Docs/Wiki 作为系统事实源。
- 不允许在 webhook 请求线程中直接执行 Codex。
- 不允许暴露公网 MCP 端点。

## 验证策略
> ZERO HUMAN INTERVENTION —— 所有验证均由 agent 执行。
- 测试策略：TDD + Vitest；HTTP 合约使用 Fastify inject；集成测试基于 Docker Compose 启动 Postgres。
- QA 原则：每个任务必须同时包含 happy path 与 failure path 的 agent 可执行场景。
- 证据目录：`.sisyphus/evidence/task-{N}-{slug}.{ext}`

## 执行策略
### 并行执行波次
> 目标：每波 5-8 个任务。少于 3 个（最终波除外）说明拆分不够。

Wave 1：1 项目启动，2 数据库基础，3 飞书入站，4 飞书发送端，5 Codex 监督器

Wave 2：6 Worker 编排，7 回复主链路，8 分层记忆流水线

Wave 3：9 Docs/Wiki 发布层，10 内部 MCP 面，11 加固 / smoke / 保留清理

### 依赖矩阵（完整）
- 1 阻塞 2-11。
- 2 阻塞 3-11。
- 3 阻塞 6-8，并为 11 提供输入。
- 4 阻塞 7、9、10、11。
- 5 阻塞 6-8，并为 11 提供输入。
- 6 阻塞 7-10。
- 7 阻塞 8-11。
- 8 阻塞 9-10，并为 11 提供输入。
- 9 依赖 4、6、8。
- 10 依赖 4、6、8。
- 11 依赖所有前置任务。

### Agent 派发摘要（波次 → 任务数 → 类别）
- Wave 1 → 5 个任务 → `quick`、`unspecified-high`、`deep`
- Wave 2 → 3 个任务 → `deep`、`unspecified-high`
- Wave 3 → 3 个任务 → `deep`、`writing`、`unspecified-high`

## TODOs
> 实现与测试必须合并为同一个任务，不允许拆开。
> 每个任务都必须包含：Agent Profile、Parallelization、QA Scenarios。

- [x] 1. 初始化 TypeScript 服务、工具链与配置契约

  **要做什么**：使用 `npm` 初始化 Node.js 20 + TypeScript 项目，接入 `fastify`、`zod`、`pino`、`drizzle-orm`、`pg`、`@modelcontextprotocol/sdk`、`vitest`、`tsx`、`@biomejs/biome`。创建基础目录结构：`src/app`、`src/modules/feishu`、`src/modules/codex`、`src/modules/jobs`、`src/modules/memory`、`src/modules/mcp`、`src/db`、`scripts`、`test`、`docker-compose.yml`、`.env.example`，并实现启动前失败即报错的配置校验。
  **禁止做什么**：不要接入 Redis、Prisma、管理后台、浏览器 UI，也不要使用除 `npm` 之外的包管理器。

  **推荐 Agent Profile**：
  - Category: `quick` — 原因：绿地项目启动，技术选型已固定
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['frontend-ui-ux']` — 当前无前端需求

  **并行性**：Can Parallel: NO | Wave 1 | Blocks: 2-11 | Blocked By: none

  **参考资料**：
  - External: `https://open.feishu.cn/document/ukTMukTMukTM/uUTNz4SN1MjL1UzM` — 飞书事件订阅基线
  - External: `https://open.feishu.cn/document/server-docs/server-side-sdk` — 飞书服务端 SDK 概述、SDK 支持与基于长连接的事件回调
  - External: `https://modelcontextprotocol.io/docs/sdk` — MCP TypeScript SDK 基线
  - External: `https://vitest.dev/guide/` — 测试框架参考

  **验收标准**：
  - [x] `npm install` 成功并生成 lockfile。
  - [x] `npm run lint`、`npm run typecheck`、`npm run test` 已定义且通过。
  - [ ] `docker compose up -d postgres` 能启动 Postgres 供集成测试使用。
  - [x] `.env.example` 明确列出所有关键配置：飞书应用配置、Postgres URL、Codex command / args / workdir / timeout、MCP auth token、Docs/Wiki 父节点 token。

  **QA Scenarios**：
  ```
  Scenario: 启动脚手架通过基础校验
    Tool: Bash
    Steps: npm install && npm run lint && npm run typecheck && npm run test
    Expected: 所有命令退出码为 0
    Evidence: .sisyphus/evidence/task-1-bootstrap.txt

  Scenario: 缺失环境变量时启动失败
    Tool: Bash
    Steps: npm run dev:config-check
    Expected: 非 0 退出，并输出明确的缺失配置列表
    Evidence: .sisyphus/evidence/task-1-bootstrap-error.txt
  ```

  **Commit**: YES | Message: `chore(bootstrap): initialize feishu codex mcp service` | Files: `package.json`, `tsconfig.json`, `src/**`, `test/**`, `docker-compose.yml`, `.env.example`

- [x] 2. 建立 Postgres 数据模型：inbox、jobs、outbox、conversation、memory

  **要做什么**：使用 Drizzle 定义 schema 与迁移，覆盖以下表：`feishu_inbox_events`、`reply_jobs`、`outbox_messages`、`conversation_locks`、`conversation_turns`、`memory_p1_daily_summaries`、`memory_p2_facts`、`memory_p3_profiles`、`docs_publish_jobs`、`docs_publications`、`audit_events`。为入站去重、出站幂等、同会话唯一活跃任务建立唯一约束。
  **禁止做什么**：不要引入 Redis 队列，也不要把运行态 memory 存在飞书文档里。

  **推荐 Agent Profile**：
  - Category: `unspecified-high` — 原因：涉及 schema、幂等与队列语义设计
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['git-master']` — 不是 git 任务

  **并行性**：Can Parallel: NO | Wave 1 | Blocks: 3-11 | Blocked By: 1

  **参考资料**：
  - External: `https://www.postgresql.org/docs/current/sql-select.html` — `FOR UPDATE SKIP LOCKED` 行为
  - External: `https://orm.drizzle.team/docs/overview` — Drizzle schema / migration 参考
  - External: `https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control` — 出站重试与频控背景

  **验收标准**：
  - [ ] `npm run db:generate && npm run db:migrate` 能在 Docker Postgres 上成功执行。
  - [ ] 唯一约束能够阻止重复入站事件与重复最终回复。
  - [x] P0/P1/P2/P3 的保留 / 生命周期字段已定义。
  - [ ] 集成测试验证重复写入时只发生一次逻辑处理。

  **QA Scenarios**：
  ```
  Scenario: 重复入站事件被 schema 语义抑制
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- inbox-dedupe
    Expected: feishu_inbox_events 中仅 1 行；job 仅 1 行；重复插入不产生第二次逻辑处理
    Evidence: .sisyphus/evidence/task-2-schema.txt

  Scenario: 重复最终回复被 outbox 幂等机制抑制
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- outbox-idempotency
    Expected: 仅保留 1 条可发送的 final-reply outbox 记录
    Evidence: .sisyphus/evidence/task-2-schema-error.txt
  ```

  **Commit**: YES | Message: `feat(db): add inbox outbox job and memory schema` | Files: `src/db/**`, `drizzle/**`, `test/integration/**`, `scripts/**`

- [x] 3. 实现飞书 webhook：验签、解密、快速 ack、事务入站

  **要做什么**：实现 `/feishu/events` 路由，支持 raw body 捕获、URL 校验、verification token / signature / timestamp 校验；当存在 `FEISHU_ENCRYPT_KEY` 时支持解密；在一个事务中完成 inbox 入库、processing-ack outbox 入库、Codex reply job 入库。事务提交后立即返回；重复回调返回 `200` 但不新增任务。
  **禁止做什么**：不要在 webhook 请求线程中调用 Codex、发送飞书消息或发布文档。

  **推荐 Agent Profile**：
  - Category: `deep` — 原因：入口链路涉及安全、事务和幂等
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['playwright']` — 无浏览器场景

  **并行性**：Can Parallel: NO | Wave 1 | Blocks: 6-8, 11 | Blocked By: 1, 2

  **参考资料**：
  - External: `https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case` — URL 校验与回调流程
  - External: `https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case` — 加密回调处理
  - External: `https://open.feishu.cn/document/server-docs/server-side-sdk` — 飞书服务端 SDK 概述、SDK 支持与基于长连接的事件回调
  - External: `https://www.postgresql.org/docs/current/tutorial-transactions.html` — 事务边界参考

  **验收标准**：
  - [x] `url_verification` 请求返回精确的 `challenge` 内容与 `200`。
  - [x] 非法 token / signature 返回 `401`，且没有持久化副作用。
  - [x] 过期 timestamp 返回 `401`，且没有持久化副作用。
  - [x] 解密失败返回 `400`，且没有持久化副作用。
  - [ ] 合法私聊事件会精确创建 1 条 inbox、1 条 processing-ack outbox、1 条 Codex job。
  - [ ] 重复回调返回 `200` 且不会创建新数据。

  **QA Scenarios**：
  ```
  Scenario: 合法私聊事件被正确接收并持久化
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- feishu-webhook-valid
    Expected: HTTP 200；inbox/job/outbox 计数各 +1；不会在请求线程中启动 Codex 进程
    Evidence: .sisyphus/evidence/task-3-feishu-ingress.txt

  Scenario: 非法签名被拒绝且无副作用
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- feishu-webhook-invalid-signature
    Expected: HTTP 401；inbox/job/outbox 计数不变
    Evidence: .sisyphus/evidence/task-3-feishu-ingress-error.txt
  ```

  **Commit**: YES | Message: `feat(feishu): add verified transactional webhook ingress` | Files: `src/modules/feishu/**`, `src/app/**`, `test/integration/feishu/**`

- [x] 4. 实现飞书出站客户端、token 缓存与幂等 outbox sender

  **要做什么**：实现飞书 app client，缓存 tenant token 并在过期前刷新；使用确定性的 request ID 发送私聊文本；消费 `outbox_messages`，对可重试错误执行指数退避。区分 `processing_ack`、`final_reply`、`failure_reply`、`docs_publish_notice` 四类消息。将发送尝试与终态写入数据库。
  **禁止做什么**：不要每次发送都重新获取 tenant token，也不要绕过 outbox 直接发送。

  **推荐 Agent Profile**：
  - Category: `unspecified-high` — 原因：外部 API 客户端 + 重试 + 幂等
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['oracle']` — 设计已固定

  **并行性**：Can Parallel: YES | Wave 1 | Blocks: 7, 9, 10, 11 | Blocked By: 1, 2

  **参考资料**：
  - External: `https://open.feishu.cn/document/server-docs/im-v1/message/create` — 私聊消息发送接口
  - External: `https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal` — token 缓存逻辑
  - External: `https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control` — 429 与频控处理

  **验收标准**：
  - [x] token 缓存在过期前刷新，并能在多次发送间复用。
  - [x] 重复 final-reply 尝试复用同一个 request identity，用户侧只看到一条最终回复。
  - [x] 429 / 5xx 会被重排并执行退避重试。
  - [x] 非重试型 4xx 会进入终态失败，并记录 audit 详情。

  **QA Scenarios**：
  ```
  Scenario: 多次 outbox 发送复用缓存 token
    Tool: Bash
    Steps: npm run test -- feishu-outbox-token-cache
    Expected: 在 TTL 内，多次发送仅调用一次 mock token 接口
    Evidence: .sisyphus/evidence/task-4-feishu-outbox.txt

  Scenario: 飞书 429 触发退避且不产生重复最终回复
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- feishu-outbox-rate-limit
    Expected: 发送任务被重新调度；最终仅成功一条 final reply；无用户可见重复发送
    Evidence: .sisyphus/evidence/task-4-feishu-outbox-error.txt
  ```

  **Commit**: YES | Message: `feat(feishu): add idempotent outbox sender` | Files: `src/modules/feishu/client/**`, `src/modules/jobs/outbox/**`, `test/**`

- [x] 5. 构建本机 Codex 子进程监督器

  **要做什么**：实现 `CodexCliAdapter`，通过 `child_process.spawn` 启动本机子进程，读取 `CODEX_COMMAND`、`CODEX_ARGS`、`CODEX_WORKDIR`。仅允许透传以下环境变量：`PATH`、`HOME`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`CODEX_HOME`。限制：最大运行时长 120 秒、stdout 上限 64KB、stderr 上限 32KB、全局最大并发 2、超时后先 `SIGTERM` 再在 5 秒后 `SIGKILL`。执行元数据与脱敏后的 stderr 摘要写入 `audit_events`。
  **禁止做什么**：不要使用 `exec`、shell 拼接、无限输出缓冲，也不要无选择继承父进程环境变量。

  **推荐 Agent Profile**：
  - Category: `deep` — 原因：子进程安全、资源控制和失败恢复都很关键
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['playwright']` — 纯 CLI 场景

  **并行性**：Can Parallel: YES | Wave 1 | Blocks: 6-8, 11 | Blocked By: 1

  **参考资料**：
  - External: `https://nodejs.org/api/child_process.html#child_processspawncommand-args-options` — `spawn` 行为
  - External: `https://nodejs.org/api/process.html#signal-events` — signal 处理行为
  - External: `https://developers.openai.com/api/docs/guides/production-best-practices` — 环境变量与凭据处理基线

  **验收标准**：
  - [x] 监督器通过非 shell 方式启动配置中的本机命令。
  - [x] 超时会触发 running → terminating → killed 的状态转移，并记录审计轨迹。
  - [x] 超大 stdout / stderr 会被稳定截断，不会导致 worker 崩溃。
  - [x] 全局并发上限 2 生效。

  **QA Scenarios**：
  ```
  Scenario: Mock Codex 命令正常返回输出
    Tool: Bash
    Steps: npm run test -- codex-supervisor-success
    Expected: adapter 返回捕获文本、退出码元数据与脱敏审计记录
    Evidence: .sisyphus/evidence/task-5-codex-supervisor.txt

  Scenario: Mock Codex 命令挂起后被终止
    Tool: Bash
    Steps: npm run test -- codex-supervisor-timeout
    Expected: 记录 SIGTERM 后 SIGKILL 路径；job 标记为 timed_out；输出截断上限生效
    Evidence: .sisyphus/evidence/task-5-codex-supervisor-error.txt
  ```

  **Commit**: YES | Message: `feat(codex): add managed local subprocess supervisor` | Files: `src/modules/codex/**`, `test/**`

- [x] 6. 实现基于 Postgres 的 worker 编排与按会话串行执行

  **要做什么**：实现 worker 循环，基于 `FOR UPDATE SKIP LOCKED` 抢占 `reply_jobs`、`outbox_messages`、`docs_publish_jobs`、retention jobs。通过 `conversation_locks` 保证同一 conversation 的 reply job 串行执行；允许不同 conversation 最多并行 4 个 worker 槽位；当运行中任务超过 5 分钟未完成时，进程重启后可安全恢复。为不同队列分别定义重试策略。
  **禁止做什么**：不要让同一会话同时执行两个 reply job，也不要仅依赖内存锁。

  **推荐 Agent Profile**：
  - Category: `deep` — 原因：涉及队列正确性、锁、恢复语义
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['frontend-ui-ux']` — 无 UI 需求

  **并行性**：Can Parallel: NO | Wave 2 | Blocks: 7-10 | Blocked By: 2, 3, 4, 5

  **参考资料**：
  - External: `https://www.postgresql.org/docs/current/sql-select.html` — `SKIP LOCKED` 抢占语义
  - External: `https://nodejs.org/api/timers.html` — worker 轮询与退避
  - External: `https://martinfowler.com/articles/patterns-of-distributed-systems/transactional-outbox.html` — inbox/outbox 模式依据

  **验收标准**：
  - [x] 同一会话不会同时执行两个 reply job。
  - [x] 不同会话最多可并发执行 4 个 worker 槽位。
  - [x] 运行超过 5 分钟的陈旧任务在重启后可恢复。
  - [x] 各队列重试遵守各自的退避上限与终态规则。

  **QA Scenarios**：
  ```
  Scenario: 两个会话并发，一个会话内部严格串行
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- worker-serialization
    Expected: 同一会话任务按顺序执行；不同会话任务可并行运行
    Evidence: .sisyphus/evidence/task-6-worker-orchestration.txt

  Scenario: Worker 崩溃后恢复陈旧运行中任务
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- worker-recovery
    Expected: orphaned running job 被安全回收，并只发生一次逻辑完成
    Evidence: .sisyphus/evidence/task-6-worker-orchestration-error.txt
  ```

  **Commit**: YES | Message: `feat(jobs): add postgres-backed workers and locks` | Files: `src/modules/jobs/**`, `src/db/**`, `test/integration/jobs/**`

- [x] 7. 实现“处理中 → 最终回复 / 失败回复”的主回复链路

  **要做什么**：将 reply job 打通为以下固定流程：收到合法私聊消息后，先持久化 P0 用户轮次，再入队 processing-ack，随后执行 Codex，持久化 assistant 轮次，最后入队 final reply；若 Codex 超时或失败，则入队 failure reply。处理中固定文案为 `处理中，我整理一下，稍后回复你。`；失败固定文案为 `我这边处理超时了，请稍后再试。`。保证每个入站轮次只产生一个终态用户可见结果。
  **禁止做什么**：不要对同一入站消息同时发送 success 和 failure，也不要在成功生成后漏掉 assistant P0 持久化。

  **推荐 Agent Profile**：
  - Category: `unspecified-high` — 原因：涉及 ingress、worker、sender、Codex 的联动编排
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['writing']` — 不是文档任务

  **并行性**：Can Parallel: NO | Wave 2 | Blocks: 8-11 | Blocked By: 4, 5, 6

  **参考资料**：
  - External: `https://open.feishu.cn/document/server-docs/im-v1/message/create` — 回复发送接口
  - External: `https://developers.openai.com/api/docs/guides/conversation-state` — 对话状态组织参考
  - External: `https://martinfowler.com/articles/patterns-of-distributed-systems/idempotency-key.html` — 终态幂等参考

  **验收标准**：
  - [ ] happy path 会产生 1 条 processing ack 和 1 条 final reply。
  - [ ] Codex 超时 / 失败会产生 1 条 processing ack 和 1 条 failure reply。
  - [ ] 重复入站轮次最终仍只产生一次逻辑终态回复。
  - [x] assistant 的 P0 轮次必须在 final reply 发送前完成持久化。

  **QA Scenarios**：
  ```
  Scenario: 正常路径先发送处理中，再发送最终回复
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- reply-flow-success
    Expected: outbox 先发送固定处理中消息，再发送 final reply，并持久化 1 条 assistant turn
    Evidence: .sisyphus/evidence/task-7-reply-flow.txt

  Scenario: Codex 失败时只发送一次失败回复
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- reply-flow-timeout
    Expected: processing ack 已发送；final success 被抑制；failure reply 只发送一次
    Evidence: .sisyphus/evidence/task-7-reply-flow-error.txt
  ```

  **Commit**: YES | Message: `feat(reply): orchestrate processing final and failure flows` | Files: `src/modules/reply/**`, `src/modules/jobs/**`, `test/integration/reply/**`

- [x] 8. 实现分层记忆流水线与保留清理任务

  **要做什么**：所有用户 / assistant 轮次都即时写入 P0。P1 在每天 `00:10`（服务器本地时区）为前一天的每个会话生成一次总结，且支持幂等重跑。P2 在每次成功 final reply 后，根据最近 20 个轮次与当前 P3 上下文提取稳定事实 / 偏好，使用 provenance turn IDs 与 `superseded_at` 做 upsert。P3 在每周日 `02:00` 基于活跃 P2 + 最近 7 条 P1 进行重建。保留策略：P0 90 天后删除，P1 365 天后删除，P2 以软替代方式无限期保留，P3 保留当前最新版本，历史版本保留 90 天。
  **禁止做什么**：不要让 P1 / P2 / P3 阻塞主回复链路，也不要写入没有 provenance 的总结或事实。

  **推荐 Agent Profile**：
  - Category: `deep` — 原因：异步记忆分层 + 保留策略 + provenance
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['oracle']` — 架构已定

  **并行性**：Can Parallel: NO | Wave 2 | Blocks: 9-11 | Blocked By: 3, 5, 6, 7

  **参考资料**：
  - External: `https://developers.openai.com/api/docs/guides/conversation-state` — 总结与上下文管理参考
  - External: `https://www.postgresql.org/docs/current/functions-datetime.html` — 时间调度与保留策略相关函数
  - External: `https://martinfowler.com/articles/feature-toggles.html` — 异步 summarization 的安全灰度思路

  **验收标准**：
  - [x] 每个用户 / assistant 轮次都写入 P0。
  - [x] P1 以 `conversation + date` 为键，支持幂等生成。
  - [x] P2 事实带 provenance 与 supersession 信息。
  - [x] P3 重建仅使用活跃 P2 与近期 P1。
  - [x] 保留清理任务准确执行，不误删当前活跃记录。

  **QA Scenarios**：
  ```
  Scenario: 每日总结与事实提取生成分层记忆
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- memory-layering
    Expected: P0 已写入；当天仅 1 条 P1；P2 facts 已 upsert 且有 provenance；P3 按调度重建
    Evidence: .sisyphus/evidence/task-8-memory-layering.txt

  Scenario: 保留清理任务仅清理过期数据
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- memory-retention
    Expected: 过期 P0/P1 与旧 P3 历史版本被清理；活跃 P2 与最新 P3 保持不变
    Evidence: .sisyphus/evidence/task-8-memory-layering-error.txt
  ```

  **Commit**: YES | Message: `feat(memory): add layered memory and retention jobs` | Files: `src/modules/memory/**`, `src/modules/jobs/memory/**`, `test/integration/memory/**`

- [x] 9. 将 P1 每日总结发布到飞书 Docs/Wiki 作为只读视图层

  **要做什么**：实现一个 best-effort publisher，将已完成的 P1 总结写入飞书 Docs。父节点来自 `FEISHU_DOCS_PARENT_NODE_TOKEN`。每个 `conversation_id + date` 生成一页 Docx，标题格式为 `{date} - {conversation_id} Daily Summary`，内容使用 block 模型渲染（标题 + 元数据段落 + 总结要点列表）。通过 `docs_publications` 记录映射关系，保证同一会话同一天重复发布时更新同一页面，而不是新建重复页面。
  **禁止做什么**：不要发布 P0 / P2 / P3；不要把文档当事实源；不要让文档写入失败影响消息主链路。

  **推荐 Agent Profile**：
  - Category: `unspecified-high` — 原因：外部发布集成 + 确定性映射
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['frontend-ui-ux']` — 不是 UI 交付

  **并行性**：Can Parallel: YES | Wave 3 | Blocks: 11 | Blocked By: 4, 6, 8

  **参考资料**：
  - External: `https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document/create` — Docx 创建接口
  - External: `https://open.feishu.cn/document/server-docs/docs/docs/docx-v1/document-block/create` — block 写入模型
  - External: `https://open.feishu.cn/document/server-docs/docs/wiki-v2/space-node/create` — Wiki 节点定位上下文

  **验收标准**：
  - [x] 已完成的 P1 总结会产生 1 条 docs publish job。
  - [x] 首次发布会在配置的 Wiki 父节点下创建 1 个确定性的 Docx 页面。
  - [x] 对同一会话同一天重复发布会更新已有页面，而不是再创建一个新页面。
  - [x] Docs API 失败会单独记录 publish 失败，不影响消息回复链路。

  **QA Scenarios**：
  ```
  Scenario: P1 总结发布到确定性的 Docx 页面
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- docs-publish-success
    Expected: 存在 1 条 docs_publications 记录，并映射到该 conversation/day 页面
    Evidence: .sisyphus/evidence/task-9-docs-publish.txt

  Scenario: Docs API 失败不会影响回复主链路
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- docs-publish-failure
    Expected: publish job 标记为 failed/retryable；此前 final reply 状态保持成功
    Evidence: .sisyphus/evidence/task-9-docs-publish-error.txt
  ```

  **Commit**: YES | Message: `feat(docs): publish daily summaries to feishu docs` | Files: `src/modules/docs/**`, `src/modules/jobs/docs/**`, `test/integration/docs/**`

- [x] 10. 通过鉴权的 streamable HTTP 暴露内部 MCP 能力面

  **要做什么**：在 `127.0.0.1:${MCP_PORT}` 上实现 MCP 服务，使用 `MCP_AUTH_TOKEN` 进行 bearer token 鉴权。仅暴露以下能力：工具 `feishu_send_private_text(openId, text)`、工具 `memory_search_facts(query, conversationId?)`、资源 `memory://conversation/{conversationId}/snapshot`、资源 `summary://daily/{conversationId}/{date}`。复用已有 Postgres 服务层和飞书 sender；未鉴权请求返回 `401`。
  **禁止做什么**：不要把 MCP 暴露在公网飞书入口上；不要增加除 `feishu_send_private_text` 外的副作用型工具；不要绕过 outbox 直接发送。

  **推荐 Agent Profile**：
  - Category: `deep` — 原因：协议边界、鉴权、能力白名单都很关键
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['playwright']` — 协议测试，不是浏览器测试

  **并行性**：Can Parallel: YES | Wave 3 | Blocks: 11 | Blocked By: 4, 6, 8

  **参考资料**：
  - External: `https://modelcontextprotocol.io/specification` — MCP 能力语义
  - External: `https://modelcontextprotocol.io/docs/sdk` — TypeScript SDK 传输实现参考
  - External: `https://www.rfc-editor.org/rfc/rfc6750` — bearer auth 基线

  **验收标准**：
  - [x] 未鉴权的 MCP 请求返回 `401`。
  - [x] 已鉴权请求能够调用两个工具并读取两个资源。
  - [x] `feishu_send_private_text` 必须通过 outbox 入队，而不是直连发送。
  - [x] MCP 仅绑定到 localhost / 配置中的私网接口。

  **QA Scenarios**：
  ```
  Scenario: 已鉴权 MCP 客户端读取 memory 并入队发送任务
    Tool: Bash
    Steps: npm run smoke:mcp
    Expected: bearer-auth 请求能读取 memory resource，工具调用后生成 1 条 outbox 记录
    Evidence: .sisyphus/evidence/task-10-mcp-surface.txt

  Scenario: 未鉴权 MCP 请求被拒绝
    Tool: Bash
    Steps: npm run test:integration -- mcp-auth-reject
    Expected: HTTP 401，且没有任何工具副作用
    Evidence: .sisyphus/evidence/task-10-mcp-surface-error.txt
  ```

  **Commit**: YES | Message: `feat(mcp): add authenticated internal protocol surface` | Files: `src/modules/mcp/**`, `src/modules/feishu/**`, `test/integration/mcp/**`

- [x] 11. 增加加固、可观测性、smoke 脚本与可恢复运行能力

  **要做什么**：加入结构化日志与 correlation ID，提供 `healthz` / `readyz`，为 Fastify 与 workers 加入优雅关闭流程，启动时检查 Postgres 与 Codex command 可用性，支持重启后恢复陈旧 jobs / outbox 发送，并提供 `smoke:feishu` 与 `smoke:mcp`。准备覆盖以下场景的 fixtures：非法签名、过期 timestamp、加密回调、重复回调、token 失效发送、Codex 超时、docs 发布失败、重启恢复。
  **禁止做什么**：不要要求人工修改数据库，也不要依赖人工验证恢复逻辑。

  **推荐 Agent Profile**：
  - Category: `unspecified-high` — 原因：跨模块稳定性、恢复能力与端到端验证
  - Skills: `[]` — 不需要额外技能
  - Omitted: `['writing']` — 不是文档工作

  **并行性**：Can Parallel: NO | Wave 3 | Blocks: Final verification only | Blocked By: 3-10

  **参考资料**：
  - External: `https://fastify.dev/docs/latest/Reference/Server/` — Fastify 生命周期与关闭钩子
  - External: `https://nodejs.org/api/process.html#signal-events` — 进程信号与优雅退出
  - External: `https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control` — 上游错误与频控观测背景

  **验收标准**：
  - [x] `npm run smoke:feishu` 覆盖合法回调、重复回调、非法签名、过期 timestamp、加密回调与重启恢复。
  - [x] `npm run smoke:mcp` 覆盖已鉴权与未鉴权路径。
  - [x] 进程重启后，运行中的陈旧任务能够被安全恢复。
  - [ ] correlation ID 能串联 ingress、Codex 执行、outbox 发送、docs 发布与 MCP 调用日志。

  **QA Scenarios**：
  ```
  Scenario: 全量 smoke 流程在干净启动后通过
    Tool: Bash
    Steps: docker compose up -d postgres && npm run build && npm run smoke:feishu && npm run smoke:mcp
    Expected: 所有 smoke 检查退出码为 0，并生成证据文件与 correlation ID 记录
    Evidence: .sisyphus/evidence/task-11-hardening.txt

  Scenario: 重启恢复后仅发生一次逻辑完成
    Tool: Bash
    Steps: docker compose up -d postgres && npm run test:integration -- restart-recovery
    Expected: reply/outbox 中的陈旧运行任务被回收；不会产生重复用户可见回复
    Evidence: .sisyphus/evidence/task-11-hardening-error.txt
  ```

  **Commit**: YES | Message: `feat(runtime): harden recovery logging and smoke checks` | Files: `src/**`, `scripts/**`, `test/**`

## Final Verification Wave（4 个并行 agent，全部必须通过）
- [x] F1. 计划一致性审计 — oracle
- [x] F2. 代码质量复核 — unspecified-high
- [x] F3. 真实人工式 QA — unspecified-high
- [x] F4. 范围一致性检查 — deep

## 提交策略
- 按 Metis 推荐的原子序列推进：bootstrap → ingress → outbound → Codex supervisor → worker orchestration → memory → MCP → hardening。
- 原则上每个任务一个 commit；除非该任务只涉及计划 / 证据文件。
- 提交信息格式：`type(scope): desc`。

## 成功标准
- 飞书私聊事件在上游重试情况下，系统内部仍保证“逻辑上只处理一次”。
- 用户会先收到一条处理中消息，然后收到一条最终成功回复或一条失败回复。
- 本机 Codex 子进程不会阻塞 webhook，且其运行时长、输出大小、并发数都被严格限制。
- 分层记忆带 provenance 与保留规则，能够稳定落库。
- P1 每日总结能够发布到飞书 Docs/Wiki，但该发布层不是回复成功的前置依赖。
- MCP 端点是私有的、已鉴权的，并且只暴露已批准的读 / 发送能力。
