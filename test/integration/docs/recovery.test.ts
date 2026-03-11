import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import {
  docsPublications,
  docsPublishJobs,
  memoryP1DailySummaries,
} from "../../../src/db";
import {
  DrizzleDocsPublishStore,
  publishDocsSummaryJob,
} from "../../../src/modules/docs";
import {
  DrizzleWorkerJobStore,
  WorkerCoordinator,
} from "../../../src/modules/jobs";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("docs publish recovery integration", () => {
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

  it("recovers stale leased docs jobs and publishes them once", async () => {
    const [summary] = await db
      .insert(memoryP1DailySummaries)
      .values({
        id: "summary-recovery",
        conversationId: "chat-1",
        summaryDate: "2026-03-09",
        summaryText: "line 1",
        sourceTurnIds: [],
      })
      .returning({ id: memoryP1DailySummaries.id });

    const [job] = await db
      .insert(docsPublishJobs)
      .values({
        conversationId: "chat-1",
        summaryId: summary.id,
        targetSummaryDate: "2026-03-09",
        status: "leased",
        lockedBy: "dead-worker",
        lockedAt: new Date("2026-03-10T00:00:00.000Z"),
        leaseExpiresAt: new Date("2026-03-10T00:00:01.000Z"),
      })
      .returning({ id: docsPublishJobs.id });

    const coordinator = new WorkerCoordinator({
      store: new DrizzleWorkerJobStore(db),
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 10,
      now: () => new Date("2026-03-10T00:10:00.000Z"),
      processors: {
        reply: async () => {},
        outbox: async () => {},
        docsPublish: async (claimedJob) =>
          publishDocsSummaryJob({
            jobId: claimedJob.id,
            store: new DrizzleDocsPublishStore(db),
            transport: {
              createDocument: async () => ({
                documentId: "doc-1",
                nodeToken: "node-1",
              }),
              updateDocument: async () => {},
            },
            parentNodeToken: "parent-node",
          }),
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await coordinator.stop();

    const [storedJob] = await db
      .select({ status: docsPublishJobs.status })
      .from(docsPublishJobs)
      .where(eq(docsPublishJobs.id, job.id))
      .limit(1);
    const publications = await db
      .select({ id: docsPublications.id })
      .from(docsPublications)
      .where(eq(docsPublications.summaryId, summary.id));

    expect(storedJob).toEqual({ status: "succeeded" });
    expect(publications).toHaveLength(1);
  });
});
