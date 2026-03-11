import * as lark from "@larksuiteoapi/node-sdk";
import type { FastifyReply, FastifyRequest } from "fastify";

import type { AppConfig } from "../../config";
import type {
  FeishuIngressResult,
  NormalizedFeishuMessageEvent,
} from "./webhook";

export type FeishuSdkWebhookHandlerOptions = {
  config: AppConfig;
  ingest: (
    event: NormalizedFeishuMessageEvent,
  ) => Promise<
    Extract<FeishuIngressResult, { kind: "accepted" | "duplicate" }>
  >;
  now?: () => Date;
};

export function createFeishuSdkWebhookHandler(
  options: FeishuSdkWebhookHandlerOptions,
) {
  const now = options.now ?? (() => new Date());

  // 使用飞书 SDK 的 EventDispatcher 处理事件
  const eventDispatcher = new lark.EventDispatcher({
    // 如果有加密密钥，传入进行自动解密
    encryptKey: options.config.feishuEncryptKey,
  }).register({
    // 监听消息接收事件
    "im.message.receive_v1": async (data) => {
      try {
        // 从 SDK 事件数据中提取字段
        const eventData = data as {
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
          header?: {
            event_id?: string;
            create_time?: string;
          };
        };

        const message = eventData.message;
        const sender = eventData.sender;
        const header = eventData.header;

        // 验证必要字段
        if (!message?.chat_id || !sender?.sender_id?.open_id) {
          return { status: "ignored" };
        }

        // 只处理私聊文本消息
        if (message.chat_type !== "p2p") {
          return { status: "ignored" };
        }

        if (message.message_type !== "text") {
          return { status: "ignored" };
        }

        // 解析消息内容
        const contentText = message.content ?? "{}";
        let messageText = "";
        try {
          const content = JSON.parse(contentText) as { text?: string };
          messageText = content.text ?? "";
        } catch {
          messageText = contentText;
        }

        if (messageText.trim().length === 0) {
          return { status: "ignored" };
        }

        if (!message.message_id || !header?.event_id) {
          return { status: "ignored" };
        }

        const fallbackNow = now();
        const createTimeMs = header?.create_time
          ? Number(header.create_time)
          : Number.NaN;
        const eventTimestamp = Number.isFinite(createTimeMs)
          ? new Date(createTimeMs)
          : fallbackNow;

        // 构造内部事件格式
        const normalizedEvent: NormalizedFeishuMessageEvent = {
          correlationId: `sdk-${message.message_id}`,
          conversationId: message.chat_id,
          senderOpenId: sender.sender_id.open_id,
          messageId: message.message_id,
          messageText,
          eventDedupeKey: header.event_id,
          feishuEventId: header.event_id,
          feishuEventType: "im.message.receive_v1",
          eventTimestamp,
          payload: data as unknown as Record<string, unknown>,
        };

        // 调用 ingest 处理
        const result = await options.ingest(normalizedEvent);
        return { status: result.kind };
      } catch (error) {
        return { status: "error", error: String(error) };
      }
    },
  });

  // 返回 Fastify 处理函数
  return async function feishuSdkWebhookHandler(
    request: FastifyRequest,
    reply: FastifyReply,
  ) {
    try {
      const body = request.body as Record<string, unknown>;

      // url_verification 快速返回 (1秒内必须返回)
      if (body.type === "url_verification") {
        return reply.send({ challenge: body.challenge });
      }

      // 按照 SDK README 推荐的方式组装参数
      // Object.assign(Object.create({ headers }), body)
      const assigned = Object.assign(
        Object.create({ headers: request.headers }),
        body,
      );

      // 调用 EventDispatcher 处理请求
      const result = await eventDispatcher.invoke(assigned);

      // 返回结果
      return reply.send(result ?? { status: "ok" });
    } catch (error) {
      return reply.code(500).send({ error: "Internal server error" });
    }
  };
}

// 创建飞书 SDK 客户端
export function createFeishuSdkClient(config: AppConfig) {
  return new lark.Client({
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    appType: lark.AppType.SelfBuild,
    domain: lark.Domain.Feishu,
  });
}

// 使用 SDK 发送私聊消息
export async function sendPrivateTextMessageWithSdk(
  client: lark.Client,
  openId: string,
  text: string,
  _requestId: string,
): Promise<{ message_id: string }> {
  const res = await client.im.message.create({
    params: {
      receive_id_type: "open_id",
    },
    data: {
      receive_id: openId,
      content: JSON.stringify({ text }),
      msg_type: "text",
    },
  });

  if (res.code !== 0) {
    throw new Error(`Failed to send message: ${res.msg}`);
  }

  return {
    message_id: res.data?.message_id ?? "",
  };
}

// 使用 SDK 创建文档
export async function createDocumentWithSdk(
  client: lark.Client,
  parentToken: string,
  title: string,
): Promise<{ document_id: string; url: string }> {
  // 创建文档
  const res = await client.docx.document.create({
    data: {
      folder_token: parentToken,
      title,
    },
  });

  if (res.code !== 0) {
    throw new Error(`Failed to create document: ${res.msg}`);
  }

  const documentId = res.data?.document?.document_id ?? "";

  return {
    document_id: documentId,
    url: `https://open.feishu.cn/open-apis/docx/v1/documents/${documentId}`,
  };
}
