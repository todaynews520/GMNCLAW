import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import { feishuInboxEvents, outboxMessages, replyJobs } from "../../../src/db";
import {
  DrizzleWorkerJobStore,
  WorkerCoordinator,
} from "../../../src/modules/jobs";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("worker orchestration integration", () => {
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

  it("serializes work per conversation while allowing parallel work across conversations", async () => {
    const [eventA1] = await db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "worker-a1",
        feishuEventId: "evt-worker-a1",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-a",
        senderOpenId: "ou_a",
        messageId: "om_a1",
        eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });
    const [eventA2] = await db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "worker-a2",
        feishuEventId: "evt-worker-a2",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-a",
        senderOpenId: "ou_a",
        messageId: "om_a2",
        eventTimestamp: new Date("2026-03-10T00:01:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });
    const [eventB1] = await db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "worker-b1",
        feishuEventId: "evt-worker-b1",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-b",
        senderOpenId: "ou_b",
        messageId: "om_b1",
        eventTimestamp: new Date("2026-03-10T00:02:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });

    await db.insert(replyJobs).values([
      {
        conversationId: "chat-a",
        sourceInboxEventId: eventA1.id,
        dedupeKey: "reply:worker-a1",
        status: "queued",
      },
      {
        conversationId: "chat-a",
        sourceInboxEventId: eventA2.id,
        dedupeKey: "reply:worker-a2",
        status: "queued",
      },
      {
        conversationId: "chat-b",
        sourceInboxEventId: eventB1.id,
        dedupeKey: "reply:worker-b1",
        status: "queued",
      },
    ]);

    const startsByConversation = new Map<string, number[]>();
    const coordinator = new WorkerCoordinator({
      store: new DrizzleWorkerJobStore(db),
      workerCount: 4,
      pollIntervalMs: 10,
      recoverIntervalMs: 50,
      processors: {
        reply: async (job) => {
          const starts = startsByConversation.get(job.conversationId) ?? [];
          starts.push(Date.now());
          startsByConversation.set(job.conversationId, starts);
          await new Promise((resolve) => setTimeout(resolve, 75));
        },
        outbox: async () => {},
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await coordinator.stop();

    expect(
      (startsByConversation.get("chat-a")?.length ?? 0) +
        (startsByConversation.get("chat-b")?.length ?? 0),
    ).toBe(3);
    expect(
      (startsByConversation.get("chat-a")?.[1] ?? Number.POSITIVE_INFINITY) -
        (startsByConversation.get("chat-a")?.[0] ?? 0),
    ).toBeGreaterThanOrEqual(50);
  });

  it("recovers stale leased jobs and completes them once", async () => {
    const [event] = await db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "worker-stale",
        feishuEventId: "evt-worker-stale",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-stale",
        senderOpenId: "ou_stale",
        messageId: "om_stale",
        eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });

    await db.insert(replyJobs).values({
      conversationId: "chat-stale",
      sourceInboxEventId: event.id,
      dedupeKey: "reply:worker-stale",
      status: "leased",
      lockedBy: "dead-worker",
      lockedAt: new Date("2026-03-10T00:00:00.000Z"),
      leaseExpiresAt: new Date("2026-03-10T00:00:01.000Z"),
    });

    let processed = 0;
    const coordinator = new WorkerCoordinator({
      store: new DrizzleWorkerJobStore(db),
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 10,
      now: () => new Date("2026-03-10T00:10:00.000Z"),
      processors: {
        reply: async () => {
          processed += 1;
        },
        outbox: async () => {},
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await coordinator.stop();

    expect(processed).toBe(1);
  });

  it("does not claim reply work until processing_ack has been sent", async () => {
    const [event] = await db
      .insert(feishuInboxEvents)
      .values({
        eventDedupeKey: "worker-ack-gate",
        feishuEventId: "evt-worker-ack-gate",
        feishuEventType: "im.message.receive_v1",
        conversationId: "chat-ack",
        senderOpenId: "ou_ack",
        messageId: "om_ack",
        eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
        payload: {},
      })
      .returning({ id: feishuInboxEvents.id });
    const [job] = await db
      .insert(replyJobs)
      .values({
        conversationId: "chat-ack",
        sourceInboxEventId: event.id,
        dedupeKey: "reply:worker-ack-gate",
        status: "queued",
      })
      .returning({ id: replyJobs.id });

    await db.insert(outboxMessages).values({
      conversationId: "chat-ack",
      replyJobId: job.id,
      inboxEventId: event.id,
      kind: "processing_ack",
      status: "pending",
      idempotencyKey: "processing_ack:worker-ack-gate",
      recipientOpenId: "ou_ack",
      messageText: "处理中",
    });

    const store = new DrizzleWorkerJobStore(db);
    const pendingClaim = await store.claimNextReplyJob(
      "worker-1",
      new Date("2026-03-10T00:05:00.000Z"),
      300_000,
      250,
    );

    expect(pendingClaim).toBeNull();

    await db
      .update(outboxMessages)
      .set({ status: "sent", sentAt: new Date("2026-03-10T00:06:00.000Z") })
      .where(
        eq(outboxMessages.idempotencyKey, "processing_ack:worker-ack-gate"),
      );

    const sentClaim = await store.claimNextReplyJob(
      "worker-1",
      new Date("2026-03-10T00:06:30.000Z"),
      300_000,
      250,
    );

    expect(sentClaim?.id).toBe(job.id);
  });
});
