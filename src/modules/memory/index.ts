import { and, asc, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";

import type { AppDatabase } from "../../db";
import {
  conversationTurns,
  memoryP1DailySummaries,
  memoryP2Facts,
  memoryP3Profiles,
} from "../../db";

const P2_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const P3_HISTORY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export type MemoryTurn = {
  id: string;
  conversationId: string;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: Date;
};

export type MemorySummary = {
  id: string;
  conversationId: string;
  summaryDate: string;
  summaryText: string;
  sourceTurnIds: string[];
};

export type MemoryFact = {
  id: string;
  conversationId: string;
  factKey: string;
  factValue: string;
  provenanceTurnIds: string[];
  confidence: string;
};

export type MemoryProfile = {
  id: string;
  conversationId: string;
  version: number;
  profileText: string;
  sourceSummaryIds: string[];
  sourceFactIds: string[];
  isCurrent: boolean;
};

export type FactCandidate = {
  key: string;
  value: string;
  provenanceTurnIds: string[];
  confidence?: string;
};

export type RetentionCleanupResult = {
  p0Deleted: number;
  p1Deleted: number;
  p3Deleted: number;
};

export type MemoryStore = {
  listConversationIdsForSummaryDate(summaryDate: string): Promise<string[]>;
  listTurnsForSummaryDate(
    conversationId: string,
    summaryDate: string,
  ): Promise<MemoryTurn[]>;
  upsertDailySummary(input: {
    conversationId: string;
    summaryDate: string;
    summaryText: string;
    sourceTurnIds: string[];
    generatedByReplyJobId?: string;
  }): Promise<MemorySummary>;
  listRecentTurns(conversationId: string, limit: number): Promise<MemoryTurn[]>;
  getCurrentProfile(conversationId: string): Promise<MemoryProfile | null>;
  persistExtractedFacts(
    conversationId: string,
    facts: FactCandidate[],
    now: Date,
  ): Promise<MemoryFact[]>;
  listRecentDailySummaries(
    conversationId: string,
    limit: number,
  ): Promise<MemorySummary[]>;
  listActiveFacts(conversationId: string): Promise<MemoryFact[]>;
  replaceCurrentProfile(input: {
    conversationId: string;
    profileText: string;
    sourceSummaryIds: string[];
    sourceFactIds: string[];
    now: Date;
  }): Promise<MemoryProfile>;
  cleanupExpiredMemory(now: Date): Promise<RetentionCleanupResult>;
};

export type DailySummaryGenerator = (input: {
  conversationId: string;
  summaryDate: string;
  turns: MemoryTurn[];
}) => Promise<string>;

export type FactExtractor = (input: {
  conversationId: string;
  turns: MemoryTurn[];
  currentProfile: string | null;
}) => Promise<FactCandidate[]>;

export type ProfileBuilder = (input: {
  conversationId: string;
  summaries: MemorySummary[];
  facts: MemoryFact[];
}) => Promise<string>;

export function getPreviousLocalDateString(now: Date) {
  const previous = new Date(now);
  previous.setDate(previous.getDate() - 1);
  return formatLocalDate(previous);
}

export function formatLocalDate(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function getDayRange(summaryDate: string) {
  const start = new Date(`${summaryDate}T00:00:00.000`);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

export async function runDailySummaryJob(params: {
  store: MemoryStore;
  summaryDate: string;
  generateSummary: DailySummaryGenerator;
  generatedByReplyJobId?: string;
  onSummaryCreated?: (summary: MemorySummary) => Promise<void>;
}) {
  const conversationIds = await params.store.listConversationIdsForSummaryDate(
    params.summaryDate,
  );
  const summaries: MemorySummary[] = [];

  for (const conversationId of conversationIds) {
    const turns = await params.store.listTurnsForSummaryDate(
      conversationId,
      params.summaryDate,
    );

    if (turns.length === 0) {
      continue;
    }

    const summaryText = await params.generateSummary({
      conversationId,
      summaryDate: params.summaryDate,
      turns,
    });

    const summary = await params.store.upsertDailySummary({
      conversationId,
      summaryDate: params.summaryDate,
      summaryText,
      sourceTurnIds: turns.map((turn) => turn.id),
      generatedByReplyJobId: params.generatedByReplyJobId,
    });

    await params.onSummaryCreated?.(summary);

    summaries.push(summary);
  }

  return summaries;
}

export async function runP2FactExtraction(params: {
  store: MemoryStore;
  conversationId: string;
  now: Date;
  extractFacts: FactExtractor;
}) {
  const turns = await params.store.listRecentTurns(params.conversationId, 20);
  const currentProfile = await params.store.getCurrentProfile(
    params.conversationId,
  );
  const facts = await params.extractFacts({
    conversationId: params.conversationId,
    turns,
    currentProfile: currentProfile?.profileText ?? null,
  });

  return params.store.persistExtractedFacts(
    params.conversationId,
    facts,
    params.now,
  );
}

export async function runP3ProfileRebuild(params: {
  store: MemoryStore;
  conversationId: string;
  now: Date;
  buildProfile: ProfileBuilder;
}) {
  const summaries = await params.store.listRecentDailySummaries(
    params.conversationId,
    7,
  );
  const facts = await params.store.listActiveFacts(params.conversationId);
  const profileText = await params.buildProfile({
    conversationId: params.conversationId,
    summaries,
    facts,
  });

  return params.store.replaceCurrentProfile({
    conversationId: params.conversationId,
    profileText,
    sourceSummaryIds: summaries.map((summary) => summary.id),
    sourceFactIds: facts.map((fact) => fact.id),
    now: params.now,
  });
}

export async function runRetentionCleanup(params: {
  store: MemoryStore;
  now: Date;
}) {
  return params.store.cleanupExpiredMemory(params.now);
}

export class DrizzleMemoryStore implements MemoryStore {
  constructor(private readonly db: AppDatabase) {}

  async listConversationIdsForSummaryDate(summaryDate: string) {
    const { start, end } = getDayRange(summaryDate);
    const rows = await this.db
      .select({ conversationId: conversationTurns.conversationId })
      .from(conversationTurns)
      .where(
        and(
          gte(conversationTurns.createdAt, start),
          lt(conversationTurns.createdAt, end),
          isNull(conversationTurns.deletedAt),
        ),
      )
      .groupBy(conversationTurns.conversationId);

    return rows.map((row) => row.conversationId);
  }

  async listTurnsForSummaryDate(conversationId: string, summaryDate: string) {
    const { start, end } = getDayRange(summaryDate);
    return this.db
      .select({
        id: conversationTurns.id,
        conversationId: conversationTurns.conversationId,
        role: conversationTurns.role,
        content: conversationTurns.content,
        createdAt: conversationTurns.createdAt,
      })
      .from(conversationTurns)
      .where(
        and(
          eq(conversationTurns.conversationId, conversationId),
          gte(conversationTurns.createdAt, start),
          lt(conversationTurns.createdAt, end),
          isNull(conversationTurns.deletedAt),
        ),
      )
      .orderBy(asc(conversationTurns.createdAt));
  }

  async upsertDailySummary(input: {
    conversationId: string;
    summaryDate: string;
    summaryText: string;
    sourceTurnIds: string[];
    generatedByReplyJobId?: string;
  }) {
    const [summary] = await this.db
      .insert(memoryP1DailySummaries)
      .values({
        conversationId: input.conversationId,
        summaryDate: input.summaryDate,
        summaryText: input.summaryText,
        sourceTurnIds: input.sourceTurnIds,
        generatedByReplyJobId: input.generatedByReplyJobId,
      })
      .onConflictDoUpdate({
        target: [
          memoryP1DailySummaries.conversationId,
          memoryP1DailySummaries.summaryDate,
        ],
        set: {
          summaryText: input.summaryText,
          sourceTurnIds: input.sourceTurnIds,
          generatedByReplyJobId: input.generatedByReplyJobId,
          updatedAt: new Date(),
        },
      })
      .returning({
        id: memoryP1DailySummaries.id,
        conversationId: memoryP1DailySummaries.conversationId,
        summaryDate: memoryP1DailySummaries.summaryDate,
        summaryText: memoryP1DailySummaries.summaryText,
        sourceTurnIds: memoryP1DailySummaries.sourceTurnIds,
      });

    return summary;
  }

  async listRecentTurns(conversationId: string, limit: number) {
    const rows = await this.db
      .select({
        id: conversationTurns.id,
        conversationId: conversationTurns.conversationId,
        role: conversationTurns.role,
        content: conversationTurns.content,
        createdAt: conversationTurns.createdAt,
      })
      .from(conversationTurns)
      .where(
        and(
          eq(conversationTurns.conversationId, conversationId),
          isNull(conversationTurns.deletedAt),
        ),
      )
      .orderBy(desc(conversationTurns.createdAt))
      .limit(limit);

    return rows.reverse();
  }

  async getCurrentProfile(conversationId: string) {
    const rows = await this.db
      .select({
        id: memoryP3Profiles.id,
        conversationId: memoryP3Profiles.conversationId,
        version: memoryP3Profiles.version,
        profileText: memoryP3Profiles.profileText,
        sourceSummaryIds: memoryP3Profiles.sourceSummaryIds,
        sourceFactIds: memoryP3Profiles.sourceFactIds,
        isCurrent: memoryP3Profiles.isCurrent,
      })
      .from(memoryP3Profiles)
      .where(
        and(
          eq(memoryP3Profiles.conversationId, conversationId),
          eq(memoryP3Profiles.isCurrent, true),
        ),
      )
      .limit(1);

    return rows[0] ?? null;
  }

  async persistExtractedFacts(
    conversationId: string,
    facts: FactCandidate[],
    now: Date,
  ) {
    // Validate that all facts have provenance
    for (const fact of facts) {
      if (!fact.provenanceTurnIds || fact.provenanceTurnIds.length === 0) {
        throw new Error(
          `Fact "${fact.key}" cannot be persisted without provenance turn IDs`,
        );
      }
    }

    return this.db.transaction(async (tx) => {
      const activeFacts = await tx
        .select({
          id: memoryP2Facts.id,
          conversationId: memoryP2Facts.conversationId,
          factKey: memoryP2Facts.factKey,
          factValue: memoryP2Facts.factValue,
          provenanceTurnIds: memoryP2Facts.provenanceTurnIds,
          confidence: memoryP2Facts.confidence,
        })
        .from(memoryP2Facts)
        .where(
          and(
            eq(memoryP2Facts.conversationId, conversationId),
            eq(memoryP2Facts.status, "active"),
            isNull(memoryP2Facts.supersededAt),
            isNull(memoryP2Facts.deletedAt),
          ),
        );

      const activeByKey = new Map(
        activeFacts.map((fact) => [fact.factKey, fact] as const),
      );
      const persistedFacts: MemoryFact[] = [];

      for (const fact of facts) {
        const existing = activeByKey.get(fact.key);
        const provenanceTurnIds = Array.from(
          new Set([
            ...(existing?.provenanceTurnIds ?? []),
            ...fact.provenanceTurnIds,
          ]),
        );

        if (existing && existing.factValue === fact.value) {
          const [updated] = await tx
            .update(memoryP2Facts)
            .set({
              provenanceTurnIds,
              confidence: fact.confidence ?? existing.confidence,
              updatedAt: now,
            })
            .where(eq(memoryP2Facts.id, existing.id))
            .returning({
              id: memoryP2Facts.id,
              conversationId: memoryP2Facts.conversationId,
              factKey: memoryP2Facts.factKey,
              factValue: memoryP2Facts.factValue,
              provenanceTurnIds: memoryP2Facts.provenanceTurnIds,
              confidence: memoryP2Facts.confidence,
            });
          persistedFacts.push(updated);
          continue;
        }

        if (existing) {
          await tx
            .update(memoryP2Facts)
            .set({
              status: "superseded",
              supersededAt: now,
              retentionExpiresAt: new Date(
                now.getTime() + P2_HISTORY_RETENTION_MS,
              ),
              updatedAt: now,
            })
            .where(eq(memoryP2Facts.id, existing.id));
        }

        const [inserted] = await tx
          .insert(memoryP2Facts)
          .values({
            conversationId,
            factKey: fact.key,
            factValue: fact.value,
            provenanceTurnIds,
            confidence: fact.confidence ?? "1.00",
          })
          .returning({
            id: memoryP2Facts.id,
            conversationId: memoryP2Facts.conversationId,
            factKey: memoryP2Facts.factKey,
            factValue: memoryP2Facts.factValue,
            provenanceTurnIds: memoryP2Facts.provenanceTurnIds,
            confidence: memoryP2Facts.confidence,
          });

        persistedFacts.push(inserted);
      }

      return persistedFacts;
    });
  }

  async listRecentDailySummaries(conversationId: string, limit: number) {
    return this.db
      .select({
        id: memoryP1DailySummaries.id,
        conversationId: memoryP1DailySummaries.conversationId,
        summaryDate: memoryP1DailySummaries.summaryDate,
        summaryText: memoryP1DailySummaries.summaryText,
        sourceTurnIds: memoryP1DailySummaries.sourceTurnIds,
      })
      .from(memoryP1DailySummaries)
      .where(
        and(
          eq(memoryP1DailySummaries.conversationId, conversationId),
          isNull(memoryP1DailySummaries.deletedAt),
        ),
      )
      .orderBy(desc(memoryP1DailySummaries.summaryDate))
      .limit(limit);
  }

  async listActiveFacts(conversationId: string) {
    return this.db
      .select({
        id: memoryP2Facts.id,
        conversationId: memoryP2Facts.conversationId,
        factKey: memoryP2Facts.factKey,
        factValue: memoryP2Facts.factValue,
        provenanceTurnIds: memoryP2Facts.provenanceTurnIds,
        confidence: memoryP2Facts.confidence,
      })
      .from(memoryP2Facts)
      .where(
        and(
          eq(memoryP2Facts.conversationId, conversationId),
          eq(memoryP2Facts.status, "active"),
          isNull(memoryP2Facts.supersededAt),
          isNull(memoryP2Facts.deletedAt),
        ),
      )
      .orderBy(desc(memoryP2Facts.updatedAt));
  }

  async replaceCurrentProfile(input: {
    conversationId: string;
    profileText: string;
    sourceSummaryIds: string[];
    sourceFactIds: string[];
    now: Date;
  }) {
    return this.db.transaction(async (tx) => {
      const [currentProfileVersion] = await tx
        .select({
          version: sql<number>`coalesce(max(${memoryP3Profiles.version}), 0)::int`,
        })
        .from(memoryP3Profiles)
        .where(eq(memoryP3Profiles.conversationId, input.conversationId));

      await tx
        .update(memoryP3Profiles)
        .set({
          isCurrent: false,
          supersededAt: input.now,
          retentionExpiresAt: new Date(
            input.now.getTime() + P3_HISTORY_RETENTION_MS,
          ),
        })
        .where(
          and(
            eq(memoryP3Profiles.conversationId, input.conversationId),
            eq(memoryP3Profiles.isCurrent, true),
          ),
        );

      const [profile] = await tx
        .insert(memoryP3Profiles)
        .values({
          conversationId: input.conversationId,
          version: (currentProfileVersion?.version ?? 0) + 1,
          profileText: input.profileText,
          sourceSummaryIds: input.sourceSummaryIds,
          sourceFactIds: input.sourceFactIds,
          isCurrent: true,
        })
        .returning({
          id: memoryP3Profiles.id,
          conversationId: memoryP3Profiles.conversationId,
          version: memoryP3Profiles.version,
          profileText: memoryP3Profiles.profileText,
          sourceSummaryIds: memoryP3Profiles.sourceSummaryIds,
          sourceFactIds: memoryP3Profiles.sourceFactIds,
          isCurrent: memoryP3Profiles.isCurrent,
        });

      return profile;
    });
  }

  async cleanupExpiredMemory(now: Date) {
    const deletedTurns = await this.db.execute(sql`
      DELETE FROM conversation_turns
      WHERE retention_expires_at < ${now}
      RETURNING id
    `);
    const deletedSummaries = await this.db.execute(sql`
      DELETE FROM memory_p1_daily_summaries
      WHERE retention_expires_at < ${now}
      RETURNING id
    `);
    const deletedProfiles = await this.db.execute(sql`
      DELETE FROM memory_p3_profiles
      WHERE is_current = false
        AND retention_expires_at < ${now}
      RETURNING id
    `);
    await this.db.execute(sql`
      DELETE FROM memory_p2_facts
      WHERE retention_expires_at IS NOT NULL
        AND retention_expires_at < ${now}
      RETURNING id
    `);

    return {
      p0Deleted: (deletedTurns as { rows?: unknown[] }).rows?.length ?? 0,
      p1Deleted: (deletedSummaries as { rows?: unknown[] }).rows?.length ?? 0,
      p3Deleted: (deletedProfiles as { rows?: unknown[] }).rows?.length ?? 0,
    };
  }
}
