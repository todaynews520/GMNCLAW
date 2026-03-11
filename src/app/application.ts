import { desc, eq, isNull } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import pino from "pino";

import { type AppConfig, loadConfig } from "../config";
import { type AppDatabase, createDb, createDbPool } from "../db";
import { memoryP1DailySummaries } from "../db";
import { maintenanceJobs, outboxMessages, replyJobs } from "../db";
import {
  CodexCliAdapter,
  DrizzleCodexAuditStore,
  DrizzleDocsPublishStore,
  DrizzleMcpDataProvider,
  DrizzleMemoryStore,
  DrizzleOutboxStore,
  DrizzleReplyFlowStore,
  DrizzleWorkerJobStore,
  FeishuClient,
  TenantAccessTokenCache,
  WorkerCoordinator,
  createFeishuDocsTransport,
  createFeishuTransport,
  createMcpHttpServer,
  ingestInboundFeishuEvent,
  processReplyJob,
  publishDocsSummaryJob,
  runMemoryDailySummaryCycle,
  runMemoryFactExtractionForReply,
  runMemoryRetentionCycle,
  runMemoryWeeklyProfileRebuild,
  sendOutboxMessage,
  startFeishuLongConnection,
} from "../index";
import type { MemorySummary, MemoryTurn } from "../modules/memory";
import { createReadinessState, runStartupChecks } from "./runtime";
import { createServer } from "./server";

export type ApplicationRuntime = {
  app: FastifyInstance;
  mcpApp: FastifyInstance;
  workerCoordinator: WorkerCoordinator;
  close(): Promise<void>;
};

type SchedulerState = {
  lastDailyRunDate?: string;
  lastWeeklyRunDate?: string;
  lastRetentionRunDate?: string;
};

