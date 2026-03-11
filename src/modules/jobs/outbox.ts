import { createHash } from "node:crypto";
import { eq, sql } from "drizzle-orm";

import type { AppDatabase } from "../../db";
import { auditEvents, outboxMessages } from "../../db";
import { type FeishuClient, FeishuHttpError } from "../feishu/client";

const RETRYABLE_STATUS_CODES = new Set([429, 500, 502, 503, 504]);

export type OutboxRecord = {
  id: string;
  conversationId: string;
  kind:
    | "processing_ack"
    | "final_reply"
    | "failure_reply"
    | "docs_publish_notice";
  status: "pending" | "leased" | "sent" | "failed" | "cancelled";
  idempotencyKey: string;
  recipientOpenId: string;
  messageText: string;
  attemptCount: number;
  maxAttempts: number;
  deliveredMessageId: string | null;
  payload: Record<string, unknown>;
};

export type OutboxStore = {
  getMessage(messageId: string): Promise<OutboxRecord | null>;
  markSent(
    messageId: string,
    deliveredMessageId: string,
    now: Date,
  ): Promise<void>;
  scheduleRetry(messageId: string, retryAt: Date, error: string): Promise<void>;
  markFailed(messageId: string, error: string): Promise<void>;
  appendAudit(
    messageId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
};

export async function enqueuePrivateTextOutboxMessage(params: {
  db: AppDatabase;
  openId: string;
  text: string;
  conversationId?: string;
  kind?:
    | "processing_ack"
    | "final_reply"
    | "failure_reply"
    | "docs_publish_notice";
  idempotencyKey?: string;
  correlationId?: string;
}) {
  const kind = params.kind ?? "final_reply";
  const conversationId = params.conversationId ?? `manual:${params.openId}`;
  const idempotencyKey =
    params.idempotencyKey ??
    `manual:${kind}:${params.openId}:${createHash("sha1")
      .update(params.text)
      .digest("hex")}`;

  const [message] = await params.db
    .insert(outboxMessages)
    .values({
      conversationId,
      kind,
      status: "pending",
      idempotencyKey,
      recipientOpenId: params.openId,
      messageText: params.text,
      payload: {
        source: "mcp",
        correlationId: params.correlationId,
      },
    })
    .returning({
      id: outboxMessages.id,
      idempotencyKey: outboxMessages.idempotencyKey,
    });

  return message;
}

export function getRetryDelayMs(attemptCount: number) {
  return Math.min(5_000 * 2 ** attemptCount, 10 * 60_000);
}

export function shouldRetryFeishuError(error: unknown) {
  return (
    error instanceof FeishuHttpError && RETRYABLE_STATUS_CODES.has(error.status)
  );
}

export async function sendOutboxMessage(params: {
  store: OutboxStore;
  client: Pick<FeishuClient, "sendPrivateTextMessage">;
  messageId: string;
  now?: () => Date;
}) {
  const now = params.now ?? (() => new Date());
  const message = await params.store.getMessage(params.messageId);

  if (!message) {
    return { kind: "missing" as const };
  }

  if (message.status === "sent" || message.deliveredMessageId) {
    return { kind: "already_sent" as const };
  }

  try {
    const result = await params.client.sendPrivateTextMessage({
      openId: message.recipientOpenId,
      text: message.messageText,
      requestId: message.idempotencyKey,
    });

    await params.store.appendAudit(message.id, "outbox_sent", {
      deliveredMessageId: result.message_id,
      requestId: message.idempotencyKey,
      correlationId: message.payload.correlationId,
    });

    return { kind: "sent" as const, deliveredMessageId: result.message_id };
  } catch (error) {
    if (
      shouldRetryFeishuError(error) &&
      message.attemptCount + 1 < message.maxAttempts
    ) {
      const retryAt = new Date(
        now().getTime() + getRetryDelayMs(message.attemptCount),
      );
      const messageText =
        error instanceof Error ? error.message : "Unknown Feishu send error.";

      await params.store.appendAudit(message.id, "outbox_retry_scheduled", {
        retryAt: retryAt.toISOString(),
        reason: messageText,
        correlationId: message.payload.correlationId,
      });

      return { kind: "retry_scheduled" as const, retryAt };
    }

    const messageText =
      error instanceof Error ? error.message : "Unknown Feishu send error.";
    await params.store.appendAudit(message.id, "outbox_failed", {
      reason: messageText,
      correlationId: message.payload.correlationId,
    });

    return { kind: "failed" as const, error: messageText };
  }
}

export class DrizzleOutboxStore implements OutboxStore {
  constructor(private readonly db: AppDatabase) {}

  async getMessage(messageId: string) {
    const rows = await this.db
      .select({
        id: outboxMessages.id,
        conversationId: outboxMessages.conversationId,
        kind: outboxMessages.kind,
        status: outboxMessages.status,
        idempotencyKey: outboxMessages.idempotencyKey,
        recipientOpenId: outboxMessages.recipientOpenId,
        messageText: outboxMessages.messageText,
        attemptCount: outboxMessages.attemptCount,
        maxAttempts: outboxMessages.maxAttempts,
        deliveredMessageId: outboxMessages.deliveredMessageId,
        payload: outboxMessages.payload,
      })
      .from(outboxMessages)
      .where(eq(outboxMessages.id, messageId))
      .limit(1);

    return rows[0] ?? null;
  }

  async markSent(messageId: string, deliveredMessageId: string, now: Date) {
    await this.db
      .update(outboxMessages)
      .set({
        status: "sent",
        deliveredMessageId,
        sentAt: now,
        updatedAt: now,
        attemptCount: sql`${outboxMessages.attemptCount} + 1`,
      })
      .where(eq(outboxMessages.id, messageId));
  }

  async scheduleRetry(messageId: string, retryAt: Date, error: string) {
    await this.db
      .update(outboxMessages)
      .set({
        status: "pending",
        availableAt: retryAt,
        lastError: error,
        updatedAt: retryAt,
        attemptCount: sql`${outboxMessages.attemptCount} + 1`,
      })
      .where(eq(outboxMessages.id, messageId));
  }

  async markFailed(messageId: string, error: string) {
    await this.db
      .update(outboxMessages)
      .set({
        status: "failed",
        lastError: error,
        attemptCount: sql`${outboxMessages.attemptCount} + 1`,
      })
      .where(eq(outboxMessages.id, messageId));
  }

  async appendAudit(
    messageId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ) {
    const message = await this.getMessage(messageId);

    await this.db.insert(auditEvents).values({
      category: "feishu_outbox",
      eventName,
      actorType: "system",
      conversationId: message?.conversationId,
      outboxMessageId: messageId,
      payload,
    });
  }
}
