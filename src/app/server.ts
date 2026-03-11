import Fastify from "fastify";

import { type AppConfig, loadConfig } from "../config";
import type { AppDatabase } from "../db";
import { registerFeishuRoutes } from "../modules/feishu";
import {
  type ReadinessState,
  createReadinessState,
  runStartupChecks,
} from "./runtime";

type ServerOptions = {
  db?: AppDatabase;
  now?: () => Date;
  readinessState?: ReadinessState;
  onClose?: () => Promise<void>;
};

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export function createServer(
  config: AppConfig = loadConfig(),
  options: ServerOptions = {},
) {
  const readinessState = options.readinessState ?? createReadinessState();
  const app = Fastify({
    logger: {
      name: "gmnclaw",
      level: process.env.LOG_LEVEL ?? "info",
    },
  });

  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-correlation-id", request.id);
  });

  if (options.onClose) {
    app.addHook("onClose", async () => {
      await options.onClose?.();
    });
  }

  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (request, body, done) => {
      const rawBody = typeof body === "string" ? body : body.toString("utf8");
      request.rawBody = rawBody;

      try {
        done(null, JSON.parse(rawBody));
      } catch (error) {
        done(error as Error, undefined);
      }
    },
  );

  app.get("/healthz", async () => ({
    service: "gmnclaw",
    status: "ok",
    feishuMode: config.feishuMode,
    feishuConnectionState: readinessState.feishuConnectionState,
    docsParentNodeTokenConfigured: config.feishuDocsParentNodeToken.length > 0,
  }));

  app.get("/readyz", async (_request, reply) => {
    const feishuReady =
      config.feishuMode !== "long_connection" ||
      readinessState.feishuConnectionState === "connected";

    if (readinessState.startupChecks.ready && feishuReady) {
      return {
        status: "ready",
        startupChecks: readinessState.startupChecks,
        feishuConnectionState: readinessState.feishuConnectionState,
        feishuReconnectInfo: readinessState.feishuReconnectInfo,
      };
    }

    return reply.code(503).send({
      status: "not_ready",
      startupChecks: readinessState.startupChecks,
      feishuConnectionState: readinessState.feishuConnectionState,
      feishuReconnectInfo: readinessState.feishuReconnectInfo,
    });
  });

  if (config.feishuMode === "webhook") {
    registerFeishuRoutes(app, {
      config,
      db: options.db,
      now: options.now,
    });
  }

  return app;
}

export async function startServer(port = 3000, host = "0.0.0.0") {
  const config = loadConfig();
  const readinessState = createReadinessState();
  const app = createServer(config, { readinessState });
  readinessState.startupChecks = await runStartupChecks(config);
  await app.listen({ host, port: config.appPort ?? port });
  return app;
}
