import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import {
  conversationTurns,
  feishuInboxEvents,
  outboxMessages,
  replyJobs,
} from "../../../src/db";
import {
  DrizzleReplyFlowStore,
  REPLY_FAILURE_TEXT,
  processReplyJob,
} from "../../../src/modules/reply";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("reply flow integration", () => {
  let db: AppDatabase;
  let pool: Awaited<ReturnType<typeof createIntegrationDatabase>>["pool"];

  beforeAll(async () => {
    const database = await createIntegrationDatabase();
    db = database.db;
    pool = database.pool;
  });

  afterAll(async () => {
    await pool?.end();
  });

  beforeEach(async () => {
    await resetIntegrationDatabase(pool);
  });

  async function seedReplyJob(replyJobId = "reply-job-1") {
    const [event] = await db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: `event:${replyJobId}`,
        feishuEventId: `evt:${replyJobId}`,
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-1",
        senderOpenId: "ou_123",
        messageId: `om:${replyJobId}`,
        eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });

    const [job] = await db
      .insert(replyJobs)
      .values({
        id: replyJobId,
        conversationId: "chat-1",
        sourceInboxEventId: event.id,
        dedupeKey: `reply:${replyJobId}`,
        status: "queued",
      })
      .returning({ id: replyJobs.id });

    await db.insert(conversationTurns).values({
      conversationId: "chat-1",
      replyJobId: job.id,
      inboxEventId: event.id,
      role: "user",
      content: "你好",
      sourceMessageId: `om:${replyJobId}`,
    });

    return job.id;
  }

  it("persists assistant turn and final reply on success", async () => {
    const replyJobId = await seedReplyJob("reply-success");
    const store = new DrizzleReplyFlowStore(db);

    const result = await processReplyJob({
      replyJobId,
      store,
      codex: {
        run: async () => ({
          status: "succeeded" as const,
          exitCode: 0,
          signal: null,
          stdout: "最终回复",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          startedAt: new Date(),
          finishedAt: new Date(),
          runtimeMs: 10,
        }),
      },
    });

    const assistantTurns = await db
      .select({ content: conversationTurns.content })
      .from(conversationTurns)
      .where(eq(conversationTurns.role, "assistant"));
    const finalReplies = await db
      .select({ kind: outboxMessages.kind, text: outboxMessages.messageText })
      .from(outboxMessages)
      .where(eq(outboxMessages.kind, "final_reply"));

    expect(result).toEqual({ kind: "succeeded", replyText: "最终回复" });
    expect(assistantTurns).toEqual([{ content: "最终回复" }]);
    expect(finalReplies).toEqual([{ kind: "final_reply", text: "最终回复" }]);
  });

  it("enqueues one failure reply on Codex timeout", async () => {
    const replyJobId = await seedReplyJob("reply-timeout");
    const store = new DrizzleReplyFlowStore(db);

    const result = await processReplyJob({
      replyJobId,
      store,
      codex: {
        run: async () => ({
          status: "timed_out" as const,
          exitCode: null,
          signal: "SIGTERM",
          stdout: "",
          stderr: "timeout",
          stdoutTruncated: false,
          stderrTruncated: false,
          startedAt: new Date(),
          finishedAt: new Date(),
          runtimeMs: 120_000,
        }),
      },
    });

    const failureReplies = await db
      .select({ kind: outboxMessages.kind, text: outboxMessages.messageText })
      .from(outboxMessages)
      .where(eq(outboxMessages.kind, "failure_reply"));

    expect(result).toEqual({ kind: "failed", reason: "timed_out" });
    expect(failureReplies).toEqual([
      { kind: "failure_reply", text: REPLY_FAILURE_TEXT },
    ]);
  });
});
