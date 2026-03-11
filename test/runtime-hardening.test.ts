import { describe, expect, it, vi } from "vitest";

import { createReadinessState, runStartupChecks } from "../src/app/runtime";
import { createServer } from "../src/app/server";
import type { AppConfig } from "../src/config";

const baseConfig: AppConfig = {
  feishuMode: "long_connection",
  feishuAppId: "cli_app_id",
  feishuAppSecret: "cli_app_secret",
  feishuVerificationToken: "verification-token",
  appPort: 3000,
  postgresUrl: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
  codexCommand: process.execPath,
  codexArgs: ["-e", "process.exit(0)"],
  codexWorkdir: process.cwd(),
  codexTimeout: 120000,
  workerPoolSize: 4,
  workerLeaseMs: 300000,
  workerPollIntervalMs: 1000,
  mcpAuthToken: "test-token",
  mcpPort: 3333,
  feishuDocsParentNodeToken: "docs-parent-token",
  feishuEncryptKey: "encrypt-key",
};

describe("runtime hardening", () => {
  it("adds correlation id headers and exposes readyz state", async () => {
    const readinessState = createReadinessState();
    readinessState.startupChecks = {
      ready: false,
      postgres: false,
      codexCommand: true,
      errors: ["postgres_unreachable"],
    };
    const app = createServer(baseConfig, { readinessState });

    const healthResponse = await app.inject({ method: "GET", url: "/healthz" });
    const readyResponse = await app.inject({ method: "GET", url: "/readyz" });

    expect(healthResponse.headers["x-correlation-id"]).toBeTruthy();
    expect(readyResponse.statusCode).toBe(503);
    expect(readyResponse.json()).toEqual({
      status: "not_ready",
      startupChecks: readinessState.startupChecks,
      feishuConnectionState: readinessState.feishuConnectionState,
      feishuReconnectInfo: readinessState.feishuReconnectInfo,
    });

    await app.close();
  });

  it("reports startup check failures when codex command is unavailable", async () => {
    const result = await runStartupChecks({
      ...baseConfig,
      codexCommand: "definitely-not-a-real-command",
    });

    expect(result.ready).toBe(false);
    expect(result.codexCommand).toBe(false);
    expect(result.errors).toContain("codex_command_unavailable");
  });

  it("does not abort startup when startup checks fail", async () => {
    const runStartupChecksMock = vi.fn(async () => ({
      ready: false,
      postgres: false,
      codexCommand: false,
      errors: ["postgres_unreachable", "codex_command_unavailable"],
    }));
    const appListen = vi.fn(async () => undefined);
    const appClose = vi.fn(async () => undefined);
    const mcpListen = vi.fn(async () => undefined);
    const mcpClose = vi.fn(async () => undefined);
    const workerStart = vi.fn(async () => undefined);
    const workerStop = vi.fn(async () => undefined);
    const poolEnd = vi.fn(async () => undefined);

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
        constructor(_options: unknown) {
          void _options;
        }
        async start() {
          await workerStart();
        }
        async stop() {
          await workerStop();
        }
      }

      class TenantAccessTokenCache {
        constructor(_config: unknown, _transport: unknown) {
          void _config;
          void _transport;
        }
        async getToken() {
          return "token";
        }
        invalidate() {}
      }

      class FeishuClient {
        constructor(_cache: unknown, _transport: unknown) {
          void _cache;
          void _transport;
        }
      }

      class DrizzleOutboxStore {
        constructor(_db: unknown) {
          void _db;
        }
        async getMessage(_id: string) {
          return undefined;
        }
      }

      class DrizzleReplyFlowStore {
        constructor(_db: unknown) {
          void _db;
        }
        async getReplyContext(_id: string) {
          return undefined;
        }
      }

      class DrizzleDocsPublishStore {
        constructor(_db: unknown) {
          void _db;
        }
        async enqueueSummaryPublication(_summaryId: string) {}
      }

      class DrizzleMemoryStore {
        constructor(_db: unknown) {
          void _db;
        }
      }

      class DrizzleWorkerJobStore {
        constructor(_db: unknown) {
          void _db;
        }
      }

      class DrizzleCodexAuditStore {
        constructor(_db: unknown) {
          void _db;
        }
        async appendAudit(_eventName: string, _payload: unknown) {}
      }

      class DrizzleMcpDataProvider {
        constructor(_db: unknown) {
          void _db;
        }
      }

      class CodexCliAdapter {
        constructor(_config: unknown, _deps: unknown) {
          void _config;
          void _deps;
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
        processReplyJob: vi.fn(async () => ({ kind: "completed" })),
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
    const runtime = await startApplicationRuntime({
      ...baseConfig,
      feishuMode: "webhook",
    });

    expect(runStartupChecksMock).toHaveBeenCalled();
    expect(appListen).toHaveBeenCalled();
    expect(mcpListen).toHaveBeenCalled();

    await runtime.close();

    expect(workerStart).toHaveBeenCalled();
    expect(workerStop).toHaveBeenCalled();
    expect(poolEnd).toHaveBeenCalled();
  });
});
