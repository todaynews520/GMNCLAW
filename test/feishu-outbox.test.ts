import { describe, expect, it, vi } from "vitest";

import type { AppConfig } from "../src/config";
import {
  FeishuClient,
  FeishuHttpError,
  type FeishuTransport,
  TenantAccessTokenCache,
} from "../src/modules/feishu";
import {
  type OutboxRecord,
  type OutboxStore,
  sendOutboxMessage,
} from "../src/modules/jobs";

const baseConfig: AppConfig = {
  feishuMode: "long_connection",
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
  feishuEncryptKey: "encrypt-key",
};

class InMemoryOutboxStore implements OutboxStore {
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
    this.record.attemptCount += 1;
  }

  async scheduleRetry(_messageId: string, retryAt: Date, error: string) {
    this.record.status = "pending";
    this.record.attemptCount += 1;
    this.record.lastError = error;
    this.record.availableAt = retryAt;
  }

  async markFailed(_messageId: string, error: string) {
    this.record.status = "failed";
    this.record.attemptCount += 1;
    this.record.lastError = error;
  }

  async appendAudit(
    _messageId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ) {
    this.audits.push({ eventName, payload });
  }
}

type MutableOutboxRecord = OutboxRecord & {
  availableAt?: Date;
  lastError?: string;
};

function createOutboxRecord(
  overrides: Partial<MutableOutboxRecord> = {},
): MutableOutboxRecord {
  return {
    id: "outbox-1",
    conversationId: "chat-1",
    kind: "final_reply",
    status: "pending",
    idempotencyKey: "final-reply:chat-1:turn-1",
    recipientOpenId: "ou_123",
    messageText: "final answer",
    attemptCount: 0,
    maxAttempts: 10,
    deliveredMessageId: null,
    payload: {},
    ...overrides,
  };
}