export async function startApplicationRuntime(
  config: AppConfig = loadConfig(),
): Promise<ApplicationRuntime> {
  const pool = createDbPool(config.postgresUrl);
  const db = createDb(pool);
  const runtimeLogger = pino({
    name: "gmnclaw-runtime",
    level: process.env.LOG_LEVEL ?? "info",
  });
  const readinessState = createReadinessState();
  const feishuTransport = createFeishuTransport();
  const tokenCache = new TenantAccessTokenCache(config, feishuTransport);
  const feishuClient = new FeishuClient(tokenCache, feishuTransport);
  const docsTransport = createFeishuDocsTransport(
    () => tokenCache.getToken(),
    () => tokenCache.invalidate(),
  );
  const outboxStore = new DrizzleOutboxStore(db);
  const replyStore = new DrizzleReplyFlowStore(db);
  const docsStore = new DrizzleDocsPublishStore(db);
  const memoryStore = new DrizzleMemoryStore(db);
  const workerStore = new DrizzleWorkerJobStore(db);
  const codexAuditStore = new DrizzleCodexAuditStore(db);

  const workerCoordinator = new WorkerCoordinator({
    store: workerStore,
    workerCount: config.workerPoolSize,
    leaseMs: config.workerLeaseMs,
    pollIntervalMs: config.workerPollIntervalMs,
    processors: {
      reply: async (job) => {
        const replyContext = await replyStore.getReplyContext(job.id);
        return processReplyJob({
          replyJobId: job.id,
          store: replyStore,
          codex: new CodexCliAdapter(config, {
            appendAudit: (eventName, payload) =>
              codexAuditStore.appendAudit(eventName, {
                ...payload,
                correlationId: replyContext?.correlationId ?? null,
                replyJobId: job.id,
                conversationId: job.conversationId,
              }),
          }),
        });
      },
      outbox: async (job) => {
        return sendOutboxMessage({
          store: outboxStore,
          client: feishuClient,
          messageId: job.id,
        });
      },
      docsPublish: async (job) =>
        publishDocsSummaryJob({
          jobId: job.id,
          store: docsStore,
          transport: docsTransport,
          parentNodeToken: config.feishuDocsParentNodeToken,
        }),
      maintenance: async (job) => {
        if (job.kind === "retention_cleanup") {
          await runMemoryRetentionCycle({
            store: memoryStore,
            now: createLocalDateTime(job.targetDate, 3),
          });
          return { kind: "completed" as const };
        }

        return { kind: "failed" as const, error: "unknown_maintenance_job" };
      },
    },
    afterComplete: async ({ job, result }) => {
      runtimeLogger.info(
        { jobId: job.id, queue: job.queue, result },
        "worker_job_completed",
      );
      if (job.queue !== "outbox" || result?.kind !== "sent") {
        return;
      }

      const outboxMessage = await outboxStore.getMessage(job.id);

      if (outboxMessage?.kind !== "final_reply") {
        return;
      }

      await runMemoryFactExtractionForReply({
        store: memoryStore,
        conversationId: outboxMessage.conversationId,
        now: new Date(),
        extractFacts: async ({ turns }: { turns: MemoryTurn[] }) =>
          buildHeuristicFacts(turns),
      });
    },
    afterFailure: async ({ job, error, now }) => {
      runtimeLogger.error(
        { jobId: job.id, queue: job.queue, error },
        "worker_job_failed",
      );
      if (job.queue !== "outbox") {
        return;
      }

      const outboxMessage = await outboxStore.getMessage(job.id);

      if (outboxMessage?.kind !== "processing_ack") {
        return;
      }

      const [replyLink] = await db
        .select({ replyJobId: outboxMessages.replyJobId })
        .from(outboxMessages)
        .where(eq(outboxMessages.id, job.id))
        .limit(1);

      if (!replyLink?.replyJobId) {
        return;
      }

      await db
        .update(replyJobs)
        .set({
          status: "failed",
          finishedAt: now,
          lastError: `processing_ack_failed:${error}`,
          updatedAt: now,
        })
        .where(eq(replyJobs.id, replyLink.replyJobId));
    },
  });

  const schedulerState: SchedulerState = {};
  const app = createServer(config, {
    db,
    readinessState,
  });
  const mcpApp = createMcpHttpServer({
    config,
    provider: new DrizzleMcpDataProvider(db),
  });

  let schedulerInterval: NodeJS.Timeout | undefined;
  let longConnectionMonitorInterval: NodeJS.Timeout | undefined;
  let feishuLongConnection:
    | {
        close(): void;
        getStatus(): {
          state: "connecting" | "connected" | "disconnected";
          reconnectInfo: {
            lastConnectTime: number;
            nextConnectTime: number;
          };
        };
      }
    | undefined;

  try {
    readinessState.startupChecks = await runStartupChecks(config);

    await app.listen({
      host: "0.0.0.0",
      port: config.appPort,
    });
    await mcpApp.listen({ host: "127.0.0.1", port: config.mcpPort });
    await workerCoordinator.start();

    if (config.feishuMode === "long_connection") {
      readinessState.feishuConnectionState = "connecting";
      feishuLongConnection = await startFeishuLongConnection({
        config,
        ingest: (event) => ingestInboundFeishuEvent(db, event),
        logger: runtimeLogger,
        onStateChange: (state, reconnectInfo) => {
          readinessState.feishuConnectionState = state;
          readinessState.feishuReconnectInfo = reconnectInfo;
        },
      });

      const status = feishuLongConnection.getStatus();
      readinessState.feishuConnectionState = status.state;
      readinessState.feishuReconnectInfo = status.reconnectInfo;

      longConnectionMonitorInterval = setInterval(() => {
        if (!feishuLongConnection) {
          return;
        }

        const latest = feishuLongConnection.getStatus();
        readinessState.feishuConnectionState = latest.state;
        readinessState.feishuReconnectInfo = latest.reconnectInfo;
      }, 15_000);
    } else {
      readinessState.feishuConnectionState = "disabled";
      readinessState.feishuReconnectInfo = undefined;
    }

    schedulerInterval = setInterval(() => {
      void runScheduledMemoryTasks({
        db,
        memoryStore,
        docsStore,
        state: schedulerState,
        logger: app.log,
      }).catch((err) => {
        app.log.warn({ err }, "scheduled_memory_tasks_error");
      });
    }, 60_000);
    await runScheduledMemoryTasks({
      db,
      memoryStore,
      docsStore,
      state: schedulerState,
      logger: app.log,
    });

    return {
      app,
      mcpApp,
      workerCoordinator,
      async close() {
        if (schedulerInterval) {
          clearInterval(schedulerInterval);
        }
        if (longConnectionMonitorInterval) {
          clearInterval(longConnectionMonitorInterval);
        }
        feishuLongConnection?.close();
        await workerCoordinator.stop();
        await Promise.allSettled([app.close(), mcpApp.close()]);
        await pool.end();
      },
    };
  } catch (error) {
    if (schedulerInterval) {
      clearInterval(schedulerInterval);
    }
    if (longConnectionMonitorInterval) {
      clearInterval(longConnectionMonitorInterval);
    }
    feishuLongConnection?.close();
    await workerCoordinator.stop();
    await Promise.allSettled([app.close(), mcpApp.close()]);
    await pool.end().catch(() => undefined);
    throw error;
  }
}

