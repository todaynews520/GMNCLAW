import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { and, desc, eq, ilike, isNull, or } from "drizzle-orm";
import Fastify from "fastify";
import { z } from "zod";

import type { AppConfig } from "../../config";
import type { AppDatabase } from "../../db";
import {
  auditEvents,
  conversationTurns,
  memoryP1DailySummaries,
  memoryP2Facts,
  memoryP3Profiles,
} from "../../db";
import { enqueuePrivateTextOutboxMessage } from "../jobs";

export type McpDataProvider = {
  enqueuePrivateText(
    openId: string,
    text: string,
    idempotencyKey?: string,
    correlationId?: string,
  ): Promise<{
    messageId: string;
    idempotencyKey: string;
  }>;
  searchFacts(
    query: string,
    conversationId?: string,
    correlationId?: string,
  ): Promise<
    Array<{
      conversationId: string;
      factKey: string;
      factValue: string;
    }>
  >;
  getConversationSnapshot(
    conversationId: string,
    correlationId?: string,
  ): Promise<{
    conversationId: string;
    currentProfile: string | null;
    facts: Array<{ factKey: string; factValue: string }>;
    recentTurns: Array<{ role: string; content: string }>;
  }>;
  getDailySummary(
    conversationId: string,
    date: string,
    correlationId?: string,
  ): Promise<{
    conversationId: string;
    summaryDate: string;
    summaryText: string;
  } | null>;
};

export class DrizzleMcpDataProvider implements McpDataProvider {
  constructor(private readonly db: AppDatabase) {}

  async enqueuePrivateText(
    openId: string,
    text: string,
    idempotencyKey?: string,
    correlationId?: string,
  ) {
    const message = await enqueuePrivateTextOutboxMessage({
      db: this.db,
      openId,
      text,
      conversationId: `manual:${openId}`,
      kind: "final_reply",
      idempotencyKey,
      correlationId,
    });

    await this.db.insert(auditEvents).values({
      category: "mcp",
      eventName: "tool_feishu_send_private_text",
      actorType: "system",
      conversationId: `manual:${openId}`,
      outboxMessageId: message.id,
      payload: {
        correlationId,
        openId,
        idempotencyKey: message.idempotencyKey,
      },
    });

    return {
      messageId: message.id,
      idempotencyKey: message.idempotencyKey,
    };
  }

  async searchFacts(
    query: string,
    conversationId?: string,
    correlationId?: string,
  ) {
    const results = await this.db
      .select({
        conversationId: memoryP2Facts.conversationId,
        factKey: memoryP2Facts.factKey,
        factValue: memoryP2Facts.factValue,
      })
      .from(memoryP2Facts)
      .where(
        and(
          conversationId
            ? eq(memoryP2Facts.conversationId, conversationId)
            : undefined,
          eq(memoryP2Facts.status, "active"),
          isNull(memoryP2Facts.supersededAt),
          isNull(memoryP2Facts.deletedAt),
          or(
            ilike(memoryP2Facts.factKey, `%${query}%`),
            ilike(memoryP2Facts.factValue, `%${query}%`),
          ),
        ),
      )
      .orderBy(desc(memoryP2Facts.updatedAt));

    await this.db.insert(auditEvents).values({
      category: "mcp",
      eventName: "tool_memory_search_facts",
      actorType: "system",
      conversationId,
      payload: { correlationId, query, resultCount: results.length },
    });

    return results;
  }

  async getConversationSnapshot(
    conversationId: string,
    correlationId?: string,
  ) {
    const [profile] = await this.db
      .select({ profileText: memoryP3Profiles.profileText })
      .from(memoryP3Profiles)
      .where(
        and(
          eq(memoryP3Profiles.conversationId, conversationId),
          eq(memoryP3Profiles.isCurrent, true),
        ),
      )
      .limit(1);
    const facts = await this.db
      .select({
        factKey: memoryP2Facts.factKey,
        factValue: memoryP2Facts.factValue,
      })
      .from(memoryP2Facts)
      .where(
        and(
          eq(memoryP2Facts.conversationId, conversationId),
          eq(memoryP2Facts.status, "active"),
          isNull(memoryP2Facts.supersededAt),
          isNull(memoryP2Facts.deletedAt),
        ),
      )
      .orderBy(desc(memoryP2Facts.updatedAt));
    const recentTurns = await this.db
      .select({
        role: conversationTurns.role,
        content: conversationTurns.content,
      })
      .from(conversationTurns)
      .where(
        and(
          eq(conversationTurns.conversationId, conversationId),
          isNull(conversationTurns.deletedAt),
        ),
      )
      .orderBy(desc(conversationTurns.createdAt))
      .limit(10);

    const snapshot = {
      conversationId,
      currentProfile: profile?.profileText ?? null,
      facts,
      recentTurns: recentTurns.reverse(),
    };

    await this.db.insert(auditEvents).values({
      category: "mcp",
      eventName: "resource_conversation_snapshot",
      actorType: "system",
      conversationId,
      payload: { correlationId },
    });

    return snapshot;
  }

