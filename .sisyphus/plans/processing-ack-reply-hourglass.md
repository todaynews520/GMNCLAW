# Processing Ack Reply Hourglass

## TL;DR
> **Summary**: Change the Feishu `processing_ack` from a plain text message into a quoted reply to the user's original message with the exact content `⏳`, while also hardening Codex startup validation and failure classification.
> **Deliverables**:
> - Quoted `processing_ack` delivery via Feishu reply API
> - Ingress propagation of reply target metadata with no fallback when `message_id` is missing
> - Startup fail-fast validation for the configured Codex entrypoint path in `CODEX_ARGS`
> - Structured Codex/reply failure taxonomy for launch failure, empty output, timeout, and non-zero exit
> **Effort**: Short
> **Parallel**: YES - 2 waves
> **Critical Path**: 1 → 2 → 4

## Context
### Original Request
- Keep the two previously proposed hardening changes.
- Replace `“处理中，我整理一下，稍后回复你。”` with a quoted reply to the user's original message.
- The quoted reply content must be exactly one emoji: `⏳`.

### Interview Summary
- `processing_ack` currently comes from a fixed constant in `src/modules/feishu/webhook.ts:9` and is queued during ingress in `src/modules/feishu/ingest.ts:70-84`.
- The current outbound path only supports direct text sends through `src/modules/feishu/client.ts:190-205` and `src/modules/jobs/outbox.ts:115-119`.
- The current worker gating invariant in `src/modules/jobs/store.ts:117-123` must stay intact: reply jobs only start after `processing_ack` is marked `sent`.
- The user confirmed the “in-progress” emoji should be `⏳`, not a smiley.
- Test strategy is **tests-after** with the existing Vitest unit/integration style.

### Metis Review (gaps addressed)
- Keep scope narrow: only `processing_ack` gains quoted-reply behavior; `final_reply`, `failure_reply`, and docs notifications stay on the current direct-send path.
- Treat missing inbound `message_id` as unsupported for this feature; do not silently fall back to plain-text `processing_ack`.
- Reuse `outbox_messages.payload` for quoted-reply metadata instead of adding new database columns.
- Do not let Codex launch failures bypass the normal failure-reply path; classify them explicitly.

## Work Objectives
### Core Objective
Deliver a small, safe change set that makes the Feishu acknowledgement behave like a quoted in-progress reply (`⏳`) and removes avoidable ambiguity around Codex startup/runtime failures.

### Deliverables
- Feishu client support for `POST /open-apis/im/v1/messages/{message_id}/reply` for `processing_ack` only.
- `processing_ack` outbox payload contract containing quoted-reply target metadata.
- Webhook/ingress enforcement that supported quoted-ack events must carry a source `message_id`.
- Startup readiness check for the configured `CODEX_ARGS[0]` target when it is path-like.
- Reply/Codex failure reason taxonomy exposed in logs/tests without changing user-visible terminal reply texts.

### Definition of Done (verifiable conditions with commands)
- `npm test -- test/feishu-outbox.test.ts test/feishu-webhook.test.ts test/reply-flow.test.ts test/codex-supervisor.test.ts test/runtime-hardening.test.ts` passes.
- `npm run test:integration -- test/integration/jobs/worker-orchestration.test.ts test/integration/outbox/sender.test.ts` passes.
- `npm run typecheck` passes.
- `npm run build` passes.

### Must Have
- `processing_ack` must quote the original inbound Feishu message and send exactly `⏳`.
- `processing_ack` must continue to gate reply-job execution until delivery is marked `sent`.
- Missing `message_id` must not degrade to a plain-text ack; the event must be rejected/ignored before queuing quoted ack work.
- `final_reply` and `failure_reply` must remain plain direct sends.
- Codex startup/runtime failures must be distinguishable as `launch_failed`, `empty_output`, `timeout`, or `non_zero_exit`.
- Timeout failures must still map to the existing timeout user text; all other failures must still map to the existing generic failure text.

