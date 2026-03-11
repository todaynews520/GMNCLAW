# Feishu Codex Reply Failure Remediation Plan

## TL;DR
> **Summary**: Fix the live path where Feishu private-message ingress works and the processing ack is sent, but the reply worker quickly fails before producing a Codex answer. The remediation hardens full Codex invocation validation, normalizes working-directory behavior, stabilizes child-process environment handling on Windows, and makes failure classification observable without changing Feishu queue semantics.
> **Deliverables**:
> - Full Codex invocation startup validation (`CODEX_COMMAND + CODEX_ARGS + CODEX_WORKDIR`)
> - Deterministic Codex child-process cwd/env behavior on Windows
> - Explicit Codex output/failure contract for reply processing
> - Unit + integration coverage for fast non-timeout failures
> - Updated config/docs/smoke expectations for the supported Codex launch mode
> **Effort**: Medium
> **Parallel**: YES - 2 waves
> **Critical Path**: 1 → 2/3/4 → 5 → 6 → 7 → 8

## Context
### Original Request
继续调试飞书联调：飞书后台已经配置好，现在飞书发送消息给服务，服务调用 Codex 来回答；当前现象是先收到“处理中”回复，随后收到“我这里处理超时了，请稍后再试。”。

### Interview Summary
- 当前代码库不是绿地项目，默认运行模式是 `FEISHU_MODE=long_connection`。
- 现场联调现象已确认：飞书入站成功，processing ack 成功，最终失败回复也成功送达。
- `server.log` 显示 reply 队列失败发生在 ack 之后约 466ms，属于快速失败，不是真实 120 秒超时。
- 实际 Codex 运行配置为：`CODEX_COMMAND=D:\ClaudeCode\nodejs\node.exe`、`CODEX_ARGS=D:\ClaudeCode\nodejs\node_global\node_modules\@openai\codex\bin\codex.js,exec,--json`、`CODEX_WORKDIR=.`。
- 本计划不重做 Feishu 接入，不替换 Codex 为 API/SDK；只修复 Codex 子进程执行链路及其可观测性。

### Metis Review (gaps addressed)
- 启动检查当前只验证 `CODEX_COMMAND --version`，必须升级为验证完整调用形态，而不是仅验证 `node.exe` 可执行。
- 必须锁定 `CODEX_WORKDIR=.` 的解析策略，否则服务启动目录变化会导致不可重复的故障。
- 必须明确 Codex 输出契约，不能继续把所有 reply 失败都表现成“超时”。
- 必须在不改动 Feishu ack/reply 队列顺序的前提下增加审计与测试，避免误修复到非根因模块。

## Work Objectives
### Core Objective
让现有 Feishu 私聊链路在保持 ingress、outbox、worker 排队语义不变的前提下，稳定执行配置化的本机 Codex 命令，并把快速失败、真实超时、空输出、输出契约不匹配这几类结果明确区分、可测试、可审计。

### Deliverables
- 启动期完整 Codex 调用校验能力。
- 绝对化/可验证的 Codex 工作目录解析逻辑。
- 针对 Windows 的受控子进程环境白名单策略。
- `exec --json` 场景下明确的输出提取或显式拒绝策略。
- reply worker 的失败分类与持久化错误原因增强。
- 与上述行为一致的单元测试、集成测试、配置样例、冒烟脚本/文档。

### Definition of Done (verifiable conditions with commands)
- `npm run test -- test/runtime-hardening.test.ts test/bootstrap.test.ts` passes.
- `npm run test -- test/codex-supervisor.test.ts test/reply-flow.test.ts` passes.
- `npm run test:integration -- test/integration/jobs/worker-orchestration.test.ts test/integration/reply/flow.test.ts` passes.
- `npm run typecheck` passes.
- `npm run build` passes.

