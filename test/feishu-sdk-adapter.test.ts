import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config";
import {
  type NormalizedFeishuMessageEvent,
  createFeishuSdkWebhookHandler,
} from "../src/modules/feishu";

type DispatcherHandler = (data: unknown) => Promise<unknown> | unknown;

vi.mock("@larksuiteoapi/node-sdk", () => {
  class EventDispatcher {
    private handlers: Record<string, DispatcherHandler> = {};

    register(handlers: Record<string, DispatcherHandler>) {
      this.handlers = handlers;
      return this;
    }

    async invoke(payload: Record<string, unknown>) {
      const eventType = String(payload.event_type ?? "im.message.receive_v1");
      const handler = this.handlers[eventType];

      if (!handler) {
        return { status: "ignored" };
      }

      return handler(payload);
    }
  }

  return {
    EventDispatcher,
    AppType: { SelfBuild: "SelfBuild" },
    Domain: { Feishu: "Feishu" },
    Client: class {},
  };
});

const fixedNow = new Date("2026-03-11T00:00:00.000Z");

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

async function createSdkApp(options: {
  ingest?: (
    event: NormalizedFeishuMessageEvent,
  ) => Promise<{ kind: "accepted" | "duplicate" }>;
}) {
  const app = Fastify();
  app.post(
    "/feishu/events",
    createFeishuSdkWebhookHandler({
      config: baseConfig,
      ingest: options.ingest ?? (async () => ({ kind: "accepted" })),
      now: () => fixedNow,
    }),
  );
  return app;
}

function createSdkPayload(overrides?: Record<string, unknown>) {
  return {
    event_type: "im.message.receive_v1",
    message: {
      chat_id: "oc_123",
      chat_type: "p2p",
      message_id: "om_123",
      message_type: "text",
      content: JSON.stringify({ text: "hello" }),
    },
    sender: {
      sender_id: {
        open_id: "ou_123",
      },
    },
    header: {
      event_id: "evt_123",
      create_time: "not-a-number",
    },
    ...overrides,
  };
}

describe("feishu sdk adapter", () => {
  it("normalizes with payload IDs only and keeps now() for timestamp fallback", async () => {
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createSdkApp({ ingest });

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      payload: createSdkPayload(),
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "accepted" });
    expect(ingest).toHaveBeenCalledTimes(1);
    expect(ingest).toHaveBeenCalledWith(
      expect.objectContaining({
        correlationId: "sdk-om_123",
        eventDedupeKey: "evt_123",
        feishuEventId: "evt_123",
        eventTimestamp: fixedNow,
      }),
    );

    await app.close();
  });

  it("ignores SDK events missing message_id", async () => {
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createSdkApp({ ingest });

    const payload = createSdkPayload({
      message: {
        chat_id: "oc_123",
        chat_type: "p2p",
        message_type: "text",
        content: JSON.stringify({ text: "hello" }),
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();

    await app.close();
  });

  it("ignores SDK events missing event_id", async () => {
    const ingest = vi.fn(async () => ({ kind: "accepted" as const }));
    const app = await createSdkApp({ ingest });

    const payload = createSdkPayload({
      header: {
        create_time: String(fixedNow.getTime()),
      },
    });

    const response = await app.inject({
      method: "POST",
      url: "/feishu/events",
      payload,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ignored" });
    expect(ingest).not.toHaveBeenCalled();

    await app.close();
  });
});
