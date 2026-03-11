import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import { auditEvents, outboxMessages } from "../../../src/db";
import {
  DrizzleOutboxStore,
  DrizzleWorkerJobStore,
  WorkerCoordinator,
  sendOutboxMessage,
} from "../../../src/modules/jobs";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("outbox sender integration", () => {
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

  it("marks pending outbox rows sent and records audit entries via worker coordination", async () => {
    const [message] = await db
      .insert(outboxMessages)
      .values({
        conversationId: "chat-1",
        kind: "final_reply",
        status: "pending",
        idempotencyKey: "outbox-send-1",
        recipientOpenId: "ou_123",
        messageText: "hello",
      })
      .returning({ id: outboxMessages.id });

    const coordinator = new WorkerCoordinator({
      store: new DrizzleWorkerJobStore(db),
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 50,
      processors: {
        reply: async () => {},
        outbox: async (job) =>
          sendOutboxMessage({
            store: new DrizzleOutboxStore(db),
            client: {
              sendPrivateTextMessage: async () => ({ message_id: "om_sent_1" }),
            },
            messageId: job.id,
          }),
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await coordinator.stop();

    const [stored] = await db
      .select({
        status: outboxMessages.status,
        attemptCount: outboxMessages.attemptCount,
      })
      .from(outboxMessages)
      .where(eq(outboxMessages.id, message.id))
      .limit(1);
    const audits = await db
      .select({ eventName: auditEvents.eventName })
      .from(auditEvents)
      .where(eq(auditEvents.outboxMessageId, message.id));

    expect(stored).toEqual({ status: "sent", attemptCount: 1 });
    expect(audits).toEqual([{ eventName: "outbox_sent" }]);
  });

  it("recovers stale leased outbox rows and processes them after restart", async () => {
    const past = new Date("2026-03-10T00:00:00.000Z");
    const now = new Date("2026-03-10T00:10:00.000Z");
    const [message] = await db
      .insert(outboxMessages)
      .values({
        conversationId: "chat-1",
        kind: "final_reply",
        status: "leased",
        idempotencyKey: "outbox-stale-1",
        recipientOpenId: "ou_123",
        messageText: "hello",
        lockedBy: "dead-worker",
        lockedAt: past,
        leaseExpiresAt: new Date(past.getTime() + 1000),
      })
      .returning({ id: outboxMessages.id });

    const coordinator = new WorkerCoordinator({
      store: new DrizzleWorkerJobStore(db),
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 10,
      now: () => now,
      processors: {
        reply: async () => {},
        outbox: async (job) =>
          sendOutboxMessage({
            store: new DrizzleOutboxStore(db),
            client: {
              sendPrivateTextMessage: async () => ({ message_id: "om_sent_2" }),
            },
            messageId: job.id,
          }),
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await coordinator.stop();

    const [stored] = await db
      .select({ status: outboxMessages.status })
      .from(outboxMessages)
      .where(eq(outboxMessages.id, message.id))
      .limit(1);

    expect(stored).toEqual({ status: "sent" });
  });
});