### Must NOT Have
- No full redesign of the outbound message abstraction.
- No new outbox kind solely for quoted acks.
- No fallback plain-text `processing_ack` path when quoted-reply prerequisites are missing.
- No change to worker priority, retry backoff, or terminal-reply mutual exclusion.
- No change to the final Codex reply wording or docs-publish behavior.

## Verification Strategy
> ZERO HUMAN INTERVENTION — all verification is agent-executed.
- Test decision: tests-after + Vitest
- QA policy: Every task includes exact unit/integration verification plus a failure-path scenario.
- Evidence: `.sisyphus/evidence/task-{N}-{slug}.{ext}`

## Execution Strategy
### Parallel Execution Waves
> Target: 5-8 tasks per wave. <3 per wave (except final) = under-splitting.
> Here the change is intentionally narrow; shared contracts are extracted into Task 1 to keep later work parallel-safe.

Wave 1: 1 quoted-ack outbound contract, 3 Codex startup validation

Wave 2: 2 ingress reply-target propagation, 4 reply failure taxonomy/logging

### Dependency Matrix (full, all tasks)
- 1 blocks 2 and partially informs 4.
- 2 depends on 1 and blocks final quoted-ack integration verification.
- 3 is independent of 1/2 and can run in parallel.
- 4 depends on 3 for shared failure terminology and on current reply/Codex flow references.

### Agent Dispatch Summary (wave → task count → categories)
- Wave 1 → 2 tasks → `unspecified-high`, `quick`
- Wave 2 → 2 tasks → `unspecified-high`, `quick`

## TODOs
> Implementation + Test = ONE task. Never separate.
> EVERY task MUST have: Agent Profile + Parallelization + QA Scenarios.

