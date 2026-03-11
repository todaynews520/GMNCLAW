import { createHash } from "node:crypto";

import { AESCipher } from "@larksuiteoapi/node-sdk";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { AppConfig } from "../../config";

export const FEISHU_SIGNATURE_WINDOW_MS = 5 * 60 * 1000;
export const PROCESSING_ACK_TEXT = "处理中，我整理一下，稍后回复你。";

export type FeishuEventHeaders = {
  timestamp?: string;
  nonce?: string;
  signature?: string;
};

export type NormalizedFeishuMessageEvent = {
  correlationId: string;
  conversationId: string;
  senderOpenId: string;
  messageId?: string;
  messageText: string;
  eventDedupeKey: string;
  feishuEventId: string;
  feishuEventType: string;
  eventTimestamp: Date;
  payload: Record<string, unknown>;
};

export type FeishuIngressResult =
  | { kind: "challenge"; challenge: string }
  | { kind: "accepted" }
  | { kind: "duplicate" };

export type FeishuWebhookHandlerOptions = {
  config: AppConfig;
  ingest: (
    event: NormalizedFeishuMessageEvent,
  ) => Promise<
    Extract<FeishuIngressResult, { kind: "accepted" | "duplicate" }>
  >;
  now?: () => Date;
  signatureWindowMs?: number;
};

class UnsupportedFeishuEventError extends Error {}

function getFeishuSignatureSecret(config: AppConfig) {
  return config.feishuEncryptKey ?? config.feishuAppSecret;
}

type FeishuEventEnvelope = Record<string, unknown> & {
  type?: string;
  challenge?: string;
  token?: string;
  schema?: string;
  header?: Record<string, unknown>;
  event?: Record<string, unknown>;
};

export function extractFeishuHeaders(
  headers: FastifyRequest["headers"],
): FeishuEventHeaders {
  return {
    timestamp: asHeaderString(headers["x-lark-request-timestamp"]),
    nonce: asHeaderString(headers["x-lark-request-nonce"]),
    signature: asHeaderString(headers["x-lark-signature"]),
  };
}

function asHeaderString(
  value: string | string[] | undefined,
): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }

  return value;
}

export function isTimestampFresh(
  timestamp: string | undefined,
  now: Date,
  windowMs = FEISHU_SIGNATURE_WINDOW_MS,
): boolean {
  if (!timestamp) {
    return false;
  }

  const numericTimestamp = Number(timestamp);

  if (!Number.isFinite(numericTimestamp)) {
    return false;
  }

  const requestTime = numericTimestamp * 1000;
  return Math.abs(now.getTime() - requestTime) <= windowMs;
}

export function computeFeishuSignature(params: {
  rawBody: string;
  timestamp: string;
  nonce: string;
  encryptKey: string;
}): string {
  return createHash("sha256")
    .update(
      `${params.timestamp}${params.nonce}${params.encryptKey}${params.rawBody}`,
    )
    .digest("hex");
}

export function verifyFeishuSignature(params: {
  rawBody: string;
  headers: FeishuEventHeaders;
  secret: string;
}): boolean {
  if (
    !params.headers.timestamp ||
    !params.headers.nonce ||
    !params.headers.signature
  ) {
    return false;
  }

  return (
    computeFeishuSignature({
      rawBody: params.rawBody,
      timestamp: params.headers.timestamp,
      nonce: params.headers.nonce,
      encryptKey: params.secret,
    }) === params.headers.signature
  );
}

export function parseFeishuEnvelope(params: {
  body: Record<string, unknown>;
  encryptKey?: string;
}): FeishuEventEnvelope {
  if (typeof params.body.encrypt === "string") {
    if (!params.encryptKey) {
      throw new Error(
        "Encrypted Feishu payload received without FEISHU_ENCRYPT_KEY.",
      );
    }

    const decrypted = new AESCipher(params.encryptKey).decrypt(
      params.body.encrypt,
    );
    return JSON.parse(decrypted) as FeishuEventEnvelope;
  }

  return params.body as FeishuEventEnvelope;
}

export function extractVerificationToken(
  payload: FeishuEventEnvelope,
): string | undefined {
  const directToken = payload.token;

  if (typeof directToken === "string" && directToken.length > 0) {
    return directToken;
  }

  const headerToken = payload.header?.token;
  if (typeof headerToken === "string" && headerToken.length > 0) {
    return headerToken;
  }

  return undefined;
}

