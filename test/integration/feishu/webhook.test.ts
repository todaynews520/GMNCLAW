import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createServer } from "../../../src/app/server";
import type { AppConfig } from "../../../src/config";
import type { AppDatabase } from "../../../src/db";
import {
  computeFeishuSignature,
  getIngressCounts,
} from "../../../src/modules/feishu";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

const now = new Date("2026-03-10T00:00:00.000Z");
const timestamp = String(Math.floor(now.getTime() / 1000));

const integrationConfig: AppConfig = {
  feishuMode: "webhook",
  feishuAppId: "cli_app_id",
  feishuAppSecret: "cli_app_secret",
  feishuVerificationToken: "verification-token",
  appPort: 3000,
  postgresUrl:
    process.env.POSTGRES_URL ??
    "postgres://postgres:postgres@127.0.0.1:5432/postgres",
  codexCommand: "codex",
  codexArgs: ["exec", "--json"],
  codexWorkdir: ".",
  codexTimeout: 120000,
  workerPoolSize: 4,
  workerLeaseMs: 300000,
  workerPollIntervalMs: 1000,
  mcpAuthToken: "test-token",
  mcpPort: 3333,
  feishuDocsParentNodeToken: "docs-parent-token",
  feishuEncryptKey: "encrypt-key",
};

function buildMessageEventBody(eventId: string) {
  return {
    schema: "2.0",
    header: {
      event_id: eventId,
      event_type: "im.message.receive_v1",
      create_time: String(now.getTime()),
      token: integrationConfig.feishuVerificationToken,
    },
    event: {
      message: {
        message_id: `om_${eventId}`,
        chat_id: "oc_123",
      },
      sender: {
        sender_id: {
          open_id: "ou_123",
        },
      },
    },
  };
}

function buildHeaders(rawBody: string, signature = true) {
  const encryptKey = integrationConfig.feishuEncryptKey ?? "encrypt-key";

  return {
    "content-type": "application/json",
    "x-lark-request-timestamp": timestamp,
    "x-lark-request-nonce": "nonce-123",
    "x-lark-signature": signature
      ? computeFeishuSignature({
          rawBody,
          timestamp,
          nonce: "nonce-123",
          encryptKey,
        })
      : "invalid-signature",
  };
}

describe("feishu webhook integration", () => {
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

  it("persists inbox event, processing ack outbox, and reply job for valid callbacks", async () => {
    const app = createServer(integrationConfig, { db, now: () => now });
    const payload = buildMessageEventBody("evt-valid-1");
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: buildHeaders(rawBody),
      payload: rawBody,
    });

    const counts = await getIngressCounts(db);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "accepted" });
    expect(counts).toEqual({ inbox: 1, jobs: 1, outbox: 1 });

    await app.close();
  });

  it("rejects invalid signatures without durable side effects", async () => {
    const app = createServer(integrationConfig, { db, now: () => now });
    const payload = buildMessageEventBody("evt-invalid-signature");
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: buildHeaders(rawBody, false),
      payload: rawBody,
    });

    const counts = await getIngressCounts(db);

    expect(response.statusCode).toBe(401);
    expect(counts).toEqual({ inbox: 0, jobs: 0, outbox: 0 });

    await app.close();
  });
});