- [ ] 1. Add quoted `processing_ack` outbound contract and reply transport

  **What to do**: Extend the Feishu outbound surface so `processing_ack` can be delivered through `POST /open-apis/im/v1/messages/{message_id}/reply` while every other outbox kind stays on the existing direct-send endpoint. Use the existing `outbox_messages.payload` JSON to carry a minimal contract: `deliveryMode: "reply"`, `replyToMessageId: string`, and preserve `correlationId`. For the reply request, use `receive_id = recipientOpenId`, `msg_type = "text"`, `content = JSON.stringify({ text: "⏳" })`, and `uuid = sha1(idempotencyKey)` trimmed to 40 lowercase hex chars so it is always within Feishu's idempotency limit. Keep `kind: "processing_ack"`; do not create a new outbox kind.
  **Must NOT do**: Do not refactor all Feishu send paths into a new generic framework; do not move `final_reply`, `failure_reply`, or `docs_publish_notice` onto the reply endpoint.

  **Recommended Agent Profile**:
  - Category: `unspecified-high` — Reason: small but cross-cutting change across client, outbox routing, and tests
  - Skills: `[]` — No additional skill is required
  - Omitted: `['frontend-ui-ux', 'playwright']` — No UI/browser work exists here

  **Parallelization**: Can Parallel: NO | Wave 1 | Blocks: 2 | Blocked By: none

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/feishu/client.ts:85-123` — existing client retry wrapper shape for direct-send requests
  - Pattern: `src/modules/feishu/client.ts:190-205` — current plain direct-send HTTP request to preserve for non-ack messages
  - Pattern: `src/modules/jobs/outbox.ts:97-127` — current outbox delivery branch and audit write path
  - API/Type: `src/db/schema.ts:204-245` — `outbox_messages.payload` is already JSONB and can hold reply metadata without schema expansion
  - Test: `test/feishu-outbox.test.ts:100-211` — existing Feishu outbox unit-test style and transport mocking pattern
  - External: `https://open.feishu.cn/document/server-docs/im-v1/message/reply` — official Feishu reply endpoint

  **Acceptance Criteria** (agent-executable only):
  - [ ] `npm test -- test/feishu-outbox.test.ts` passes.
  - [ ] The unit tests verify that `processing_ack` uses the Feishu reply endpoint and sends exact content `⏳`.
  - [ ] The unit tests verify that `final_reply` still uses `POST /open-apis/im/v1/messages?receive_id_type=open_id`.
  - [ ] The outbox audit path still records `deliveredMessageId` for sent quoted acknowledgements.

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: processing_ack routes to Feishu reply endpoint
    Tool: Bash
    Steps: npm test -- test/feishu-outbox.test.ts
    Expected: A unit assertion proves processing_ack calls the reply transport with replyToMessageId and exact body content ⏳; final_reply remains on direct-send transport
    Evidence: .sisyphus/evidence/task-1-processing-ack-transport.txt

  Scenario: non-ack messages do not regress onto reply transport
    Tool: Bash
    Steps: npm test -- test/feishu-outbox.test.ts
    Expected: A unit assertion proves final_reply/failure_reply continue to call only the existing direct-send transport path
    Evidence: .sisyphus/evidence/task-1-processing-ack-transport-error.txt
  ```

  **Commit**: YES | Message: `feat(feishu): send processing ack as quoted hourglass reply` | Files: `src/modules/feishu/client.ts`, `src/modules/jobs/outbox.ts`, `test/feishu-outbox.test.ts`

- [ ] 2. Propagate reply-target metadata during ingress and enforce the `message_id` invariant

  **What to do**: Ensure every supported quoted-ack ingress path passes the original inbound `message_id` into the queued `processing_ack` payload as `replyToMessageId`. For webhook mode, stop treating `message_id` as optional for supported p2p text events; if it is missing, return an invalid/ignored event before any inbox/job/outbox writes occur. Preserve the existing SDK and long-connection behavior that already refuse events without `message_id`. Keep `messageText` for the ack set to exact `⏳` so persisted queue state matches delivered content.
  **Must NOT do**: Do not introduce a fallback direct-send ack when `message_id` is absent; do not alter final reply or failure reply payload shapes.

  **Recommended Agent Profile**:
  - Category: `unspecified-high` — Reason: ingress normalization and queued payload contract must stay consistent across modes
  - Skills: `[]` — No additional skill is required
  - Omitted: `['writing']` — Not a documentation task

  **Parallelization**: Can Parallel: NO | Wave 2 | Blocks: none | Blocked By: 1

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/feishu/webhook.ts:173-232` — webhook normalization currently allows optional `messageId`
  - Pattern: `src/modules/feishu/ingest.ts:61-84` — user turn persistence and `processing_ack` outbox creation happen in one transaction
  - Pattern: `src/modules/feishu/sdkAdapter.ts:85-113` — SDK ingress already rejects missing `message_id`
  - Pattern: `src/modules/feishu/longConnection.ts:141-168` — long-connection ingress already rejects missing `message_id`
  - Pattern: `src/modules/jobs/store.ts:117-123` — reply job claiming is gated on `processing_ack.status = 'sent'`
  - Test: `test/feishu-webhook.test.ts` — existing webhook payload validation style
  - Test: `test/integration/jobs/worker-orchestration.test.ts:177-237` — existing gating assertion for `processing_ack`

  **Acceptance Criteria** (agent-executable only):
  - [ ] `npm test -- test/feishu-webhook.test.ts` passes.
  - [ ] `npm run test:integration -- test/integration/jobs/worker-orchestration.test.ts` passes.
  - [ ] The webhook tests verify that supported text events without `message_id` do not persist inbox/job/outbox records.
  - [ ] The integration tests verify the reply job remains blocked until the quoted `processing_ack` is marked sent.

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: supported webhook event queues quoted processing_ack metadata
    Tool: Bash
    Steps: npm test -- test/feishu-webhook.test.ts
    Expected: Unit assertions prove accepted p2p text events preserve source message_id and queue processing_ack payload.replyToMessageId with messageText === ⏳
    Evidence: .sisyphus/evidence/task-2-ingress-reply-target.txt

  Scenario: missing message_id is rejected before queueing quoted ack
    Tool: Bash
    Steps: npm test -- test/feishu-webhook.test.ts && npm run test:integration -- test/integration/jobs/worker-orchestration.test.ts
    Expected: Webhook path refuses the event without new inbox/job/outbox rows; worker gating behavior for valid quoted acks remains unchanged
    Evidence: .sisyphus/evidence/task-2-ingress-reply-target-error.txt
  ```

  **Commit**: YES | Message: `fix(feishu): require source message id for quoted ack` | Files: `src/modules/feishu/webhook.ts`, `src/modules/feishu/ingest.ts`, `test/feishu-webhook.test.ts`, `test/integration/jobs/worker-orchestration.test.ts`

- [ ] 3. Add startup fail-fast validation for the configured `CODEX_ARGS` target path

  **What to do**: Extend startup validation so readiness checks verify the configured Codex entrypoint file referenced by `CODEX_ARGS[0]` when it is path-like (absolute path, drive path, or contains path separators). Resolve relative targets against `CODEX_WORKDIR`. Mark startup not ready when the target is missing or resolves to a directory instead of a file. Keep the existing `codexCommand` availability check intact; this task adds a second layer specifically for the configured script/entrypoint target. Preserve the current `StartupChecksResult` shape; surface this check through the existing `errors` array using exact tokens `codex_args_target_missing` and `codex_args_target_not_file` rather than adding a new top-level readiness boolean.
  **Must NOT do**: Do not validate Unix execute bits; do not invent a shell-based heuristic; do not broaden this into generic validation for every arg.

  **Recommended Agent Profile**:
  - Category: `quick` — Reason: small runtime-hardening change with targeted tests
  - Skills: `[]` — No additional skill is required
  - Omitted: `['oracle']` — Architecture is already decided

  **Parallelization**: Can Parallel: YES | Wave 1 | Blocks: 4 | Blocked By: none

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/config/index.ts:56-60` — current `CODEX_ARGS` parsing semantics from comma-delimited env input
  - Pattern: `src/app/runtime.ts:29-75` — current startup check structure and error token emission
  - Pattern: `test/runtime-hardening.test.ts:53-62` — existing readiness failure assertion style
  - External: `https://nodejs.org/api/path.html` — path resolution semantics across win32 and relative paths

  **Acceptance Criteria** (agent-executable only):
  - [ ] `npm test -- test/runtime-hardening.test.ts` passes.
  - [ ] Tests verify a path-like `CODEX_ARGS[0]` that points to an existing file keeps startup ready.
  - [ ] Tests verify a missing path-like `CODEX_ARGS[0]` adds a deterministic readiness error token.
  - [ ] Tests verify a path-like `CODEX_ARGS[0]` that resolves to a directory adds a deterministic readiness error token.

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: existing CODEX_ARGS target file passes startup checks
    Tool: Bash
    Steps: npm test -- test/runtime-hardening.test.ts
    Expected: Unit assertions prove runStartupChecks stays ready when CODEX_COMMAND is valid and CODEX_ARGS[0] resolves to an existing file
    Evidence: .sisyphus/evidence/task-3-codex-target-check.txt

  Scenario: invalid CODEX_ARGS target path fails readiness deterministically
    Tool: Bash
    Steps: npm test -- test/runtime-hardening.test.ts
    Expected: Unit assertions prove missing-file and directory-path cases return not-ready with exact error tokens and do not rely on platform-specific execute-bit logic
    Evidence: .sisyphus/evidence/task-3-codex-target-check-error.txt
  ```

  **Commit**: YES | Message: `chore(runtime): validate codex args target path` | Files: `src/app/runtime.ts`, `test/runtime-hardening.test.ts`

- [ ] 4. Classify reply failures and keep launch errors inside the normal failure-reply path

  **What to do**: Make Codex/reply failure outcomes deterministic and machine-readable. Extend `CodexExecutionStatus` with `launch_failed` and change the child-process `error` path to resolve a normal execution result plus audit event `codex_launch_failed` instead of rejecting the promise. Preserve `empty_output` for blank stdout, collapse timeout/killed to `timeout`, and convert non-zero exit to `non_zero_exit`. Ensure `processReplyJob` never leaks launch errors upward without enqueueing a failure reply. Keep the current user-facing failure texts unchanged: timeout uses `REPLY_TIMEOUT_TEXT`; all other failure classes use `REPLY_FAILURE_TEXT`. Update audit/log payloads so the reason token is visible in tests and worker logs.
  **Must NOT do**: Do not change final reply success semantics; do not alter terminal outbox mutual exclusion; do not rewrite worker retry policy.

  **Recommended Agent Profile**:
  - Category: `unspecified-high` — Reason: touches Codex adapter result semantics, reply flow, and worker-visible logging behavior
  - Skills: `[]` — No additional skill is required
  - Omitted: `['playwright']` — Pure backend/runtime work

  **Parallelization**: Can Parallel: YES | Wave 2 | Blocks: none | Blocked By: 3

  **References** (executor has NO interview context — be exhaustive):
  - Pattern: `src/modules/codex/index.ts:125-259` — current spawn lifecycle, timeout handling, and audit event recording
  - Pattern: `src/modules/reply/index.ts:203-242` — current success/failure mapping and user-visible failure text behavior
  - Pattern: `src/app/application.ts:146-179` — worker failure logging and special handling when `processing_ack` itself fails
  - Test: `test/reply-flow.test.ts:110-235` — current reply failure-path assertions and reason tokens
  - Test: `test/codex-supervisor.test.ts:29-110` — current Codex adapter timing/audit test style

  **Acceptance Criteria** (agent-executable only):
  - [ ] `npm test -- test/reply-flow.test.ts test/codex-supervisor.test.ts` passes.
  - [ ] Tests verify launch/spawn failure becomes `launch_failed` and still enqueues the generic failure reply.
  - [ ] Tests verify empty stdout remains `empty_output` and still enqueues the generic failure reply.
  - [ ] Tests verify timeout/killed map to `timeout` and still enqueue `REPLY_TIMEOUT_TEXT`.
  - [ ] Tests verify non-zero exit maps to `non_zero_exit` and still enqueues `REPLY_FAILURE_TEXT`.

  **QA Scenarios** (MANDATORY — task incomplete without these):
  ```
  Scenario: Codex launch and runtime failure taxonomy is fully covered
    Tool: Bash
    Steps: npm test -- test/reply-flow.test.ts test/codex-supervisor.test.ts
    Expected: Unit assertions prove launch_failed, empty_output, timeout, and non_zero_exit each produce the exact expected reason token and matching user-visible failure text
    Evidence: .sisyphus/evidence/task-4-reply-failure-taxonomy.txt

  Scenario: launch failure does not escape without a failure reply
    Tool: Bash
    Steps: npm test -- test/reply-flow.test.ts
    Expected: A unit assertion proves a spawn/startup error does not throw past processReplyJob before enqueueFailureReply is called
    Evidence: .sisyphus/evidence/task-4-reply-failure-taxonomy-error.txt
  ```

  **Commit**: YES | Message: `improve(reply): classify codex failure reasons` | Files: `src/modules/codex/index.ts`, `src/modules/reply/index.ts`, `src/app/application.ts`, `test/reply-flow.test.ts`, `test/codex-supervisor.test.ts`

## Final Verification Wave (4 parallel agents, ALL must APPROVE)
- [ ] F1. Plan Compliance Audit — oracle
- [ ] F2. Code Quality Review — unspecified-high
- [ ] F3. Real Manual QA — unspecified-high (+ playwright if UI)
- [ ] F4. Scope Fidelity Check — deep

## Commit Strategy
- Commit 1: quoted-ack outbound contract + ingress metadata
- Commit 2: Codex startup validation + reply failure taxonomy/logging
- Commit format: `type(scope): desc`

## Success Criteria
- A supported inbound private text message causes `processing_ack` to be sent as a quoted reply with exact content `⏳`.
- The reply worker still waits for `processing_ack.status = 'sent'` before claiming work.
- Events missing a usable `message_id` do not enqueue a degraded plain-text ack.
- Startup/readiness surfaces a deterministic error when the configured Codex entrypoint path in `CODEX_ARGS` is missing or invalid.
- Logs/tests distinguish launch failure, empty output, timeout, and non-zero exit without changing current user-facing failure texts.