  async getDailySummary(
    conversationId: string,
    date: string,
    correlationId?: string,
  ) {
    const [summary] = await this.db
      .select({
        conversationId: memoryP1DailySummaries.conversationId,
        summaryDate: memoryP1DailySummaries.summaryDate,
        summaryText: memoryP1DailySummaries.summaryText,
      })
      .from(memoryP1DailySummaries)
      .where(
        and(
          eq(memoryP1DailySummaries.conversationId, conversationId),
          eq(memoryP1DailySummaries.summaryDate, date),
          isNull(memoryP1DailySummaries.deletedAt),
        ),
      )
      .limit(1);

    await this.db.insert(auditEvents).values({
      category: "mcp",
      eventName: "resource_daily_summary",
      actorType: "system",
      conversationId,
      payload: { correlationId, date, found: Boolean(summary) },
    });

    return summary ?? null;
  }
}

export function createMcpProtocolServer(provider: McpDataProvider) {
  const server = new McpServer({
    name: "gmnclaw-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "feishu_send_private_text",
    {
      description: "Queue a private Feishu text message through the outbox.",
      inputSchema: {
        openId: z.string(),
        text: z.string(),
        idempotencyKey: z.string().optional(),
      },
    },
    async ({ openId, text, idempotencyKey }) => {
      const queued = await provider.enqueuePrivateText(
        openId,
        text,
        idempotencyKey,
      );
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(queued),
          },
        ],
      };
    },
  );

  server.registerTool(
    "memory_search_facts",
    {
      description: "Search active memory facts by query text.",
      inputSchema: {
        query: z.string(),
        conversationId: z.string().optional(),
      },
    },
    async ({ query, conversationId }) => {
      const facts = await provider.searchFacts(query, conversationId);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(facts),
          },
        ],
      };
    },
  );

  server.registerResource(
    "conversation-memory-snapshot",
    new ResourceTemplate("memory://conversation/{conversationId}/snapshot", {
      list: undefined,
    }),
    {
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const conversationId = String(variables.conversationId);
      const snapshot = await provider.getConversationSnapshot(conversationId);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(snapshot),
          },
        ],
      };
    },
  );

  server.registerResource(
    "daily-summary",
    new ResourceTemplate("summary://daily/{conversationId}/{date}", {
      list: undefined,
    }),
    {
      mimeType: "application/json",
    },
    async (uri, variables) => {
      const conversationId = String(variables.conversationId);
      const date = String(variables.date);
      const summary = await provider.getDailySummary(conversationId, date);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(summary),
          },
        ],
      };
    },
  );

  return server;
}

export type McpHttpServerOptions = {
  config: Pick<AppConfig, "mcpAuthToken" | "mcpPort">;
  provider: McpDataProvider;
  host?: string;
};

export function createMcpHttpServer(options: McpHttpServerOptions) {
  const app = Fastify({ logger: true });

  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (_request, body, done) => {
      try {
        const rawBody = typeof body === "string" ? body : body.toString("utf8");
        done(null, JSON.parse(rawBody));
      } catch (error) {
        done(error as Error, undefined);
      }
    },
  );

  app.route({
    method: ["GET", "POST", "DELETE"],
    url: "/mcp",
    handler: async (request, reply) => {
      const authorization = request.headers.authorization;

      if (authorization !== `Bearer ${options.config.mcpAuthToken}`) {
        app.log.warn({ correlationId: request.id }, "mcp_unauthorized");
        return reply.code(401).send({ error: "unauthorized" });
      }

      reply.header("x-correlation-id", request.id);
      app.log.info({ correlationId: request.id }, "mcp_request_received");
      reply.hijack();
      const providerWithCorrelation: McpDataProvider = {
        searchFacts: (query, conversationId) =>
          options.provider.searchFacts(query, conversationId, request.id),
        getConversationSnapshot: (conversationId) =>
          options.provider.getConversationSnapshot(conversationId, request.id),
        getDailySummary: (conversationId, date) =>
          options.provider.getDailySummary(conversationId, date, request.id),
        enqueuePrivateText: (openId, text, idempotencyKey) =>
          options.provider.enqueuePrivateText(
            openId,
            text,
            idempotencyKey,
            request.id,
          ),
      };
      const server = createMcpProtocolServer(providerWithCorrelation);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });

      try {
        await server.connect(transport);
        await transport.handleRequest(request.raw, reply.raw, request.body);
        app.log.info({ correlationId: request.id }, "mcp_request_completed");
      } finally {
        reply.raw.on("close", () => {
          void transport.close();
          void server.close();
        });
      }
    },
  });

  return app;
}

export async function startMcpHttpServer(options: McpHttpServerOptions) {
  const host = options.host ?? "127.0.0.1";
  const app = createMcpHttpServer(options);
  await app.listen({ host, port: options.config.mcpPort });
  return app;
}
