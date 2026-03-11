import { describe, expect, it } from "vitest";

import {
  type FactCandidate,
  type MemoryFact,
  type MemoryProfile,
  type MemoryStore,
  type MemorySummary,
  type MemoryTurn,
  formatLocalDate,
  getPreviousLocalDateString,
  runDailySummaryJob,
  runP2FactExtraction,
  runP3ProfileRebuild,
  runRetentionCleanup,
} from "../src/modules/memory";

class InMemoryMemoryStore implements MemoryStore {
  constructor(
    readonly turns: MemoryTurn[] = [],
    readonly summaries: MemorySummary[] = [],
    readonly facts: Array<MemoryFact & { supersededAt?: Date | null }> = [],
    readonly profiles: Array<
      MemoryProfile & { supersededAt?: Date | null }
    > = [],
  ) {}

  async listConversationIdsForSummaryDate(summaryDate: string) {
    const prefix = `${summaryDate}T`;
    return Array.from(
      new Set(
        this.turns
          .filter((turn) => turn.createdAt.toISOString().startsWith(prefix))
          .map((turn) => turn.conversationId),
      ),
    );
  }

  async listTurnsForSummaryDate(conversationId: string, summaryDate: string) {
    const prefix = `${summaryDate}T`;
    return this.turns.filter(
      (turn) =>
        turn.conversationId === conversationId &&
        turn.createdAt.toISOString().startsWith(prefix),
    );
  }

  async upsertDailySummary(input: {
    conversationId: string;
    summaryDate: string;
    summaryText: string;
    sourceTurnIds: string[];
  }) {
    const existing = this.summaries.find(
      (summary) =>
        summary.conversationId === input.conversationId &&
        summary.summaryDate === input.summaryDate,
    );

    if (existing) {
      existing.summaryText = input.summaryText;
      existing.sourceTurnIds = input.sourceTurnIds;
      return existing;
    }

    const summary: MemorySummary = {
      id: `summary-${this.summaries.length + 1}`,
      conversationId: input.conversationId,
      summaryDate: input.summaryDate,
      summaryText: input.summaryText,
      sourceTurnIds: input.sourceTurnIds,
    };
    this.summaries.push(summary);
    return summary;
  }

  async listRecentTurns(conversationId: string, limit: number) {
    return this.turns
      .filter((turn) => turn.conversationId === conversationId)
      .slice(-limit);
  }

  async getCurrentProfile(conversationId: string) {
    return (
      this.profiles.find(
        (profile) =>
          profile.conversationId === conversationId && profile.isCurrent,
      ) ?? null
    );
  }

  async persistExtractedFacts(
    conversationId: string,
    facts: FactCandidate[],
    now: Date,
  ) {
    const persisted: MemoryFact[] = [];

    for (const fact of facts) {
      const existing = this.facts.find(
        (current) =>
          current.conversationId === conversationId &&
          current.factKey === fact.key &&
          !current.supersededAt,
      );

      if (existing && existing.factValue === fact.value) {
        existing.provenanceTurnIds = Array.from(
          new Set([...existing.provenanceTurnIds, ...fact.provenanceTurnIds]),
        );
        persisted.push(existing);
        continue;
      }

      if (existing) {
        existing.supersededAt = now;
      }

      const inserted: MemoryFact & { supersededAt?: Date | null } = {
        id: `fact-${this.facts.length + 1}`,
        conversationId,
        factKey: fact.key,
        factValue: fact.value,
        provenanceTurnIds: fact.provenanceTurnIds,
        confidence: fact.confidence ?? "1.00",
      };
      this.facts.push(inserted);
      persisted.push(inserted);
    }

    return persisted;
  }

  async listRecentDailySummaries(conversationId: string, limit: number) {
    return this.summaries
      .filter((summary) => summary.conversationId === conversationId)
      .slice(-limit);
  }

  async listActiveFacts(conversationId: string) {
    return this.facts.filter(
      (fact) => fact.conversationId === conversationId && !fact.supersededAt,
    );
  }

  async replaceCurrentProfile(input: {
    conversationId: string;
    profileText: string;
    sourceSummaryIds: string[];
    sourceFactIds: string[];
    now: Date;
  }) {
    for (const profile of this.profiles) {
      if (
        profile.conversationId === input.conversationId &&
        profile.isCurrent
      ) {
        profile.isCurrent = false;
        profile.supersededAt = input.now;
      }
    }

    const profile: MemoryProfile & { supersededAt?: Date | null } = {
      id: `profile-${this.profiles.length + 1}`,
      conversationId: input.conversationId,
      version: this.profiles.length + 1,
      profileText: input.profileText,
      sourceSummaryIds: input.sourceSummaryIds,
      sourceFactIds: input.sourceFactIds,
      isCurrent: true,
    };
    this.profiles.push(profile);
    return profile;
  }

  async cleanupExpiredMemory(now: Date) {
    const p0Before = this.turns.length;
    const p1Before = this.summaries.length;
    const p3Before = this.profiles.length;

    this.turns.splice(
      0,
      this.turns.length,
      ...this.turns.filter(
        (turn) =>
          turn.createdAt.getTime() >= now.getTime() - 90 * 24 * 60 * 60 * 1000,
      ),
    );
    this.summaries.splice(
      0,
      this.summaries.length,
      ...this.summaries.filter((summary) => {
        const date = new Date(`${summary.summaryDate}T00:00:00.000Z`);
        return date.getTime() >= now.getTime() - 365 * 24 * 60 * 60 * 1000;
      }),
    );
    this.profiles.splice(
      0,
      this.profiles.length,
      ...this.profiles.filter((profile) => profile.isCurrent),
    );

    return {
      p0Deleted: p0Before - this.turns.length,
      p1Deleted: p1Before - this.summaries.length,
      p3Deleted: p3Before - this.profiles.length,
    };
  }
}

