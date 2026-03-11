import { and, eq, sql } from "drizzle-orm";

import type { AppDatabase } from "../../db";
import {
  conversationTurns,
  feishuInboxEvents,
  outboxMessages,
  replyJobs,
} from "../../db";
import {
  type FeishuIngressResult,
  type NormalizedFeishuMessageEvent,
  PROCESSING_ACK_TEXT,
} from "./webhook";

export async function ingestInboundFeishuEvent(
  db: AppDatabase,
  event: NormalizedFeishuMessageEvent,
): Promise<Extract<FeishuIngressResult, { kind: "accepted" | "duplicate" }>> {
  return db.transaction(async (tx) => {
    const insertedInboxEvents = await tx
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: event.eventDedupeKey,
        feishuEventId: event.feishuEventId,
        feishuEventType: event.feishuEventType,
        conversationId: event.conversationId,
        senderOpenId: event.senderOpenId,
        messageId: event.messageId,
        eventTimestamp: event.eventTimestamp,
        payload: {
          ...event.payload,
          correlationId: event.correlationId,
        },
      })
      .onConflictDoNothing({ target: feishuInboxEvents.eventDedupeKey })
      .returning({ id: feishuInboxEvents.id });

    const insertedInboxEvent = insertedInboxEvents[0];

    if (!insertedInboxEvent) {
      return { kind: "duplicate" };
    }

    const insertedReplyJobs = await tx
      .insert(replyJobs)
      .values({
        conversationId: event.conversationId,
        sourceInboxEventId: insertedInboxEvent.id,
        dedupeKey: `reply:${event.eventDedupeKey}`,
        status: "queued",
      })
      .returning({ id: replyJobs.id });

    const insertedReplyJob = insertedReplyJobs[0];

    if (!insertedReplyJob) {
      throw new Error("Failed to create reply job for inbound Feishu event.");
    }

    await tx.insert(conversationTurns).values({
      conversationId: event.conversationId,
      replyJobId: insertedReplyJob.id,
      inboxEventId: insertedInboxEvent.id,
      role: "user",
      content: event.messageText,
      sourceMessageId: event.messageId,
    });

    await tx.insert(outboxMessages).values({
      conversationId: event.conversationId,
      replyJobId: insertedReplyJob.id,
      inboxEventId: insertedInboxEvent.id,
      kind: "processing_ack",
      status: "pending",
      idempotencyKey: `processing_ack:${event.eventDedupeKey}`,
      recipientOpenId: event.senderOpenId,
      messageText: PROCESSING_ACK_TEXT,
      payload: {
        eventDedupeKey: event.eventDedupeKey,
        feishuEventId: event.feishuEventId,
        correlationId: event.correlationId,
      },
    });

    return { kind: "accepted" };
  });
}

export async function getIngressCounts(db: AppDatabase) {
  const [inboxCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(feishuInboxEvents);
  const [jobCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(replyJobs);
  const [outboxCount] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(outboxMessages);

  return {
    inbox: inboxCount?.count ?? 0,
    jobs: jobCount?.count ?? 0,
    outbox: outboxCount?.count ?? 0,
  };
}

export async function wasInboxEventPersisted(
  db: AppDatabase,
  eventDedupeKey: string,
) {
  const results = await db
    .select({ id: feishuInboxEvents.id })
    .from(feishuInboxEvents)
    .where(eq(feishuInboxEvents.eventDedupeKey, eventDedupeKey))
    .limit(1);

  return results.length === 1;
}

export async function wasProcessingAckQueued(
  db: AppDatabase,
  eventDedupeKey: string,
) {
  const results = await db
    .select({ id: outboxMessages.id })
    .from(outboxMessages)
    .where(
      and(
        eq(outboxMessages.idempotencyKey, `processing_ack:${eventDedupeKey}`),
        eq(outboxMessages.kind, "processing_ack"),
      ),
    )
    .limit(1);

  return results.length === 1;
}