describe("feishu outbox sender", () => {
  it("reuses cached tenant token across multiple sends", async () => {
    const transport: FeishuTransport = {
      fetchTenantAccessToken: vi.fn(async () => ({
        tenant_access_token: "tenant-token",
        expire: 7200,
      })),
      sendPrivateTextMessage: vi.fn(async () => ({
        message_id: crypto.randomUUID(),
      })),
    };
    const cache = new TenantAccessTokenCache(
      baseConfig,
      transport,
      () => 1_000,
    );
    const client = new FeishuClient(cache, transport);

    await client.sendPrivateTextMessage({
      openId: "ou_1",
      text: "hello",
      requestId: "req-1",
    });
    await client.sendPrivateTextMessage({
      openId: "ou_2",
      text: "world",
      requestId: "req-2",
    });

    expect(transport.fetchTenantAccessToken).toHaveBeenCalledTimes(1);
    expect(transport.sendPrivateTextMessage).toHaveBeenCalledTimes(2);
  });

  it("schedules retry on 429 and later avoids duplicate visible sends after success", async () => {
    const transport: FeishuTransport = {
      fetchTenantAccessToken: vi.fn(async () => ({
        tenant_access_token: "tenant-token",
        expire: 7200,
      })),
      sendPrivateTextMessage: vi
        .fn<FeishuTransport["sendPrivateTextMessage"]>()
        .mockRejectedValueOnce(new FeishuHttpError("rate limited", 429))
        .mockResolvedValueOnce({ message_id: "om_sent_1" }),
    };
    const client = new FeishuClient(
      new TenantAccessTokenCache(baseConfig, transport, () => 1_000),
      transport,
    );
    const record = createOutboxRecord();
    const store = new InMemoryOutboxStore(record);
    const now = vi
      .fn<() => Date>()
      .mockReturnValueOnce(new Date("2026-03-10T00:00:00.000Z"))
      .mockReturnValueOnce(new Date("2026-03-10T00:00:05.000Z"));

    const firstResult = await sendOutboxMessage({
      store,
      client,
      messageId: record.id,
      now,
    });

    expect(firstResult.kind).toBe("retry_scheduled");
    expect(record.status).toBe("pending");
    expect(record.attemptCount).toBe(0);

    const secondResult = await sendOutboxMessage({
      store,
      client,
      messageId: record.id,
      now,
    });

    expect(secondResult).toEqual({
      kind: "sent",
      deliveredMessageId: "om_sent_1",
    });
    expect(record.status).toBe("pending");
    expect(record.deliveredMessageId).toBeNull();

    expect(transport.sendPrivateTextMessage).toHaveBeenCalledTimes(2);
  });

  it("marks non-retryable 4xx responses as failed and records audit details", async () => {
    const transport: FeishuTransport = {
      fetchTenantAccessToken: vi.fn(async () => ({
        tenant_access_token: "tenant-token",
        expire: 7200,
      })),
      sendPrivateTextMessage: vi.fn(async () => {
        throw new FeishuHttpError("bad request", 400, { code: 999 });
      }),
    };
    const client = new FeishuClient(
      new TenantAccessTokenCache(baseConfig, transport, () => 1_000),
      transport,
    );
    const record = createOutboxRecord();
    const store = new InMemoryOutboxStore(record);

    const result = await sendOutboxMessage({
      store,
      client,
      messageId: record.id,
      now: () => new Date("2026-03-10T00:00:00.000Z"),
    });

    expect(result.kind).toBe("failed");
    expect(record.status).toBe("pending");
    expect(store.audits.at(-1)?.eventName).toBe("outbox_failed");
  });

  it("uses idempotencyKey as requestId for outbound identity across repeats", async () => {
    const transport: FeishuTransport = {
      fetchTenantAccessToken: vi.fn(async () => ({
        tenant_access_token: "tenant-token",
        expire: 7200,
      })),
      sendPrivateTextMessage: vi
        .fn<FeishuTransport["sendPrivateTextMessage"]>()
        .mockResolvedValue({ message_id: "om_sent_1" }),
    };
    const cache = new TenantAccessTokenCache(
      baseConfig,
      transport,
      () => 1_000,
    );
    const client = new FeishuClient(cache, transport);

    const record = createOutboxRecord();
    const store = new InMemoryOutboxStore(record);
    const now = vi
      .fn<() => Date>()
      .mockReturnValue(new Date("2026-03-10T00:00:00.000Z"));

    // First attempt
    await sendOutboxMessage({ store, client, messageId: record.id, now });
    // Second attempt with the same final_reply
    await sendOutboxMessage({ store, client, messageId: record.id, now });

    // Both attempts should use the same outbound request identity
    expect(
      (transport.sendPrivateTextMessage as vi.Mock).mock.calls.length,
    ).toBe(2);
    const firstCall = (transport.sendPrivateTextMessage as vi.Mock).mock
      .calls[0][0];
    const secondCall = (transport.sendPrivateTextMessage as vi.Mock).mock
      .calls[1][0];
    expect(firstCall.requestId).toBe(record.idempotencyKey);
    expect(secondCall.requestId).toBe(record.idempotencyKey);
  });

  it("returns already_sent once deliveredMessageId exists and does not call transport again", async () => {
    const transport: FeishuTransport = {
      fetchTenantAccessToken: vi.fn(async () => ({
        tenant_access_token: "tenant-token",
        expire: 7200,
      })),
      sendPrivateTextMessage: vi
        .fn<FeishuTransport["sendPrivateTextMessage"]>()
        .mockResolvedValue({ message_id: "om_sent_1" }),
    };
    const cache = new TenantAccessTokenCache(
      baseConfig,
      transport,
      () => 1_000,
    );
    const client = new FeishuClient(cache, transport);

    const record = createOutboxRecord();
    const store = new InMemoryOutboxStore(record);
    const now = vi
      .fn<() => Date>()
      .mockReturnValue(new Date("2026-03-10T00:00:00.000Z"));

    const firstResult = await sendOutboxMessage({
      store,
      client,
      messageId: record.id,
      now,
    });

    // Simulate that the message was delivered by updating the store
    await store.markSent(
      record.id,
      firstResult.deliveredMessageId ?? "om_sent_1",
      new Date(),
    );

    const secondResult = await sendOutboxMessage({
      store,
      client,
      messageId: record.id,
      now,
    });

    expect(secondResult).toEqual({ kind: "already_sent" });
    // Ensure transport was only used once total
    expect(transport.sendPrivateTextMessage).toHaveBeenCalledTimes(1);
  });
});
