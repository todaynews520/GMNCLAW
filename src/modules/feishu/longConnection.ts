import * as lark from "@larksuiteoapi/node-sdk";

import type { AppConfig } from "../../config";
import type {
  FeishuIngressResult,
  NormalizedFeishuMessageEvent,
} from "./webhook";

type LoggerLike = {
  info(payload: object, message?: string): void;
  warn(payload: object, message?: string): void;
  error(payload: object, message?: string): void;
};

type LongConnectionOptions = {
  config: AppConfig;
  ingest: (
    event: NormalizedFeishuMessageEvent,
  ) => Promise<
    Extract<FeishuIngressResult, { kind: "accepted" | "duplicate" }>
  >;
  logger: LoggerLike;
  now?: () => Date;
  onStateChange?: (
    state: "connecting" | "connected" | "disconnected",
    reconnectInfo?: {
      lastConnectTime: number;
      nextConnectTime: number;
    },
  ) => void;
};

export type FeishuLongConnectionRuntime = {
  close(): void;
  getStatus(): {
    state: "connecting" | "connected" | "disconnected";
    reconnectInfo: {
      lastConnectTime: number;
      nextConnectTime: number;
    };
  };
};

type LongConnectionMessageEvent = {
  event_id?: string;
  event_type?: string;
  create_time?: string;
  message?: {
    chat_id?: string;
    chat_type?: string;
    message_id?: string;
    message_type?: string;
    content?: string;
  };
  sender?: {
    sender_id?: {
      open_id?: string;
    };
  };
};

export async function startFeishuLongConnection(
  options: LongConnectionOptions,
): Promise<FeishuLongConnectionRuntime> {
  const now = options.now ?? (() => new Date());
  let currentState: "connecting" | "connected" | "disconnected" = "connecting";
  options.onStateChange?.("connecting");

  const eventDispatcher = new lark.EventDispatcher({}).register({
    "im.message.receive_v1": async (data) => {
      const normalized = normalizeLongConnectionMessageEvent(data, now);

      if (!normalized) {
        return { status: "ignored" };
      }

      const result = await options.ingest(normalized);
      return { status: result.kind };
    },
  });

  const wsClient = new lark.WSClient({
    appId: options.config.feishuAppId,
    appSecret: options.config.feishuAppSecret,
    domain: lark.Domain.Feishu,
    loggerLevel: lark.LoggerLevel.info,
  });

  try {
    await wsClient.start({ eventDispatcher });
  } catch (error) {
    currentState = "disconnected";
    options.onStateChange?.("disconnected", wsClient.getReconnectInfo());
    options.logger.error(
      { err: error, mode: "long_connection" },
      "feishu_long_connection_start_failed",
    );
    throw error;
  }

  currentState = "connected";
  options.onStateChange?.("connected", wsClient.getReconnectInfo());

  options.logger.info(
    { mode: "long_connection", eventType: "im.message.receive_v1" },
    "feishu_long_connection_started",
  );

  return {
    close() {
      wsClient.close({ force: true });
      currentState = "disconnected";
      options.onStateChange?.("disconnected", wsClient.getReconnectInfo());
      options.logger.info({}, "feishu_long_connection_closed");
    },
    getStatus() {
      return {
        state: currentState,
        reconnectInfo: wsClient.getReconnectInfo(),
      };
    },
  };
}

function normalizeLongConnectionMessageEvent(
  raw: unknown,
  now: () => Date,
): NormalizedFeishuMessageEvent | null {
  if (!isObject(raw)) {
    return null;
  }

  const data = raw as LongConnectionMessageEvent;
  const message = data.message;
  const sender = data.sender;

  if (!message || !sender?.sender_id?.open_id) {
    return null;
  }

  if (message.chat_type !== "p2p" || message.message_type !== "text") {
    return null;
  }

  if (!message.chat_id || !message.message_id) {
    return null;
  }

  const messageText = extractMessageText(message.content);
  if (messageText.trim().length === 0) {
    return null;
  }

  const eventTimestamp = parseCreateTime(data.create_time, now);
  const feishuEventId = data.event_id ?? message.message_id;

  return {
    correlationId: `lark-ws-${message.message_id}`,
    conversationId: message.chat_id,
    senderOpenId: sender.sender_id.open_id,
    messageId: message.message_id,
    messageText,
    eventDedupeKey: feishuEventId,
    feishuEventId,
    feishuEventType: data.event_type ?? "im.message.receive_v1",
    eventTimestamp,
    payload: raw as Record<string, unknown>,
  };
}

function parseCreateTime(createTime: string | undefined, now: () => Date) {
  if (!createTime) {
    return now();
  }

  const value = Number(createTime);
  if (!Number.isFinite(value)) {
    return now();
  }

  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return now();
  }

  return parsed;
}

function extractMessageText(content: string | undefined) {
  if (!content || content.length === 0) {
    return "";
  }

  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed.text === "string" ? parsed.text : content;
  } catch {
    return content;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
