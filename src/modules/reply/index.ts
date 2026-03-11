import { and, asc, eq, isNull, sql } from "drizzle-orm";

import type { AppDatabase } from "../../db";
import {
  conversationTurns,
  feishuInboxEvents,
  outboxMessages,
  replyJobs,
} from "../../db";
import type { CodexCliAdapter } from "../codex";

export const REPLY_TIMEOUT_TEXT = "我这边处理超时了，请稍后再试。";
export const REPLY_FAILURE_TEXT = "我这边处理失败了，请稍后再试。";

export type ReplyContext = {
  replyJobId: string;
  conversationId: string;
  replyDedupeKey: string;
  userOpenId: string;
  correlationId: string | null;
  turns: Array<{
    role: "user" | "assistant" | "system";
    content: string;
  }>;
};

export type ReplyFlowStore = {
  getReplyContext(replyJobId: string): Promise<ReplyContext | null>;
  persistAssistantTurn(replyJobId: string, content: string): Promise<void>;
  enqueueFinalReply(replyJobId: string, text: string): Promise<void>;
  enqueueFailureReply(replyJobId: string, text: string): Promise<void>;
};

type TerminalReplyKind = "final_reply" | "failure_reply";

export class DrizzleReplyFlowStore implements ReplyFlowStore {
  constructor(private readonly db: AppDatabase) {}

  async getReplyContext(replyJobId: string): Promise<ReplyContext | null> {
    const jobs = await this.db
      .select({
        replyJobId: replyJobs.id,
        conversationId: replyJobs.conversationId,
        replyDedupeKey: replyJobs.dedupeKey,
        userOpenId: feishuInboxEvents.senderOpenId,
        correlationId: sql<
          string | null
        >`${feishuInboxEvents.payload} ->> 'correlationId'`,
      })
      .from(replyJobs)
      .innerJoin(
        feishuInboxEvents,
        eq(replyJobs.sourceInboxEventId, feishuInboxEvents.id),
      )
      .where(eq(replyJobs.id, replyJobId))
      .limit(1);

    const job = jobs[0];

    if (!job) {
      return null;
    }

    const turns = await this.db
      .select({
        role: conversationTurns.role,
        content: conversationTurns.content,
      })
      .from(conversationTurns)
      .where(
        and(
          eq(conversationTurns.conversationId, job.conversationId),
          isNull(conversationTurns.deletedAt),
        ),
      )
      .orderBy(asc(conversationTurns.createdAt));

    return {
      replyJobId: job.replyJobId,
      conversationId: job.conversationId,
      replyDedupeKey: job.replyDedupeKey,
      userOpenId: job.userOpenId,
      correlationId: job.correlationId,
      turns,
    };
  }

  async persistAssistantTurn(replyJobId: string, content: string) {
    const jobs = await this.db
      .select({
        conversationId: replyJobs.conversationId,
      })
      .from(replyJobs)
      .where(eq(replyJobs.id, replyJobId))
      .limit(1);

    const job = jobs[0];

    if (!job) {
      throw new Error(`Reply job ${replyJobId} not found.`);
    }

    const existingAssistantTurn = await this.db
      .select({ id: conversationTurns.id })
      .from(conversationTurns)
      .where(
        and(
          eq(conversationTurns.replyJobId, replyJobId),
          eq(conversationTurns.role, "assistant"),
        ),
      )
      .limit(1);

    if (existingAssistantTurn.length > 0) {
      return;
    }

    await this.db.insert(conversationTurns).values({
      conversationId: job.conversationId,
      replyJobId,
      role: "assistant",
      content,
    });
  }

  async enqueueFinalReply(replyJobId: string, text: string) {
    const context = await this.getReplyContext(replyJobId);

    if (!context) {
      throw new Error(`Reply job ${replyJobId} not found.`);
    }

    if (await this.hasTerminalReply(replyJobId, "failure_reply")) {
      return;
    }

    await this.db
      .insert(outboxMessages)
      .values({
        conversationId: context.conversationId,
        replyJobId,
        kind: "final_reply",
        status: "pending",
        idempotencyKey: `final_reply:${context.replyDedupeKey}`,
        recipientOpenId: context.userOpenId,
        messageText: text,
        payload: {
          replyJobId,
          correlationId: context.correlationId,
        },
      })
      .onConflictDoNothing({ target: outboxMessages.idempotencyKey });
  }

  async enqueueFailureReply(replyJobId: string, text: string) {
    const context = await this.getReplyContext(replyJobId);

    if (!context) {
      throw new Error(`Reply job ${replyJobId} not found.`);
    }

    if (await this.hasTerminalReply(replyJobId, "final_reply")) {
      return;
    }

    await this.db
      .insert(outboxMessages)
      .values({
        conversationId: context.conversationId,
        replyJobId,
        kind: "failure_reply",
        status: "pending",
        idempotencyKey: `failure_reply:${context.replyDedupeKey}`,
        recipientOpenId: context.userOpenId,
        messageText: text,
        payload: {
          replyJobId,
          correlationId: context.correlationId,
        },
      })
      .onConflictDoNothing({ target: outboxMessages.idempotencyKey });
  }

  private async hasTerminalReply(
    replyJobId: string,
    oppositeKind: TerminalReplyKind,
  ) {
    const existing = await this.db
      .select({ id: outboxMessages.id })
      .from(outboxMessages)
      .where(
        and(
          eq(outboxMessages.replyJobId, replyJobId),
          eq(outboxMessages.kind, oppositeKind),
        ),
      )
      .limit(1);

    return existing.length > 0;
  }
}

export async function processReplyJob(params: {
  replyJobId: string;
  store: ReplyFlowStore;
  codex: Pick<CodexCliAdapter, "run">;
}) {
  const context = await params.store.getReplyContext(params.replyJobId);

  if (!context) {
    throw new Error(`Reply job ${params.replyJobId} not found.`);
  }

  const prompt = context.turns
    .map((turn) => `${turn.role.toUpperCase()}: ${turn.content}`)
    .join("\n");

  const execution = await params.codex.run({ stdinText: prompt });

  if (execution.status === "succeeded") {
    const replyText = execution.stdout.trim();

    if (!replyText) {
      await params.store.enqueueFailureReply(
        params.replyJobId,
        REPLY_FAILURE_TEXT,
      );
      return { kind: "failed" as const, reason: "empty_output" };
    }

    await params.store.persistAssistantTurn(params.replyJobId, replyText);
    await params.store.enqueueFinalReply(params.replyJobId, replyText);
    return { kind: "succeeded" as const, replyText };
  }

  // 区分超时失败和快速失败
  const isTimeout =
    execution.status === "timed_out" || execution.status === "killed";
  const failureText = isTimeout ? REPLY_TIMEOUT_TEXT : REPLY_FAILURE_TEXT;

  await params.store.enqueueFailureReply(params.replyJobId, failureText);
  return { kind: "failed", reason: execution.status } as const;
}
