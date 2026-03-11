import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config";
import {
  conversationTurns,
  feishuInboxEvents,
  outboxMessages,
  replyJobs,
} from "../src/db";
import {
  type DocsPublishJobContext,
  type DocsPublishStore,
  type DocsTransport,
  publishDocsSummaryJob,
} from "../src/modules/docs";
import {
  type NormalizedFeishuMessageEvent,
  ingestInboundFeishuEvent,
} from "../src/modules/feishu";
import {
  type OutboxRecord,
  type OutboxStore,
  sendOutboxMessage,
} from "../src/modules/jobs";
import { type McpDataProvider, createMcpHttpServer } from "../src/modules/mcp";

class RecordingIngressDb {
  readonly inserts: {
    inbox?: Record<string, unknown>;
    replyJob?: Record<string, unknown>;
    userTurn?: Record<string, unknown>;
    outbox?: Record<string, unknown>;
  } = {};

  async transaction<T>(callback: (tx: RecordingIngressDb) => Promise<T>) {
    return callback(this);
  }

  insert(table: unknown) {
    return {
      values: (value: Record<string, unknown>) => {
        if (table === feishuInboxEvents) {
          this.inserts.inbox = value;
        } else if (table === replyJobs) {
          this.inserts.replyJob = value;
        } else if (table === conversationTurns) {
          this.inserts.userTurn = value;
        } else if (table === outboxMessages) {
          this.inserts.outbox = value;
        }

        const builder = {
          onConflictDoNothing: () => builder,
          returning: async () => {
            if (table === feishuInboxEvents) {
              return [{ id: "inbox-1" }];
            }

            if (table === replyJobs) {
              return [{ id: "reply-job-1" }];
            }

            return [];
          },
        };

        return builder;
      },
    };
  }
}

type MutableOutboxRecord = OutboxRecord & {
  availableAt?: Date;
  lastError?: string;
};

class MemoryOutboxStore implements OutboxStore {
  constructor(private readonly record: MutableOutboxRecord) {}

  readonly audits: Array<{
    eventName: string;
    payload: Record<string, unknown>;
  }> = [];

  async getMessage() {
    return this.record;
  }

  async markSent(_messageId: string, deliveredMessageId: string, _now: Date) {
    this.record.status = "sent";
    this.record.deliveredMessageId = deliveredMessageId;
  }

  async scheduleRetry(_messageId: string, retryAt: Date, error: string) {
    this.record.availableAt = retryAt;
    this.record.lastError = error;
  }

  async markFailed(_messageId: string, error: string) {
    this.record.lastError = error;
    this.record.status = "failed";
  }

  async appendAudit(
    _messageId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ) {
    this.audits.push({ eventName, payload });
  }
}

class MemoryDocsStore implements DocsPublishStore {
  readonly audits: Array<{
    eventName: string;
    payload: Record<string, unknown>;
  }> = [];
  readonly notices: string[] = [];

  readonly job: DocsPublishJobContext = {
    jobId: "docs-job-1",
    summaryId: "summary-1",
    conversationId: "chat-1",
    summaryDate: "2026-03-09",
    summaryText: "line 1\nline 2",
    attemptCount: 0,
    maxAttempts: 3,
    publication: null,
    pendingRequestKey: null,
  };

  async enqueueSummaryPublication() {
    return this.job.jobId;
  }

  async getPublishJob(jobId: string) {
    return jobId === this.job.jobId ? this.job : null;
  }

  async reservePublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
  }) {
    const requestKey = `docs:${input.conversationId}:${input.summaryDate}`;
    this.job.pendingRequestKey = requestKey;
    return { requestKey };
  }

  async upsertPublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
    requestKey: string;
    documentId: string;
    nodeToken: string;
    now: Date;
  }) {
    this.job.publication = {
      documentId: input.documentId,
      nodeToken: input.nodeToken,
      requestKey: input.requestKey,
    };
    this.job.pendingRequestKey = input.requestKey;
  }

  async appendAudit(
    _jobId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ) {
    this.audits.push({ eventName, payload });
  }

  async enqueuePublishNotice(jobId: string) {
    this.notices.push(jobId);
  }
}

