import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { AppDatabase } from "../../../src/db";
import {
  conversationTurns,
  memoryP1DailySummaries,
  memoryP2Facts,
  memoryP3Profiles,
  outboxMessages,
} from "../../../src/db";
import {
  DrizzleMcpDataProvider,
  createMcpHttpServer,
} from "../../../src/modules/mcp";
import {
  createIntegrationDatabase,
  resetIntegrationDatabase,
} from "../helpers/database";

describe("mcp surface integration", () => {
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

  it("reads memory resources and enqueues outbox messages through authenticated MCP", async () => {
    await db.insert(memoryP2Facts).values({
      conversationId: "chat-1",
      factKey: "drink_preference",
      factValue: "tea",
      provenanceTurnIds: [],
    });
    await db.insert(memoryP3Profiles).values({
      conversationId: "chat-1",
      version: 1,
      profileText: "current-profile",
      sourceSummaryIds: [],
      sourceFactIds: [],
      isCurrent: true,
    });
    await db.insert(memoryP1DailySummaries).values({
      conversationId: "chat-1",
      summaryDate: "2026-03-09",
      summaryText: "daily-summary",
      sourceTurnIds: [],
    });
    await db.insert(conversationTurns).values({
      conversationId: "chat-1",
      role: "user",
      content: "hello",
    });

    const app = createMcpHttpServer({
      config: {
        mcpAuthToken: "test-token",
        mcpPort: 3333,
      },
      provider: new DrizzleMcpDataProvider(db),
    });

    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();

    if (!address || typeof address === "string") {
      throw new Error("Failed to resolve MCP integration server address.");
    }

    const client = new Client({ name: "integration-client", version: "0.1.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${address.port}/mcp`),
      {
        requestInit: {
          headers: {
            Authorization: "Bearer test-token",
          },
        },
      },
    );

    await client.connect(transport);
    await client.callTool({
      name: "feishu_send_private_text",
      arguments: {
        openId: "ou_123",
        text: "hello from mcp",
        idempotencyKey: "integration-mcp-send-1",
      },
    });
    const factSearch = await client.callTool({
      name: "memory_search_facts",
      arguments: { query: "tea", conversationId: "chat-1" },
    });
    const snapshot = await client.readResource({
      uri: "memory://conversation/chat-1/snapshot",
    });
    const summary = await client.readResource({
      uri: "summary://daily/chat-1/2026-03-09",
    });

    const queuedOutbox = await db
      .select({ idempotencyKey: outboxMessages.idempotencyKey })
      .from(outboxMessages)
      .where(eq(outboxMessages.recipientOpenId, "ou_123"));

    expect(queuedOutbox).toHaveLength(1);
    expect(JSON.stringify(snapshot.contents[0])).toContain("current-profile");
    expect(JSON.stringify(summary.contents[0])).toContain("daily-summary");
    expect(JSON.stringify(factSearch.content)).toContain("tea");

    await client.close();
    await app.close();
  });
});
