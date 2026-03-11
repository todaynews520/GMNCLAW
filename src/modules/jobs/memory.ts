import type { MemoryStore } from "../memory";
import {
  type DailySummaryGenerator,
  type FactExtractor,
  type ProfileBuilder,
  getPreviousLocalDateString,
  runDailySummaryJob,
  runP2FactExtraction,
  runP3ProfileRebuild,
  runRetentionCleanup,
} from "../memory";

export async function runMemoryDailySummaryCycle(params: {
  store: MemoryStore;
  now: Date;
  generateSummary: DailySummaryGenerator;
  onSummaryCreated?: (
    summary: Awaited<ReturnType<MemoryStore["upsertDailySummary"]>>,
  ) => Promise<void>;
}) {
  return runDailySummaryJob({
    store: params.store,
    summaryDate: getPreviousLocalDateString(params.now),
    generateSummary: params.generateSummary,
    onSummaryCreated: params.onSummaryCreated,
  });
}

export async function runMemoryFactExtractionForReply(params: {
  store: MemoryStore;
  conversationId: string;
  now: Date;
  extractFacts: FactExtractor;
}) {
  return runP2FactExtraction(params);
}

export async function runMemoryWeeklyProfileRebuild(params: {
  store: MemoryStore;
  conversationId: string;
  now: Date;
  buildProfile: ProfileBuilder;
}) {
  return runP3ProfileRebuild(params);
}

export async function runMemoryRetentionCycle(params: {
  store: MemoryStore;
  now: Date;
}) {
  return runRetentionCleanup(params);
}
