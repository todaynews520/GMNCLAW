import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config";
import {
  type NormalizedFeishuMessageEvent,
  computeFeishuSignature,
  createFeishuWebhookHandler,
} from "../src/modules/feishu";

const now = new Date("2026-03-10T00:00:00.000Z");
const timestamp = String(Math.floor(now.getTime() / 1000));

const baseConfig: AppConfig = {
  feishuMode: "webhook",
  feishuAppId: "cli_app_id",
  feishuAppSecret: "cli_app_secret",
  feishuVerificationToken: "verification-token",
  appPort: 3000,
  postgresUrl: "postgres://postgres:postgres@127.0.0.1:5432/postgres",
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
  feishuEncryptKey: undefined,
};

function buildMessageEventBody() {
  return {
    schema: "2.0",
    header: {
      event_id: "evt_123",
      event_type: "im.message.receive_v1",
      create_time: String(now.getTime()),
      token: baseConfig.feishuVerificationToken,
    },
    event: {
      message: {
        message_id: "om_123",
        chat_id: "oc_123",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
      sender: {
        sender_id: {
          open_id: "ou_123",
        },
      },
    },
  };
}

function createRequestHeaders(rawBody: string, secret: string) {
  return {
    "content-type": "application/json",
    "x-lark-request-timestamp": timestamp,
    "x-lark-request-nonce": "nonce-123",
    "x-lark-signature": computeFeishuSignature({
      rawBody,
      timestamp,
      nonce: "nonce-123",
      encryptKey: secret,
    }),
  };
}

async function createWebhookApp(options: {
  config?: AppConfig;
  ingest?: (
    event: NormalizedFeishuMessageEvent,
  ) => Promise<{ kind: "accepted" | "duplicate" }>;
}) {
  const app = Fastify();
  app.post(
    "/feishu/events",
    createFeishuWebhookHandler({
      config: options.config ?? baseConfig,
      ingest: options.ingest ?? (async () => ({ kind: "accepted" })),
      now: () => now,
    }),
  );
  return app;
}

describe("feishu webhook handler", () => {
  it("returns challenge for url_verification requests", async () => {
    const app = await createWebhookApp({});
    const payload = {
      type: "url_verification",
      token: baseConfig.feishuVerificationToken,
      challenge: "challenge-token",
    };
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: createRequestHeaders(rawBody, baseConfig.feishuAppSecret),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ challenge: "challenge-token" });
    await app.close();
  });

  it("rejects invalid verification token without calling ingest", async () => {
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createWebhookApp({ ingest });
    const payload = {
      type: "url_verification",
      token: "wrong-token",
      challenge: "challenge-token",
    };
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: createRequestHeaders(rawBody, baseConfig.feishuAppSecret),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(401);
    expect(ingest).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects invalid signature without side effects", async () => {
    const config = { ...baseConfig, feishuEncryptKey: "encrypt-key" };
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createWebhookApp({ config, ingest });
    const payload = buildMessageEventBody();

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: {
        "content-type": "application/json",
        "x-lark-request-timestamp": timestamp,
        "x-lark-request-nonce": "nonce-123",
        "x-lark-signature": "bad-signature",
      },
      payload,
    });

    expect(response.statusCode).toBe(401);
    expect(ingest).not.toHaveBeenCalled();
    await app.close();
  });

  it("rejects stale timestamps before processing", async () => {
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createWebhookApp({ ingest });
    const payload = {
      type: "url_verification",
      token: baseConfig.feishuVerificationToken,
      challenge: "challenge-token",
    };
    const staleTimestamp = String(
      Math.floor(new Date("2026-03-09T23:40:00.000Z").getTime() / 1000),
    );
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: {
        ...createRequestHeaders(rawBody, baseConfig.feishuAppSecret),
        "x-lark-request-timestamp": staleTimestamp,
      },
      payload: rawBody,
    });

    expect(response.statusCode).toBe(401);
    expect(ingest).not.toHaveBeenCalled();
    await app.close();
  });

  it("returns decrypt failure when encrypted payload cannot be decrypted", async () => {
    const config = { ...baseConfig, feishuEncryptKey: "encrypt-key" };
    const encryptKey = config.feishuEncryptKey ?? "encrypt-key";
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createWebhookApp({ config, ingest });
    const rawBody = JSON.stringify({ encrypt: "invalid-base64" });

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: createRequestHeaders(rawBody, encryptKey),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(400);
    expect(ingest).not.toHaveBeenCalled();
    await app.close();
  });

  it("accepts valid message events and returns accepted status", async () => {
    const config = { ...baseConfig, feishuEncryptKey: "encrypt-key" };
    const encryptKey = config.feishuEncryptKey ?? "encrypt-key";
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createWebhookApp({ config, ingest });
    const payload = buildMessageEventBody();
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: createRequestHeaders(rawBody, encryptKey),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "accepted" });
    expect(ingest).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("returns duplicate status for repeated callbacks without retrying ingest logic externally", async () => {
    const config = { ...baseConfig, feishuEncryptKey: "encrypt-key" };
    const encryptKey = config.feishuEncryptKey ?? "encrypt-key";
    const ingest = vi.fn(async () => ({ kind: "duplicate" as const }));
    const app = await createWebhookApp({ config, ingest });
    const payload = buildMessageEventBody();
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: createRequestHeaders(rawBody, encryptKey),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "duplicate" });
    expect(ingest).toHaveBeenCalledTimes(1);
    await app.close();
  });

  it("ignores unsupported non-text/group events with 200 and no side effects", async () => {
    const config = { ...baseConfig, feishuEncryptKey: "encrypt-key" };
    const encryptKey = config.feishuEncryptKey ?? "encrypt-key";
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createWebhookApp({ config, ingest });
    const payload = {
      ...buildMessageEventBody(),
      event: {
        ...buildMessageEventBody().event,
        message: {
          ...buildMessageEventBody().event.message,
          message_type: "image",
          chat_type: "group",
          content: JSON.stringify({ image_key: "img-1" }),
        },
      },
    };
    const rawBody = JSON.stringify(payload);

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      headers: createRequestHeaders(rawBody, encryptKey),
      payload: rawBody,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();
    await app.close();
  });
});