async function runScheduledMemoryTasks(params: {
  db: AppDatabase;
  memoryStore: DrizzleMemoryStore;
  docsStore: DrizzleDocsPublishStore;
  state: SchedulerState;
  logger: { warn: (obj: object, msg: string) => void };
}) {
  const now = new Date();
  const currentDate = formatLocalDate(now);

  if (
    now.getHours() === 0 &&
    now.getMinutes() >= 10 &&
    params.state.lastDailyRunDate !== currentDate
  ) {
    await runMemoryDailySummaryCycle({
      store: params.memoryStore,
      now,
      generateSummary: async ({ turns }: { turns: MemoryTurn[] }) =>
        turns.map((turn) => `${turn.role}: ${turn.content}`).join("\n"),
      onSummaryCreated: async (summary: MemorySummary) => {
        await params.docsStore.enqueueSummaryPublication(summary.id);
      },
    });
    params.state.lastDailyRunDate = currentDate;
  }

  if (
    now.getDay() === 0 &&
    now.getHours() === 2 &&
    params.state.lastWeeklyRunDate !== currentDate
  ) {
    const conversationIds = await listConversationIdsWithSummaries(params.db);
    for (const conversationId of conversationIds) {
      await runMemoryWeeklyProfileRebuild({
        store: params.memoryStore,
        conversationId,
        now,
        buildProfile: async ({ summaries, facts }) =>
          `${summaries.map((summary) => summary.summaryText).join("\n")}\n${facts
            .map((fact) => `${fact.factKey}: ${fact.factValue}`)
            .join("\n")}`,
      });
    }
    params.state.lastWeeklyRunDate = currentDate;
  }

  if (
    now.getHours() === 3 &&
    params.state.lastRetentionRunDate !== currentDate
  ) {
    await params.db
      .insert(maintenanceJobs)
      .values({
        kind: "retention_cleanup",
        targetDate: currentDate,
        status: "queued",
      })
      .onConflictDoNothing({
        target: [maintenanceJobs.kind, maintenanceJobs.targetDate],
      });
    params.state.lastRetentionRunDate = currentDate;
  }
}

async function listConversationIdsWithSummaries(db: AppDatabase) {
  const rows = await db
    .select({ conversationId: memoryP1DailySummaries.conversationId })
    .from(memoryP1DailySummaries)
    .where(isNull(memoryP1DailySummaries.deletedAt))
    .groupBy(memoryP1DailySummaries.conversationId)
    .orderBy(desc(memoryP1DailySummaries.summaryDate));

  return rows.map((row) => row.conversationId);
}

function buildHeuristicFacts(
  turns: Array<{ role: string; content: string; id?: string }>,
) {
  const facts = [] as Array<{
    key: string;
    value: string;
    provenanceTurnIds: string[];
  }>;

  for (const turn of turns) {
    if (turn.role !== "user") {
      continue;
    }

    const preferenceMatch = turn.content.match(/我喜欢(.+)/);
    if (preferenceMatch?.[1]) {
      facts.push({
        key: "user_preference",
        value: preferenceMatch[1].trim(),
        provenanceTurnIds: turn.id ? [turn.id] : [],
      });
    }
  }

  return facts;
}

function formatLocalDate(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function createLocalDateTime(localDate: string, hour: number) {
  const [year, month, day] = localDate.split("-").map(Number);
  return new Date(year, (month ?? 1) - 1, day ?? 1, hour, 0, 0, 0);
}