class RecordingMcpProvider implements McpDataProvider {
  readonly toolCalls: Array<{ correlationId?: string }> = [];

  async enqueuePrivateText(
    _openId: string,
    _text: string,
    _idempotencyKey?: string,
    correlationId?: string,
  ) {
    this.toolCalls.push({ correlationId });
    return {
      messageId: "msg-1",
      idempotencyKey: "mcp-send-1",
    };
  }

  async searchFacts(
    _query: string,
    _conversationId?: string,
    _correlationId?: string,
  ) {
    return [];
  }

  async getConversationSnapshot(
    conversationId: string,
    _correlationId?: string,
  ) {
    return {
      conversationId,
      currentProfile: null,
      facts: [],
      recentTurns: [],
    };
  }

  async getDailySummary(
    conversationId: string,
    date: string,
    _correlationId?: string,
  ) {
    return {
      conversationId,
      summaryDate: date,
      summaryText: "summary",
    };
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("correlation propagation", () => {
  it("persists ingress correlationId into inbox and processing-ack payloads", async () => {
    const db = new RecordingIngressDb();
    const event: NormalizedFeishuMessageEvent = {
      correlationId: "corr-ingress-1",
      conversationId: "chat-1",
      senderOpenId: "ou_123",
      messageId: "om_123",
      messageText: "hello",
      eventDedupeKey: "evt-1",
      feishuEventId: "evt-1",
      feishuEventType: "im.message.receive_v1",
      eventTimestamp: new Date("2026-03-10T00:00:00.000Z"),
      payload: {
        source: "webhook",
      },
    };

    const result = await ingestInboundFeishuEvent(db as never, event);

    expect(result).toEqual({ kind: "accepted" });
    expect(db.inserts.inbox?.payload).toMatchObject({
      source: "webhook",
      correlationId: "corr-ingress-1",
    });
    expect(db.inserts.outbox?.payload).toEqual({
      eventDedupeKey: "evt-1",
      feishuEventId: "evt-1",
      correlationId: "corr-ingress-1",
    });
  });

  it("records correlationId in outbox send audits", async () => {
    const record: MutableOutboxRecord = {
      id: "outbox-1",
      conversationId: "chat-1",
      kind: "final_reply",
      status: "pending",
      idempotencyKey: "final_reply:reply:evt-1",
      recipientOpenId: "ou_123",
      messageText: "final answer",
      attemptCount: 0,
      maxAttempts: 3,
      deliveredMessageId: null,
      payload: { correlationId: "corr-outbox-1" },
    };
    const store = new MemoryOutboxStore(record);

    const result = await sendOutboxMessage({
      store,
      client: {
        sendPrivateTextMessage: vi.fn(async () => ({
          message_id: "om_sent_1",
        })),
      },
      messageId: record.id,
    });

    expect(result).toEqual({ kind: "sent", deliveredMessageId: "om_sent_1" });
    expect(store.audits).toContainEqual({
      eventName: "outbox_sent",
      payload: {
        deliveredMessageId: "om_sent_1",
        requestId: "final_reply:reply:evt-1",
        correlationId: "corr-outbox-1",
      },
    });
  });

  it("records docs request keys as publish audit correlationIds", async () => {
    const store = new MemoryDocsStore();
    const transport: DocsTransport = {
      createDocument: vi.fn(async () => ({
        documentId: "doc-1",
        nodeToken: "node-1",
      })),
      updateDocument: vi.fn(async () => undefined),
    };

    const result = await publishDocsSummaryJob({
      jobId: store.job.jobId,
      store,
      transport,
      parentNodeToken: "parent-node",
    });

    expect(result).toEqual({
      kind: "created",
      publication: { documentId: "doc-1", nodeToken: "node-1" },
    });
    expect(store.audits).toContainEqual({
      eventName: "docs_publish_created",
      payload: {
        correlationId: "docs:chat-1:2026-03-09",
        requestKey: "docs:chat-1:2026-03-09",
        documentId: "doc-1",
      },
    });
  });

  it("reuses the MCP request correlationId in logs, headers, and provider calls", async () => {
    const provider = new RecordingMcpProvider();
    const app = createMcpHttpServer({
      config: {
        mcpAuthToken: "test-token",
        mcpPort: 3333,
      },
      provider,
    });
    const infoSpy = vi.spyOn(app.log, "info");
    const responseCorrelationIds = new Map<string, string>();

    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();

    if (!address || typeof address === "string") {
      throw new Error("Failed to resolve MCP correlation test server address.");
    }

    const client = new Client({
      name: "correlation-test-client",
      version: "0.1.0",
    });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${address.port}/mcp`),
      {
        requestInit: {
          headers: {
            Authorization: "Bearer test-token",
          },
        },
        fetch: async (input, init) => {
          let requestKey = "unknown";

          if (typeof init?.body === "string") {
            const parsed = JSON.parse(init.body) as {
              method?: string;
              params?: { name?: string };
            };
            requestKey =
              parsed.method === "tools/call" && parsed.params?.name
                ? `${parsed.method}:${parsed.params.name}`
                : (parsed.method ?? requestKey);
          }

          const response = await fetch(input, init);
          const correlationId = response.headers.get("x-correlation-id");

          if (correlationId) {
            responseCorrelationIds.set(requestKey, correlationId);
          }

          return response;
        },
      },
    );

    await client.connect(transport);
    await client.callTool({
      name: "feishu_send_private_text",
      arguments: {
        openId: "ou_123",
        text: "hello from mcp",
        idempotencyKey: "mcp-send-1",
      },
    });
    await client.close();
    await app.close();

    const correlationId = provider.toolCalls[0]?.correlationId;

    expect(correlationId).toBeTruthy();
    expect(
      responseCorrelationIds.get("tools/call:feishu_send_private_text"),
    ).toBe(correlationId);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({ correlationId }),
      "mcp_request_received",
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.objectContaining({ correlationId }),
      "mcp_request_completed",
    );
  });

  it("injects reply correlationId into codex audit payloads in runtime composition", async () => {
    const baseConfig: AppConfig = {
      feishuMode: "webhook",
      feishuAppId: "cli_app_id",
      feishuAppSecret: "cli_app_secret",
      feishuVerificationToken: "verification-token",
      appPort: 3000,
      postgresUrl: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
      codexCommand: process.execPath,
      codexArgs: ["-e", "process.exit(0)"],
      codexWorkdir: process.cwd(),
      codexTimeout: 120000,
      workerPoolSize: 1,
      workerLeaseMs: 300000,
      workerPollIntervalMs: 1000,
      mcpAuthToken: "test-token",
      mcpPort: 3333,
      feishuDocsParentNodeToken: "docs-parent-token",
      feishuEncryptKey: "encrypt-key",
    };
    const runStartupChecksMock = vi.fn(async () => ({
      ready: true,
      postgres: true,
      codexCommand: true,
      errors: [],
    }));
    const processReplyJobMock = vi.fn(
      async ({ codex }: { codex: { run(): Promise<unknown> } }) => {
        await codex.run();
        return { kind: "completed" as const };
      },
    );
    const appListen = vi.fn(async () => undefined);
    const appClose = vi.fn(async () => undefined);
    const mcpListen = vi.fn(async () => undefined);
    const mcpClose = vi.fn(async () => undefined);
    const workerStart = vi.fn(async () => undefined);
    const workerStop = vi.fn(async () => undefined);
    const poolEnd = vi.fn(async () => undefined);
    const recordedAudits: Array<{
      eventName: string;
      payload: Record<string, unknown>;
    }> = [];
    let replyProcessor:
      | ((job: { id: string; conversationId: string }) => Promise<unknown>)
      | undefined;

    vi.resetModules();

    vi.doMock("../src/app/runtime", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../src/app/runtime")>();
      return {
        ...actual,
        runStartupChecks: runStartupChecksMock,
      };
    });

    vi.doMock("../src/db", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../src/db")>();
      return {
        ...actual,
        createDbPool: () => ({
          end: poolEnd,
        }),
        createDb: () => ({
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => [],
                groupBy() {
                  return this;
                },
                orderBy: async () => [],
              }),
            }),
          }),
          insert: () => ({
            values: () => ({
              onConflictDoNothing: async () => undefined,
            }),
          }),
          update: () => ({
            set: () => ({
              where: async () => undefined,
            }),
          }),
        }),
      };
    });

    vi.doMock("../src/app/server", () => ({
      createServer: () => ({
        listen: appListen,
        close: appClose,
        log: { warn: vi.fn() },
      }),
    }));

    vi.doMock("../src/index", () => {
      class WorkerCoordinator {
        constructor(options: { processors: { reply: typeof replyProcessor } }) {
          replyProcessor = options.processors.reply;
        }

        async start() {
          await workerStart();
        }

        async stop() {
          await workerStop();
        }
      }

      class TenantAccessTokenCache {
        constructor(_config: unknown, _transport: unknown) {}

        async getToken() {
          return "token";
        }

        invalidate() {}
      }

      class FeishuClient {
        constructor(_cache: unknown, _transport: unknown) {}
      }

      class DrizzleOutboxStore {
        constructor(_db: unknown) {}

        async getMessage() {
          return undefined;
        }
      }

      class DrizzleReplyFlowStore {
        constructor(_db: unknown) {}

        async getReplyContext(replyJobId: string) {
          return {
            replyJobId,
            conversationId: "chat-1",
            replyDedupeKey: "reply:evt-1",
            userOpenId: "ou_123",
            correlationId: "corr-codex-1",
            turns: [{ role: "user" as const, content: "hello" }],
          };
        }
      }

      class DrizzleDocsPublishStore {
        constructor(_db: unknown) {}

        async enqueueSummaryPublication(_summaryId: string) {}
      }

      class DrizzleMemoryStore {
        constructor(_db: unknown) {}
      }

      class DrizzleWorkerJobStore {
        constructor(_db: unknown) {}
      }

      class DrizzleCodexAuditStore {
        constructor(_db: unknown) {}

        async appendAudit(eventName: string, payload: Record<string, unknown>) {
          recordedAudits.push({ eventName, payload });
        }
      }

      class DrizzleMcpDataProvider {
        constructor(_db: unknown) {}
      }

      class CodexCliAdapter {
        constructor(
          _config: unknown,
          private readonly auditStore?: {
            appendAudit(
              eventName: string,
              payload: Record<string, unknown>,
            ): Promise<void>;
          },
        ) {}

        async run() {
          await this.auditStore?.appendAudit("codex_execution", {
            source: "codex-test",
          });

          return {
            status: "succeeded" as const,
            exitCode: 0,
            signal: null,
            stdout: "ok",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
            startedAt: new Date(),
            finishedAt: new Date(),
            runtimeMs: 1,
          };
        }
      }

      return {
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
        createFeishuDocsTransport: () => ({}),
        createFeishuTransport: () => ({}),
        createMcpHttpServer: () => ({
          listen: mcpListen,
          close: mcpClose,
        }),
        ingestInboundFeishuEvent: vi.fn(async () => undefined),
        processReplyJob: processReplyJobMock,
        publishDocsSummaryJob: vi.fn(async () => ({ kind: "completed" })),
        runMemoryDailySummaryCycle: vi.fn(async () => undefined),
        runMemoryFactExtractionForReply: vi.fn(async () => undefined),
        runMemoryRetentionCycle: vi.fn(async () => undefined),
        runMemoryWeeklyProfileRebuild: vi.fn(async () => undefined),
        sendOutboxMessage: vi.fn(async () => ({ kind: "sent" })),
        startFeishuLongConnection: vi.fn(),
      };
    });

    const { startApplicationRuntime } = await import("../src/app/application");
    const runtime = await startApplicationRuntime(baseConfig);

    expect(replyProcessor).toBeTypeOf("function");

    await replyProcessor?.({
      id: "reply-job-1",
      conversationId: "chat-1",
    });

    expect(processReplyJobMock).toHaveBeenCalledTimes(1);
    expect(recordedAudits).toContainEqual({
      eventName: "codex_execution",
      payload: {
        source: "codex-test",
        correlationId: "corr-codex-1",
        replyJobId: "reply-job-1",
        conversationId: "chat-1",
      },
    });

    await runtime.close();
  });
});