describe("memory pipeline", () => {
  it("generates idempotent daily summaries keyed by conversation and date", async () => {
    const summaryDate = "2026-03-09";
    const store = new InMemoryMemoryStore([
      {
        id: "turn-1",
        conversationId: "chat-1",
        role: "user",
        content: "你好",
        createdAt: new Date(`${summaryDate}T01:00:00.000Z`),
      },
    ]);

    const generateSummary = async () => "daily summary";
    await runDailySummaryJob({ store, summaryDate, generateSummary });
    await runDailySummaryJob({ store, summaryDate, generateSummary });

    expect(store.summaries).toHaveLength(1);
    expect(store.summaries[0].summaryText).toBe("daily summary");
  });

  it("supersedes changed facts while preserving provenance on unchanged facts", async () => {
    const store = new InMemoryMemoryStore(
      [
        {
          id: "turn-1",
          conversationId: "chat-1",
          role: "user",
          content: "我喜欢咖啡",
          createdAt: new Date("2026-03-10T00:00:00.000Z"),
        },
      ],
      [],
      [
        {
          id: "fact-1",
          conversationId: "chat-1",
          factKey: "drink",
          factValue: "coffee",
          provenanceTurnIds: ["turn-old"],
          confidence: "1.00",
        },
      ],
    );

    await runP2FactExtraction({
      store,
      conversationId: "chat-1",
      now: new Date("2026-03-10T01:00:00.000Z"),
      extractFacts: async () => [
        {
          key: "drink",
          value: "tea",
          provenanceTurnIds: ["turn-1"],
        },
      ],
    });

    expect(store.facts.filter((fact) => !fact.supersededAt)).toHaveLength(1);
    expect(store.facts.filter((fact) => !fact.supersededAt)[0].factValue).toBe(
      "tea",
    );
    expect(store.facts.filter((fact) => fact.supersededAt)).toHaveLength(1);
  });

  it("rebuilds the current profile using active facts and recent summaries only", async () => {
    const store = new InMemoryMemoryStore(
      [],
      [
        {
          id: "summary-1",
          conversationId: "chat-1",
          summaryDate: "2026-03-09",
          summaryText: "summary 1",
          sourceTurnIds: ["turn-1"],
        },
      ],
      [
        {
          id: "fact-1",
          conversationId: "chat-1",
          factKey: "drink",
          factValue: "tea",
          provenanceTurnIds: ["turn-1"],
          confidence: "1.00",
        },
      ],
      [
        {
          id: "profile-1",
          conversationId: "chat-1",
          version: 1,
          profileText: "old profile",
          sourceSummaryIds: ["old-summary"],
          sourceFactIds: ["old-fact"],
          isCurrent: true,
        },
      ],
    );

    const profile = await runP3ProfileRebuild({
      store,
      conversationId: "chat-1",
      now: new Date("2026-03-10T02:00:00.000Z"),
      buildProfile: async ({ summaries, facts }) =>
        `${summaries.map((summary) => summary.summaryText).join("|")}::${facts
          .map((fact) => fact.factValue)
          .join("|")}`,
    });

    expect(profile.profileText).toBe("summary 1::tea");
    expect(profile.isCurrent).toBe(true);
    expect(
      store.profiles.filter((currentProfile) => currentProfile.isCurrent),
    ).toHaveLength(1);
  });

  it("cleans up expired P0/P1/P3 records without touching active current profile", async () => {
    const now = new Date("2026-03-10T00:00:00.000Z");
    const store = new InMemoryMemoryStore(
      [
        {
          id: "turn-old",
          conversationId: "chat-1",
          role: "user",
          content: "old turn",
          createdAt: new Date("2025-11-01T00:00:00.000Z"),
        },
        {
          id: "turn-new",
          conversationId: "chat-1",
          role: "assistant",
          content: "new turn",
          createdAt: now,
        },
      ],
      [
        {
          id: "summary-old",
          conversationId: "chat-1",
          summaryDate: "2024-03-01",
          summaryText: "old summary",
          sourceTurnIds: ["turn-old"],
        },
        {
          id: "summary-new",
          conversationId: "chat-1",
          summaryDate: formatLocalDate(now),
          summaryText: "new summary",
          sourceTurnIds: ["turn-new"],
        },
      ],
      [],
      [
        {
          id: "profile-old",
          conversationId: "chat-1",
          version: 1,
          profileText: "old",
          sourceSummaryIds: [],
          sourceFactIds: [],
          isCurrent: false,
        },
        {
          id: "profile-new",
          conversationId: "chat-1",
          version: 2,
          profileText: "current",
          sourceSummaryIds: [],
          sourceFactIds: [],
          isCurrent: true,
        },
      ],
    );

    const result = await runRetentionCleanup({ store, now });

    expect(result).toEqual({ p0Deleted: 1, p1Deleted: 1, p3Deleted: 1 });
    expect(store.turns).toHaveLength(1);
    expect(store.summaries).toHaveLength(1);
    expect(store.profiles.filter((profile) => profile.isCurrent)).toHaveLength(
      1,
    );
  });

  it("computes the previous local date string for daily summaries", () => {
    expect(
      getPreviousLocalDateString(new Date("2026-03-10T09:00:00.000Z")),
    ).toBe("2026-03-09");
  });
});
