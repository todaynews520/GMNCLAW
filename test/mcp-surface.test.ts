import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { type McpDataProvider, createMcpHttpServer } from "../src/modules/mcp";

class InMemoryMcpProvider implements McpDataProvider {
  readonly queuedMessages: Array<{ openId: string; text: string }> = [];

  async enqueuePrivateText(
    openId: string,
    text: string,
    _idempotencyKey?: string,
  ) {
    this.queuedMessages.push({ openId, text });
    return {
      messageId: `msg-${this.queuedMessages.length}`,
      idempotencyKey: `idempotency-${this.queuedMessages.length}`,
    };
  }

  async searchFacts(query: string, conversationId?: string) {
    return [
      {
        conversationId: conversationId ?? "chat-1",
        factKey: "drink_preference",
        factValue: `match:${query}`,
      },
    ];
  }

  async getConversationSnapshot(conversationId: string) {
    return {
      conversationId,
      currentProfile: "current-profile",
      facts: [{ factKey: "drink_preference", factValue: "tea" }],
      recentTurns: [{ role: "user", content: "你好" }],
    };
  }

  async getDailySummary(conversationId: string, date: string) {
    return {
      conversationId,
      summaryDate: date,
      summaryText: "daily-summary",
    };
  }
}

function readTextContent(content: unknown) {
  if (
    typeof content === "object" &&
    content !== null &&
    "text" in content &&
    typeof content.text === "string"
  ) {
    return content.text;
  }

  return "";
}

describe("mcp surface", () => {
  const provider = new InMemoryMcpProvider();
  const app = createMcpHttpServer({
    config: {
      mcpAuthToken: "test-token",
      mcpPort: 3333,
    },
    provider,
  });
  let baseUrl = "";

  beforeAll(async () => {
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();

    if (!address || typeof address === "string") {
      throw new Error("Failed to resolve MCP test server address.");
    }

    baseUrl = `http://127.0.0.1:${address.port}/mcp`;
  });

  afterAll(async () => {
    await app.close();
  });

  it("serves authenticated MCP tools and resources over streamable HTTP", async () => {
    const client = new Client({
      name: "test-client",
      version: "0.1.0",
    });
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
      requestInit: {
        headers: {
          Authorization: "Bearer test-token",
        },
      },
    });

    await client.connect(transport);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining([
        "feishu_send_private_text",
        "memory_search_facts",
      ]),
    );

    const toolResult = await client.callTool({
      name: "feishu_send_private_text",
      arguments: {
        openId: "ou_123",
        text: "hello from mcp",
        idempotencyKey: "mcp-send-1",
      },
    });
    expect(provider.queuedMessages).toEqual([
      { openId: "ou_123", text: "hello from mcp" },
    ]);
    const toolContent = Array.isArray(toolResult.content)
      ? toolResult.content
      : [];
    expect(toolContent[0]?.type).toBe("text");

    const resourceResult = await client.readResource({
      uri: "memory://conversation/chat-1/snapshot",
    });
    expect(readTextContent(resourceResult.contents[0])).toContain(
      "current-profile",
    );

    const summaryResult = await client.readResource({
      uri: "summary://daily/chat-1/2026-03-09",
    });
    expect(readTextContent(summaryResult.contents[0])).toContain(
      "daily-summary",
    );

    const factSearchResult = await client.callTool({
      name: "memory_search_facts",
      arguments: {
        query: "tea",
        conversationId: "chat-1",
      },
    });
    expect(JSON.stringify(factSearchResult.content)).toContain("match:tea");

    await client.close();
  });

  it("rejects unauthenticated HTTP requests with 401", async () => {
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {},
      }),
    });

    expect(response.status).toBe(401);
    expect(provider.queuedMessages).toHaveLength(1);
  });
});