export function normalizeFeishuMessageEvent(
  payload: FeishuEventEnvelope,
  correlationId: string,
): NormalizedFeishuMessageEvent {
  const header = payload.header ?? {};
  const event = payload.event ?? {};
  const message = asObject(event.message);
  const sender = asObject(event.sender);
  const senderId = asObject(sender.sender_id);
  const messageText = extractMessageText(message);
  const chatType = message.chat_type;
  const messageType = message.message_type;

  if (chatType !== "p2p") {
    throw new UnsupportedFeishuEventError("Unsupported chat type.");
  }

  if (messageType !== "text") {
    throw new UnsupportedFeishuEventError("Unsupported message type.");
  }

  if (messageText.trim().length === 0) {
    throw new Error("Missing message text.");
  }

  const feishuEventType = asRequiredString(
    header.event_type ?? payload.type,
    "event type",
  );
  const feishuEventId = asRequiredString(
    header.event_id ?? payload.uuid ?? message.message_id,
    "event id",
  );
  const conversationId = asRequiredString(message.chat_id, "conversation id");
  const senderOpenId = asRequiredString(senderId.open_id, "sender open id");

  const rawEventTimestamp = header.create_time;
  const eventTimestamp =
    typeof rawEventTimestamp === "string" ||
    typeof rawEventTimestamp === "number"
      ? new Date(Number(rawEventTimestamp))
      : new Date();

  if (Number.isNaN(eventTimestamp.getTime())) {
    throw new Error("Invalid event timestamp.");
  }

  return {
    correlationId,
    conversationId,
    senderOpenId,
    messageId:
      typeof message.message_id === "string" ? message.message_id : undefined,
    messageText,
    eventDedupeKey: feishuEventId,
    feishuEventId,
    feishuEventType,
    eventTimestamp,
    payload,
  };
}

export function createFeishuWebhookHandler(
  options: FeishuWebhookHandlerOptions,
) {
  const now = options.now ?? (() => new Date());
  const signatureWindowMs =
    options.signatureWindowMs ?? FEISHU_SIGNATURE_WINDOW_MS;

  return async function feishuWebhookHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    const requestBody = asObject(request.body);
    const headers = extractFeishuHeaders(request.headers);

    if (!isTimestampFresh(headers.timestamp, now(), signatureWindowMs)) {
      return reply.code(401).send({ error: "stale_or_missing_timestamp" });
    }

    const rawBody =
      request.rawBody ??
      JSON.stringify(requestBody satisfies Record<string, unknown>);

    if (
      !verifyFeishuSignature({
        rawBody,
        headers,
        secret: getFeishuSignatureSecret(options.config),
      })
    ) {
      return reply.code(401).send({ error: "invalid_signature" });
    }

    let payload: FeishuEventEnvelope;

    try {
      payload = parseFeishuEnvelope({
        body: requestBody,
        encryptKey: options.config.feishuEncryptKey,
      });
    } catch {
      return reply.code(400).send({ error: "decrypt_failed" });
    }

    const verificationToken = options.config.feishuVerificationToken;
    if (extractVerificationToken(payload) !== verificationToken) {
      return reply.code(401).send({ error: "invalid_verification_token" });
    }

    if (payload.type === "url_verification") {
      return reply.code(200).send({ challenge: payload.challenge });
    }

    let normalizedEvent: NormalizedFeishuMessageEvent;

    try {
      normalizedEvent = normalizeFeishuMessageEvent(payload, request.id);
    } catch (error) {
      if (error instanceof UnsupportedFeishuEventError) {
        return reply.code(200).send({ status: "ignored" });
      }

      return reply.code(400).send({
        error: "invalid_event_payload",
        message:
          error instanceof Error
            ? error.message
            : "Unknown Feishu payload error.",
      });
    }

    const result = await options.ingest(normalizedEvent);
    return reply.code(200).send({ status: result.kind });
  };
}

function asObject(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  return {};
}

function asRequiredString(value: unknown, fieldName: string): string {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }

  throw new Error(`Missing ${fieldName}.`);
}

function extractMessageText(message: Record<string, unknown>) {
  const rawContent = message.content;

  if (typeof rawContent !== "string" || rawContent.length === 0) {
    return "";
  }

  try {
    const parsed = JSON.parse(rawContent) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text : rawContent;
  } catch {
    return rawContent;
  }
}
