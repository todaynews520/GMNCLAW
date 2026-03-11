import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  type AppDatabase,
  feishuInboxEvents,
  outboxMessages,
  replyJobs,
} from "../../src/db";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "./helpers/database";

type IntegrationContext = {
  db: AppDatabase;
  pool: Awaited<ReturnType<typeof createIntegrationDatabase>>["pool"];
};

async function persistInboundEvent(
  db: AppDatabase,
  dedupeKey: string,
  conversationId: string,
) {
  const insertedEvents = await db
    .insert(feishuInboxEvents)
    .values({
      eventDedupeKey: dedupeKey,
      feishuEventId: `evt-${dedupeKey}`,
      feishuEventType: "im.message.receive_v1",
      conversationId,
      senderOpenId: "ou_test_sender",
      messageId: `om_${dedupeKey}`,
      eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
      payload: {
        dedupeKey,
      },
    })
    .onConflictDoNothing({ target: feishuInboxEvents.eventDedupeKey })
    .returning({ id: feishuInboxEvents.id });

  if (insertedEvents.length === 0) {
    return false;
  }

  await db.insert(replyJobs).values({
    conversationId,
    sourceInboxEventId: insertedEvents[0].id,
    dedupeKey: `reply:${dedupeKey}`,
    status: "queued",
  });

  return true;
}

async function insertFinalReply(
  db: AppDatabase,
  idempotencyKey: string,
  conversationId: string,
) {
  const insertedMessages = await db
    .insert(outboxMessages)
    .values({
      conversationId,
      kind: "final_reply",
      status: "pending",
      idempotencyKey,
      recipientOpenId: "ou_test_sender",
      messageText: "final answer",
      payload: {
        idempotencyKey,
      },
    })
    .onConflictDoNothing({ target: outboxMessages.idempotencyKey })
    .returning({ id: outboxMessages.id });

  return insertedMessages.length === 1;
}

describe("schema semantics", () => {
  const context = {} as IntegrationContext;

  beforeAll(async () => {
    const database = await createIntegrationDatabase();
    context.db = database.db;
    context.pool = database.pool;
  });

  afterAll(async () => {
    await context.pool?.end();
  });

  beforeEach(async () => {
    await resetIntegrationDatabase(context.pool);
  });

  it("suppresses duplicate inbound events so only one reply job is created", async () => {
    const firstInsert = await persistInboundEvent(
      context.db,
      "inbox-dedupe-key",
      "chat-1",
    );
    const secondInsert = await persistInboundEvent(
      context.db,
      "inbox-dedupe-key",
      "chat-1",
    );

    const [inboxCounts] = await context.db
      .select({ value: sql<number>`count(*)::int` })
      .from(feishuInboxEvents);
    const [jobCounts] = await context.db
      .select({ value: sql<number>`count(*)::int` })
      .from(replyJobs);

    expect(firstInsert).toBe(true);
    expect(secondInsert).toBe(false);
    expect(inboxCounts.value).toBe(1);
    expect(jobCounts.value).toBe(1);
  });

  it("suppresses duplicate final replies by idempotency key", async () => {
    const firstInsert = await insertFinalReply(
      context.db,
      "final-reply:chat-1:turn-1",
      "chat-1",
    );
    const secondInsert = await insertFinalReply(
      context.db,
      "final-reply:chat-1:turn-1",
      "chat-1",
    );

    const [outboxCounts] = await context.db
      .select({ value: sql<number>`count(*)::int` })
      .from(outboxMessages);

    expect(firstInsert).toBe(true);
    expect(secondInsert).toBe(false);
    expect(outboxCounts.value).toBe(1);
  });

  it("rejects multiple active reply jobs for the same conversation", async () => {
    const [firstEvent] = await context.db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "active-1",
        feishuEventId: "evt-active-1",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-active",
        senderOpenId: "ou_test_sender",
        messageId: "om_active_1",
        eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });
    const [secondEvent] = await context.db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "active-2",
        feishuEventId: "evt-active-2",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-active",
        senderOpenId: "ou_test_sender",
        messageId: "om_active_2",
        eventTimestamp: new Date("2026-03-10T00:01:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });

    await context.db.insert(replyJobs).values({
      conversationId: "chat-active",
      sourceInboxEventId: firstEvent.id,
      dedupeKey: "active-job-1",
      status: "running",
    });

    await expect(
      context.db.insert(replyJobs).values({
        conversationId: "chat-active",
        sourceInboxEventId: secondEvent.id,
        dedupeKey: "active-job-2",
        status: "leased",
      }),
    ).rejects.toThrow();
  });
});
