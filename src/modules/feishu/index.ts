import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

import type { AppConfig } from "../../config";
import { type AppDatabase, createDb, createDbPool } from "../../db";
import { ingestInboundFeishuEvent } from "./ingest";
import { createFeishuSdkWebhookHandler } from "./sdkAdapter";
import { createFeishuWebhookHandler } from "./webhook";

export type FeishuModuleOptions = {
  config: AppConfig;
  db?: AppDatabase;
  pool?: Pool;
  now?: () => Date;
};

export function registerFeishuRoutes(
  app: FastifyInstance,
  options: FeishuModuleOptions,
) {
  const ownedPool = options.db
    ? undefined
    : (options.pool ?? createDbPool(options.config.postgresUrl));
  const db =
    options.db ??
    createDb(ownedPool ?? createDbPool(options.config.postgresUrl));

  if (ownedPool) {
    app.addHook("onClose", async () => {
      await ownedPool.end();
    });
  }

  const handler = createFeishuWebhookHandler({
    config: options.config,
    ingest: (event) => ingestInboundFeishuEvent(db, event),
    now: options.now,
  });

  app.post("/feishu/events", async (request, reply) => {
    app.log.info({ correlationId: request.id }, "feishu_webhook_received");
    const response = await handler(request, reply);
    app.log.info({ correlationId: request.id }, "feishu_webhook_completed");
    return response;
  });
}

// 使用飞书 SDK 注册路由
export function registerFeishuSdkRoutes(
  app: FastifyInstance,
  options: FeishuModuleOptions,
) {
  const ownedPool = options.db
    ? undefined
    : (options.pool ?? createDbPool(options.config.postgresUrl));
  const db =
    options.db ??
    createDb(ownedPool ?? createDbPool(options.config.postgresUrl));

  if (ownedPool) {
    app.addHook("onClose", async () => {
      await ownedPool.end();
    });
  }

  // 使用 SDK 适配器创建 handler
  const handler = createFeishuSdkWebhookHandler({
    config: options.config,
    ingest: (event) => ingestInboundFeishuEvent(db, event),
    now: options.now,
  });

  app.post("/feishu/events", async (request, reply) => {
    app.log.info({ correlationId: request.id }, "feishu_webhook_received_sdk");
    const response = await handler(request, reply);
    app.log.info({ correlationId: request.id }, "feishu_webhook_completed_sdk");
    return response;
  });
}

export * from "./client";
export * from "./ingest";
export * from "./webhook";
export * from "./sdkAdapter";
export * from "./longConnection";