### Must Have
- 保留 `processing_ack` 先发送、reply job 后 claim 的现有语义。
- 保留 Feishu long-connection 为默认接入模式。
- 启动检查必须覆盖完整 Codex 调用，而不仅是主命令可执行。
- reply 失败必须区分至少四类：`spawn/invocation failure`、`failed`、`timed_out|killed`、`empty_output|unsupported_output_contract`。
- 失败分类必须体现在测试可断言的数据面（返回值、audit、`reply_jobs.last_error`），而不是只靠日志肉眼排查。

### Must NOT Have (guardrails, AI slop patterns, scope boundaries)
- 不得改动 Feishu ingress、outbox 优先级、conversation lock、MCP 面、Docs 发布逻辑。
- 不得把 Codex CLI 替换成直接调用远程模型 API。
- 不得通过永久放开完整 `process.env` 来“碰碰运气”修复子进程环境。
- 不得继续把所有非成功情况都映射成“超时”这一种诊断语言。
- 不得要求人工飞书联调作为验收前提；验收必须由自动化测试完成。

## Verification Strategy
> ZERO HUMAN INTERVENTION — all verification is agent-executed.
- Test decision: tests-after on existing suite + targeted regression additions; framework is Vitest.
- QA policy: Every task includes agent-executed happy + failure scenarios.
- Evidence: `.sisyphus/evidence/task-{N}-{slug}.{ext}`

## Execution Strategy
### Parallel Execution Waves
> Target: 5-8 tasks per wave. Extract shared diagnostics first, then parallelize startup/cwd/env hardening before reply-contract work.

Wave 1: 1 diagnosis baseline, 2 startup invocation validation, 3 cwd normalization, 4 Windows child-env support

Wave 2: 5 Codex output contract, 6 reply failure classification, 7 integration regression coverage, 8 docs/config/smoke alignment

### Dependency Matrix (full, all tasks)
- 1 blocks 2-8.
- 2 blocks 5 and 8.
- 3 blocks 5 and 8.
- 4 blocks 5 and 7.
- 5 blocks 6 and 8.
- 6 blocks 7 and 8.
- 7 depends on 4 and 6.
- 8 depends on 2, 3, 5, and 6.

### Agent Dispatch Summary (wave → task count → categories)
- Wave 1 → 4 tasks → `quick`, `unspecified-high`, `deep`
- Wave 2 → 4 tasks → `unspecified-high`, `deep`, `writing`

## TODOs
> Implementation + Test = ONE task. Never separate.
> EVERY task MUST have: Agent Profile + Parallelization + QA Scenarios.

