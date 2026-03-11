import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import {
  docsPublications,
  docsPublishJobs,
  memoryP1DailySummaries,
  outboxMessages,
} from "../../../src/db";
import {
  DocsPublishError,
  DrizzleDocsPublishStore,
  publishDocsSummaryJob,
} from "../../../src/modules/docs";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("docs publish integration", () => {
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

  async function seedSummary(summaryId = "summary-1") {
    const [summary] = await db
      .insert(memoryP1DailySummaries)
      .values({
        id: summaryId,
        conversationId: "chat-1",
        summaryDate: "2026-03-09",
        summaryText: "line 1\nline 2",
        sourceTurnIds: [],
      })
      .returning({ id: memoryP1DailySummaries.id });

    return summary.id;
  }

  it("creates a docs publication row for first-time publish", async () => {
    const summaryId = await seedSummary("summary-success");
    const store = new DrizzleDocsPublishStore(db);
    const jobId = await store.enqueueSummaryPublication(summaryId);

    const result = await publishDocsSummaryJob({
      jobId,
      store,
      transport: {
        createDocument: async () => ({
          documentId: "doc-1",
          nodeToken: "node-1",
        }),
        updateDocument: async () => {},
      },
      parentNodeToken: "parent-node",
    });

    const publications = await db
      .select({ documentId: docsPublications.externalDocumentId })
      .from(docsPublications)
      .where(eq(docsPublications.summaryId, summaryId));

    expect(result).toEqual({
      kind: "created",
      publication: { documentId: "doc-1", nodeToken: "node-1" },
    });
    expect(publications).toEqual([{ documentId: "doc-1" }]);
  });

  it("returns retry scheduling without directly mutating durable docs job state", async () => {
    const summaryId = await seedSummary("summary-failure");
    const store = new DrizzleDocsPublishStore(db);
    const jobId = await store.enqueueSummaryPublication(summaryId);

    await db.insert(outboxMessages).values({
      conversationId: "chat-1",
      kind: "final_reply",
      status: "sent",
      idempotencyKey: "final_reply:chat-1:1",
      recipientOpenId: "ou_123",
      messageText: "already sent",
    });

    const result = await publishDocsSummaryJob({
      jobId,
      store,
      transport: {
        createDocument: async () => {
          throw new DocsPublishError("rate limited", true);
        },
        updateDocument: async () => {},
      },
      parentNodeToken: "parent-node",
      now: () => new Date("2026-03-10T00:00:00.000Z"),
    });

    const [job] = await db
      .select({
        status: docsPublishJobs.status,
        lastError: docsPublishJobs.lastError,
      })
      .from(docsPublishJobs)
      .where(eq(docsPublishJobs.id, jobId))
      .limit(1);
    const [finalReply] = await db
      .select({ status: outboxMessages.status })
      .from(outboxMessages)
      .where(eq(outboxMessages.idempotencyKey, "final_reply:chat-1:1"))
      .limit(1);

    expect(result.kind).toBe("retry_scheduled");
    expect(job).toEqual({ status: "queued", lastError: null });
    expect(finalReply).toEqual({ status: "sent" });
  });
});
