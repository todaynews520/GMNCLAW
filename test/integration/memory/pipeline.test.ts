import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import {
  conversationTurns,
  memoryP1DailySummaries,
  memoryP2Facts,
  memoryP3Profiles,
} from "../../../src/db";
import {
  DrizzleMemoryStore,
  runDailySummaryJob,
  runP2FactExtraction,
  runP3ProfileRebuild,
  runRetentionCleanup,
} from "../../../src/modules/memory";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("memory pipeline integration", () => {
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

  it("generates P1, P2, and P3 records from existing turns", async () => {
    const store = new DrizzleMemoryStore(db);

    await db.insert(conversationTurns).values([
      {
        conversationId: "chat-1",
        role: "user",
        content: "我喜欢喝茶",
        createdAt: new Date("2026-03-09T08:00:00.000Z"),
      },
      {
        conversationId: "chat-1",
        role: "assistant",
        content: "好的，我记住了。",
        createdAt: new Date("2026-03-09T08:01:00.000Z"),
      },
    ]);

    await runDailySummaryJob({
      store,
      summaryDate: "2026-03-09",
      generateSummary: async ({ turns }) =>
        turns.map((turn) => turn.content).join(" / "),
    });

    await runP2FactExtraction({
      store,
      conversationId: "chat-1",
      now: new Date("2026-03-10T00:00:00.000Z"),
      extractFacts: async () => [
        {
          key: "drink_preference",
          value: "tea",
          provenanceTurnIds: [],
        },
      ],
    });

    await runP3ProfileRebuild({
      store,
      conversationId: "chat-1",
      now: new Date("2026-03-10T02:00:00.000Z"),
      buildProfile: async ({ summaries, facts }) =>
        `${summaries.map((summary) => summary.summaryText).join("|")}::${facts
          .map((fact) => `${fact.factKey}=${fact.factValue}`)
          .join("|")}`,
    });

    const summaries = await db
      .select({ id: memoryP1DailySummaries.id })
      .from(memoryP1DailySummaries)
      .where(eq(memoryP1DailySummaries.conversationId, "chat-1"));
    const facts = await db
      .select({ id: memoryP2Facts.id })
      .from(memoryP2Facts)
      .where(eq(memoryP2Facts.conversationId, "chat-1"));
    const profiles = await db
      .select({
        id: memoryP3Profiles.id,
        isCurrent: memoryP3Profiles.isCurrent,
      })
      .from(memoryP3Profiles)
      .where(eq(memoryP3Profiles.conversationId, "chat-1"));

    expect(summaries).toHaveLength(1);
    expect(facts).toHaveLength(1);
    expect(profiles).toEqual([{ id: profiles[0]?.id, isCurrent: true }]);
  });

  it("cleans expired P0/P1/P3 records while preserving current profile", async () => {
    const store = new DrizzleMemoryStore(db);

    await db.insert(conversationTurns).values({
      conversationId: "chat-1",
      role: "user",
      content: "old turn",
      createdAt: new Date("2025-01-01T00:00:00.000Z"),
      retentionExpiresAt: new Date("2025-04-01T00:00:00.000Z"),
    });
    await db.insert(memoryP1DailySummaries).values({
      conversationId: "chat-1",
      summaryDate: "2025-01-01",
      summaryText: "old summary",
      sourceTurnIds: [],
      retentionExpiresAt: new Date("2025-04-01T00:00:00.000Z"),
    });
    await db.insert(memoryP3Profiles).values([
      {
        conversationId: "chat-1",
        version: 1,
        profileText: "old profile",
        sourceSummaryIds: [],
        sourceFactIds: [],
        isCurrent: false,
        retentionExpiresAt: new Date("2025-04-01T00:00:00.000Z"),
      },
      {
        conversationId: "chat-1",
        version: 2,
        profileText: "current profile",
        sourceSummaryIds: [],
        sourceFactIds: [],
        isCurrent: true,
      },
    ]);

    const result = await runRetentionCleanup({
      store,
      now: new Date("2026-03-10T00:00:00.000Z"),
    });

    const remainingProfiles = await db
      .select({ isCurrent: memoryP3Profiles.isCurrent })
      .from(memoryP3Profiles)
      .where(eq(memoryP3Profiles.conversationId, "chat-1"));

    expect(result).toEqual({ p0Deleted: 1, p1Deleted: 1, p3Deleted: 1 });
    expect(remainingProfiles).toEqual([{ isCurrent: true }]);
  });
});