- [ ] 1. 建立 Codex 快速失败的回归基线与审计最小面

  **What to do**: 先把当前 live 故障转换成可自动化重现的本地回归：新增/扩展单测，覆盖 reply worker 在 Codex 子进程“快速非 0 退出”时的行为，并把 `CodexCliAdapter` 的审计面补到足以区分 `failed`、`timed_out`、`killed`、`spawn_error`、`empty_output`。在不改变 Feishu ack/reply 队列顺序的前提下，确保测试能断言 reply job 的失败种类与审计载荷，而不是只看到统一 fallback 文案。
  **Must NOT do**: 不得修改 `processing_ack` 先发再 claim reply 的语义；不得在这个任务里改变用户可见文案；不得引入真实 Feishu/Codex 外部依赖。

  **Recommended Agent Profile**:
  - Category: `unspecified-high` — Reason: 需要同时理解 worker、reply、codex audit 三层失败语义
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['playwright']` — 无浏览器验证

  **Parallelization**: Can Parallel: NO | Wave 1 | Blocks: 2-8 | Blocked By: none

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/reply/index.ts:203-247` — 当前 reply 成功/失败分流点，failure reply 从这里入队
  - Pattern: `src/modules/codex/index.ts:125-259` — 当前 Codex 子进程执行与 audit 记录点
  - Pattern: `src/modules/jobs/worker.ts:244-324` — worker 如何把 processor 结果映射到 complete / fail / retry
  - Pattern: `test/codex-supervisor.test.ts:29-111` — 现有 Codex adapter 单测风格
  - Pattern: `test/reply-flow.test.ts:77-211` — 现有 reply-flow 单测风格
  - Evidence: `server.log:19-25` — 现场证据：ack 发送成功后 reply worker 快速失败，随后 failure outbox 成功发送

  **Acceptance Criteria** (agent-executable only):
  - [ ] `test/codex-supervisor.test.ts` 覆盖快速非 0 退出，并断言 `status="failed"`、`exitCode`、`runtimeMs`、有界 stderr/stdout 审计片段。
  - [ ] `test/reply-flow.test.ts` 覆盖 Codex 快速失败时仅产生 1 条 `failure_reply`，且不产生 `final_reply`。
  - [ ] 审计/返回值层面可区分 `failed` 与 `timed_out`，不再只能依赖统一 fallback 文案。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: 快速非 0 退出被分类为 failed
    Tool: Bash
    Steps: npm run test -- test/codex-supervisor.test.ts
    Expected: Vitest 通过，且新增用例断言快速 exitCode=1 的结果为 status="failed"，不是 "timed_out"
    Evidence: .sisyphus/evidence/task-1-codex-failure-baseline.txt

  Scenario: reply 流对快速失败只入队 failure_reply
    Tool: Bash
    Steps: npm run test -- test/reply-flow.test.ts
    Expected: Vitest 通过，新增用例断言 failure_reply=1、final_reply=0
    Evidence: .sisyphus/evidence/task-1-codex-failure-baseline-error.txt
  ```

  **Commit**: YES | Message: `test(reply): capture codex fast-failure baseline` | Files: `test/codex-supervisor.test.ts`, `test/reply-flow.test.ts`, `src/modules/codex/**`, `src/modules/reply/**`

- [ ] 2. 把启动检查升级为“完整 Codex 调用”校验

  **What to do**: 在启动阶段显式验证完整调用形态，而不是只验证 `CODEX_COMMAND --version`。新增一个统一的 Codex launch 解析/校验步骤：解析命令、参数、工作目录；若 `CODEX_COMMAND` 是 `node`/`node.exe`，则要求首个参数为存在的 `codex.js` 脚本路径；若是直接 `codex` 可执行文件，则允许直接探测。启动检查必须在真正监听端口前失败，并把失败分类写入 `errors`，至少覆盖 `codex_command_unavailable`、`codex_script_missing`、`codex_workdir_invalid`、`codex_probe_failed`。
  **Must NOT do**: 不得在启动探针里执行真实 prompt；不得让探针触发网络调用；不得把错误继续留到 worker 阶段才暴露。

  **Recommended Agent Profile**:
  - Category: `deep` — Reason: 需要设计可移植的启动探测策略并与现有 readiness 契约兼容
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['git-master']` — 非 git 任务

  **Parallelization**: Can Parallel: YES | Wave 1 | Blocks: 5, 8 | Blocked By: 1

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/app/runtime.ts:29-75` — 当前启动检查实现，现仅验证 `command --version`
  - Pattern: `src/app/application.ts:210-228` — startup checks 失败时必须在 listen 前 fail-fast
  - Pattern: `test/runtime-hardening.test.ts:29-65` — 现有 readiness/startup 单测入口
  - Pattern: `src/config/index.ts:94-121` — 当前 Codex 配置读入点
  - External: `https://developers.openai.com/codex/cli/reference` — `--cd/-C` 与 CLI 调用选项参考

  **Acceptance Criteria** (agent-executable only):
  - [ ] `runStartupChecks()` 对无效脚本路径返回 `ready=false` 且包含 `codex_script_missing`。
  - [ ] `runStartupChecks()` 对无效工作目录返回 `ready=false` 且包含 `codex_workdir_invalid`。
  - [ ] 完整调用探针失败时服务不会进入 `app.listen()` / `mcpApp.listen()` 阶段。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: node.exe 可用但 codex.js 路径缺失时启动失败
    Tool: Bash
    Steps: npm run test -- test/runtime-hardening.test.ts
    Expected: Vitest 通过，新增用例断言 node.exe 本身可执行时仍会因脚本路径缺失而 startup check 失败
    Evidence: .sisyphus/evidence/task-2-startup-validation.txt

  Scenario: 无效工作目录在启动前被拦截
    Tool: Bash
    Steps: npm run test -- test/runtime-hardening.test.ts
    Expected: Vitest 通过，新增用例断言 invalid workdir 产生 codex_workdir_invalid
    Evidence: .sisyphus/evidence/task-2-startup-validation-error.txt
  ```

  **Commit**: YES | Message: `test(runtime): validate full codex invocation before startup` | Files: `src/app/runtime.ts`, `src/modules/codex/**`, `test/runtime-hardening.test.ts`

- [ ] 3. 规范化并固定 Codex 工作目录解析策略

  **What to do**: 把 `CODEX_WORKDIR` 从“启动位置相关的裸字符串”升级为受控解析结果。实现一个单一解析路径：相对路径一律相对 `process.cwd()` 解析成绝对路径，并在运行时/审计中暴露 resolved workdir；`.env.example` 与默认建议必须改成显式绝对路径指引或明确说明服务必须从仓库根目录启动。单测要覆盖从不同 launch cwd 启动时，`CODEX_WORKDIR=.` 的解析不会漂移成不可预测目录。
  **Must NOT do**: 不得偷偷依赖 `src/app/main.ts` 的当前实现来假定仓库根目录；不得保留“`.` 大概就是项目根目录”这种隐式假设。

  **Recommended Agent Profile**:
  - Category: `quick` — Reason: 变更面小，但必须非常精确
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['frontend-ui-ux']` — 无前端工作

  **Parallelization**: Can Parallel: YES | Wave 1 | Blocks: 5, 8 | Blocked By: 1

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/config/index.ts:60-65, 101-121` — 当前 args/workdir 只做字符串解析，未绝对化
  - Pattern: `src/app/main.ts:1-17` — 入口未固定 cwd
  - Pattern: `src/modules/codex/index.ts:144-148` — spawn 当前直接使用 `codexWorkdir`
  - Pattern: `.env.example:16-20` — 当前默认 `CODEX_WORKDIR=.`
  - External: `https://developers.openai.com/codex/cli/reference` — Codex CLI 支持显式设置工作目录，说明 cwd 是一等配置

  **Acceptance Criteria** (agent-executable only):
  - [ ] 运行态使用的 Codex workdir 为可断言的绝对路径。
  - [ ] 同一配置在不同 launch cwd 下解析结果一致，或在不一致时显式报错。
  - [ ] 审计事件中包含 resolved workdir，便于现场排障。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: 相对 workdir 被解析为稳定的绝对路径
    Tool: Bash
    Steps: npm run test -- test/runtime-hardening.test.ts test/codex-supervisor.test.ts
    Expected: Vitest 通过，新增用例断言 resolved workdir 为绝对路径并进入审计载荷
    Evidence: .sisyphus/evidence/task-3-workdir.txt

  Scenario: launch cwd 漂移不会静默误用错误目录
    Tool: Bash
    Steps: npm run test -- test/runtime-hardening.test.ts
    Expected: Vitest 通过，新增用例断言 cwd 漂移时要么解析稳定、要么显式失败，不允许静默成功
    Evidence: .sisyphus/evidence/task-3-workdir-error.txt
  ```

  **Commit**: YES | Message: `fix(codex): normalize resolved workdir` | Files: `src/config/index.ts`, `src/app/runtime.ts`, `src/modules/codex/index.ts`, `.env.example`, `test/runtime-hardening.test.ts`, `test/codex-supervisor.test.ts`

- [ ] 4. 为 Windows 场景收敛可支持的 Codex 子进程环境

  **What to do**: 在 `buildCodexEnvironment()` 中定义明确支持的 Windows 自动化运行面，保留最小但足够的环境变量集合：`PATH`、`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`、`SystemRoot`、`COMSPEC`、`TEMP`、`TMP`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`CODEX_HOME`。将支持策略写死为：优先支持 API key 自动化，其次支持 `CODEX_HOME`/`~/.codex/auth.json` 或 OS 凭据缓存；不支持依赖其它未声明环境变量的隐式行为。为 Windows 场景添加单测，确保 secrets 仍被 redact，且 child env 中不泄漏无关变量。
  **Must NOT do**: 不得永久透传完整 `process.env`；不得为了“修复”而把所有系统变量无差别放开；不得把认证模式继续留成未定义状态。

  **Recommended Agent Profile**:
  - Category: `deep` — Reason: 需要在安全边界与 Windows 兼容性之间做精确收敛
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['playwright']` — 无 UI 验证

  **Parallelization**: Can Parallel: YES | Wave 1 | Blocks: 5, 7 | Blocked By: 1

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/codex/index.ts:7-14, 92-113` — 当前 child env allowlist 与 secret redaction 实现
  - Pattern: `test/codex-supervisor.test.ts:30-57` — 现有 env/redaction 测试模式
  - External: `https://developers.openai.com/codex/auth` — Codex CLI 认证缓存位于 `~/.codex/auth.json` 或 OS credential store；自动化推荐 API key
  - External: `https://developers.openai.com/codex/windows` — Windows 原生运行与工作目录/沙箱注意事项

  **Acceptance Criteria** (agent-executable only):
  - [ ] `buildCodexEnvironment()` 包含上面列出的受支持最小集合，并排除无关变量。
  - [ ] redaction 继续覆盖 `OPENAI_API_KEY`、`OPENAI_BASE_URL`、`CODEX_HOME` 等敏感值。
  - [ ] 新增测试能证明支持 API key 自动化和基于 `CODEX_HOME` 的文件凭据路径，不依赖完整环境透传。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: Windows 最小环境集合足以构造受控 child env
    Tool: Bash
    Steps: npm run test -- test/codex-supervisor.test.ts
    Expected: Vitest 通过，新增用例断言允许变量集合准确、敏感字段被 redact、无关字段未透传
    Evidence: .sisyphus/evidence/task-4-env.txt

  Scenario: 不允许通过完整 process.env 旁路修复
    Tool: Bash
    Steps: npm run test -- test/codex-supervisor.test.ts
    Expected: Vitest 通过，新增用例断言未知变量不会进入 child env
    Evidence: .sisyphus/evidence/task-4-env-error.txt
  ```

  **Commit**: YES | Message: `fix(codex): support bounded windows child env` | Files: `src/modules/codex/index.ts`, `test/codex-supervisor.test.ts`, `README.md`, `.env.example`

- [ ] 5. 把 reply 管道的 Codex 输出契约固定为“最终消息 stdout”模式

  **What to do**: 根据 Codex 官方 non-interactive 文档，把服务支持的运行契约固定为：`codex exec` 在 stderr 输出进度，在 stdout 输出最终消息；`--json` 会把 stdout 变成 JSONL 事件流，因此 **本服务不支持** 在 reply 管道中使用 `--json`。实现以下策略：启动配置校验/探针阶段一旦发现 `CODEX_ARGS` 含 `--json`，立即失败并提示改为 plain stdout 模式；reply 成功分支只读取 `stdout.trim()` 作为最终回复，不再把 `stderr` 当作可回发给飞书的候选正文；成功但 stdout 为空时显式分类为 `empty_output`。
  **Must NOT do**: 不得继续把 `stderr` 兜底发给用户；不得隐式保留 `--json` 兼容；不得编造 JSON 解析规则。

  **Recommended Agent Profile**:
  - Category: `deep` — Reason: 这里决定了运行契约和配置兼容策略
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['git-master']` — 非 git 任务

  **Parallelization**: Can Parallel: NO | Wave 2 | Blocks: 6, 8 | Blocked By: 2, 3, 4

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/reply/index.ts:224-247` — 当前 success 分支使用 `stdout.trim() || stderr.trim()`
  - Pattern: `src/config/index.ts:60-65, 101-121` — 这里适合增加 args 级别的配置约束
  - Pattern: `.env.example:16-20` — 当前默认仍是 `exec,--json`
  - External: `https://developers.openai.com/codex/noninteractive` — 官方说明：`codex exec` 把最终消息输出到 stdout，而 `--json` 把 stdout 变成 JSONL 事件流

  **Acceptance Criteria** (agent-executable only):
  - [ ] 配置校验或 startup probe 会拒绝包含 `--json` 的 `CODEX_ARGS`，错误可测试断言。
  - [ ] reply success 只使用 stdout 作为最终回复正文。
  - [ ] success 且 stdout 为空时返回明确的 `empty_output` 分类，而不是把 stderr 发回飞书。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: JSON 模式配置在启动前被拒绝
    Tool: Bash
    Steps: npm run test -- test/bootstrap.test.ts test/runtime-hardening.test.ts
    Expected: Vitest 通过，新增用例断言包含 --json 的 CODEX_ARGS 会触发明确的 unsupported/invalid config 失败
    Evidence: .sisyphus/evidence/task-5-output-contract.txt

  Scenario: 成功输出为空时不会把 stderr 当成用户回复
    Tool: Bash
    Steps: npm run test -- test/reply-flow.test.ts test/codex-supervisor.test.ts
    Expected: Vitest 通过，新增用例断言 stdout 为空时 result 被归类为 empty_output，并走 failure 路径
    Evidence: .sisyphus/evidence/task-5-output-contract-error.txt
  ```

  **Commit**: YES | Message: `fix(reply): enforce plain stdout codex contract` | Files: `src/config/index.ts`, `src/modules/reply/index.ts`, `.env.example`, `test/bootstrap.test.ts`, `test/runtime-hardening.test.ts`, `test/reply-flow.test.ts`

- [ ] 6. 细化 reply 失败分类并校正用户可见文案

  **What to do**: 把当前“所有失败都回复超时文案”的行为改成与实际失败类型一致。明确映射：`timed_out` / `killed` → 保留现有超时文案；`failed` / `spawn_error` / `empty_output` / `unsupported_output_contract` → 使用新的通用失败文案 `我这边处理失败了，请稍后再试。`。同时把具体失败原因写入 `reply_jobs.last_error`、worker failure payload、Codex audit，确保后续排障不再依赖模糊的统一文案。
  **Must NOT do**: 不得把底层 stderr 原文直接回给飞书用户；不得改变 processing ack 文案；不得让 timeout 与 fast-failure 继续共用同一个内部 reason。

  **Recommended Agent Profile**:
  - Category: `unspecified-high` — Reason: 需要在用户文案、错误持久化、worker 结果之间同时对齐
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['writing']` — 不是长文档任务，主要是代码契约修复

  **Parallelization**: Can Parallel: NO | Wave 2 | Blocks: 7, 8 | Blocked By: 5

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/reply/index.ts:12-13, 230-247` — 当前 failure 文案与失败分流逻辑
  - Pattern: `src/app/application.ts:148-181` — outbox processing_ack 失败时当前如何写 reply job 错误
  - Pattern: `src/modules/jobs/worker.ts:268-320` — processor result 如何转成 store.failJob / afterFailure
  - Pattern: `src/db/schema.ts` — `reply_jobs.last_error` 持久化字段定义所在文件
  - Pattern: `test/integration/reply/flow.test.ts:114-146` — 当前只验证 timeout failure reply 的集成测试

  **Acceptance Criteria** (agent-executable only):
  - [ ] 非超时失败与超时失败会产生不同的用户文案。
  - [ ] `reply_jobs.last_error` 能区分至少 `failed`、`timed_out`、`empty_output`、`unsupported_output_contract`。
  - [ ] worker/reply 测试能直接断言错误分类，而不依赖日志文本。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: fast failure 返回“处理失败”而不是“处理超时”
    Tool: Bash
    Steps: npm run test -- test/reply-flow.test.ts
    Expected: Vitest 通过，新增用例断言 status=failed 时 failure_reply 文案为通用失败文案
    Evidence: .sisyphus/evidence/task-6-failure-classification.txt

  Scenario: true timeout 仍保留超时文案
    Tool: Bash
    Steps: npm run test -- test/reply-flow.test.ts test/codex-supervisor.test.ts
    Expected: Vitest 通过，新增/更新用例断言 timed_out 或 killed 时仍返回超时文案
    Evidence: .sisyphus/evidence/task-6-failure-classification-error.txt
  ```

  **Commit**: YES | Message: `fix(reply): classify timeout and fast failures separately` | Files: `src/modules/reply/index.ts`, `src/modules/jobs/worker.ts`, `src/app/application.ts`, `src/db/**`, `test/reply-flow.test.ts`, `test/integration/reply/flow.test.ts`

- [ ] 7. 为 worker + integration 链路补齐非超时失败回归

  **What to do**: 在集成层证明完整链路：processing ack 已 sent → reply job 才被 claim → Codex 快速失败 → 仅入队 1 条 failure reply → 不生成 final reply。必要时扩展 integration helper 或 store fixture，但不得引入真实 Feishu/Codex 依赖。把现场 server.log 对应的快速失败路径转成稳定集成用例，覆盖 worker 完整处理，而不是只测纯函数。
  **Must NOT do**: 不得绕过 `claimNextReplyJob()` 的 ack gating；不得直接 mock 掉整个 worker 协调器；不得把集成测试退化为只断言日志输出。

  **Recommended Agent Profile**:
  - Category: `unspecified-high` — Reason: 需要把单点修复落实到跨表/跨队列的真实集成行为
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['playwright']` — 无浏览器场景

  **Parallelization**: Can Parallel: NO | Wave 2 | Blocks: 8 | Blocked By: 4, 6

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/jobs/store.ts:103-137` — reply claim 明确依赖 `processing_ack.status = 'sent'`
  - Pattern: `src/modules/jobs/worker.ts:199-320` — 完整 worker loop 与 processor 结果处理
  - Pattern: `src/app/application.ts:75-183` — 实际 processor 组装点
  - Pattern: `test/integration/jobs/worker-orchestration.test.ts:177-226` — 现有 ack gating 集成覆盖
  - Pattern: `test/integration/reply/flow.test.ts:39-147` — 现有 reply integration 种子与断言风格
  - Evidence: `server.log:23-25` — 现场链路：ack sent → reply failed → failure outbox sent

  **Acceptance Criteria** (agent-executable only):
  - [ ] 集成测试证明 processing ack sent 之前 reply job 不可 claim。
  - [ ] 集成测试证明快速 Codex 失败只产生 1 条 failure reply。
  - [ ] 集成测试证明该失败路径下不存在 `final_reply` 记录。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: ack gating + fast failure integration 通过
    Tool: Bash
    Steps: npm run test:integration -- test/integration/jobs/worker-orchestration.test.ts test/integration/reply/flow.test.ts
    Expected: Vitest 通过，新增用例断言 ack gating、生效后的 fast failure、failure_reply=1、final_reply=0
    Evidence: .sisyphus/evidence/task-7-integration-regression.txt

  Scenario: 失败路径不会意外生成 final reply
    Tool: Bash
    Steps: npm run test:integration -- test/integration/reply/flow.test.ts
    Expected: Vitest 通过，新增用例断言失败链路下查询不到 final_reply 行
    Evidence: .sisyphus/evidence/task-7-integration-regression-error.txt
  ```

  **Commit**: YES | Message: `test(integration): lock fast codex failure reply behavior` | Files: `test/integration/jobs/worker-orchestration.test.ts`, `test/integration/reply/flow.test.ts`, `test/integration/helpers/**`, `src/modules/jobs/**`, `src/modules/reply/**`

- [ ] 8. 对齐配置样例、README 与 smoke 入口的受支持运行方式

  **What to do**: 把对外说明更新为与修复后的运行契约一致：`.env.example` 不再默认 `exec,--json`，README 明确说明服务支持 plain `codex exec` final-stdout 模式、启动前会校验完整调用、`CODEX_WORKDIR` 应配置为稳定绝对路径、自动化推荐 API key 或受控 `CODEX_HOME`。同步更新 `dev:config-check`、相关 smoke 脚本/示例，确保文档、配置样例、测试预期三者一致。
  **Must NOT do**: 不得保留与代码行为冲突的配置示例；不得只改 README 而不改 `.env.example`；不得把未支持的 `--json` 模式继续留在样例中。

  **Recommended Agent Profile**:
  - Category: `writing` — Reason: 需要精确同步 README、配置样例、脚本说明
  - Skills: `[]` — 无额外技能要求
  - Omitted: `['frontend-ui-ux']` — 无 UI 工作

  **Parallelization**: Can Parallel: NO | Wave 2 | Blocks: Final Verification | Blocked By: 2, 3, 5, 6, 7

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `README.md:17-59, 61-68` — 运行前准备、常用命令、长连接排障说明
  - Pattern: `.env.example:1-32` — 当前配置样例
  - Pattern: `package.json:7-20` — 已暴露的 dev/test/smoke 命令
  - Pattern: `scripts/smokeFeishuWs.ts:8-35` — 当前长连接 smoke 入口
  - Pattern: `scripts/configCheck.ts` — 配置检查脚本入口
  - External: `https://developers.openai.com/codex/noninteractive` — plain stdout vs `--json` JSONL 官方说明
  - External: `https://developers.openai.com/codex/auth` — 自动化推荐 API key、凭据缓存说明

  **Acceptance Criteria** (agent-executable only):
  - [ ] `.env.example` 与 README 不再默认或推荐 `--json` reply 模式。
  - [ ] README 明确描述受支持的 Codex 启动模式、auth 方式、workdir 要求。
  - [ ] `npm run test -- test/bootstrap.test.ts` 通过，配置说明与校验行为一致。

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: 配置样例与校验行为一致
    Tool: Bash
    Steps: npm run test -- test/bootstrap.test.ts
    Expected: Vitest 通过，相关用例断言默认/推荐配置与当前代码约束一致
    Evidence: .sisyphus/evidence/task-8-docs-config.txt

  Scenario: 类型检查与构建在更新后的文档/配置代码下通过
    Tool: Bash
    Steps: npm run typecheck && npm run build
    Expected: 两个命令退出码均为 0
    Evidence: .sisyphus/evidence/task-8-docs-config-error.txt
  ```

  **Commit**: YES | Message: `docs(config): align supported codex runtime contract` | Files: `README.md`, `.env.example`, `scripts/**`, `src/config/**`, `test/bootstrap.test.ts`

## Final Verification Wave (4 parallel agents, ALL must APPROVE)
- [ ] F1. Plan Compliance Audit — oracle
- [ ] F2. Code Quality Review — unspecified-high
- [ ] F3. Real Manual QA — unspecified-high
- [ ] F4. Scope Fidelity Check — deep

## Commit Strategy
- Commit 1: `test(runtime): validate full codex invocation before startup`
- Commit 2: `fix(codex): stabilize cwd env and output contract`
- Commit 3: `test(reply): harden non-timeout failure regression coverage`
- Commit 4: `docs(config): align codex runtime guidance and smoke expectations`

## Success Criteria
- 现场故障对应的快速 reply 失败可被自动化重现，并能区分为非超时失败。
- 启动阶段能在命令、脚本路径、工作目录任一错误时失败，而不是服务启动后才暴露。
- Windows 下受支持的 Codex 认证/配置路径可在受控子进程环境中稳定运行。
- 成功输出只会生成 `final_reply`；失败输出只会生成 `failure_reply`；两者不会并存。
