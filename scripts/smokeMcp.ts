import { mkdir, writeFile } from "node:fs/promises";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { type McpDataProvider, createMcpHttpServer } from "../src/modules/mcp";

const evidencePath = ".sisyphus/evidence/task-10-mcp-surface.txt";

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

await mkdir(".sisyphus/evidence", { recursive: true });

const provider = new InMemoryMcpProvider();
const app = createMcpHttpServer({
  config: {
    mcpAuthToken: "test-token",
    mcpPort: 3333,
  },
  provider,
});

await app.listen({ host: "127.0.0.1", port: 0 });
const address = app.server.address();

if (!address || typeof address === "string") {
  throw new Error("Failed to resolve MCP smoke server address.");
}

const baseUrl = `http://127.0.0.1:${address.port}/mcp`;
const client = new Client({ name: "smoke-client", version: "0.1.0" });
const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
  requestInit: {
    headers: {
      Authorization: "Bearer test-token",
    },
  },
});

await client.connect(transport);
const toolResult = await client.callTool({
  name: "feishu_send_private_text",
  arguments: {
    openId: "ou_123",
    text: "hello from smoke",
    idempotencyKey: "smoke-mcp-send-1",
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
const unauthorized = await fetch(baseUrl, {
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

const evidence = {
  queuedMessages: provider.queuedMessages,
  toolContent: Array.isArray(toolResult.content) ? toolResult.content : [],
  factSearch: Array.isArray(factSearch.content) ? factSearch.content : [],
  snapshot: readTextContent(snapshot.contents[0]),
  summary: readTextContent(summary.contents[0]),
  unauthorizedStatus: unauthorized.status,
};

if (
  provider.queuedMessages.length !== 1 ||
  !JSON.stringify(evidence.factSearch).includes("match:tea") ||
  !evidence.snapshot.includes("current-profile") ||
  !evidence.summary.includes("daily-summary") ||
  unauthorized.status !== 401
) {
  throw new Error(`MCP smoke failed: ${JSON.stringify(evidence)}`);
}

await writeFile(evidencePath, `${JSON.stringify(evidence, null, 2)}\n`, "utf8");
await client.close();
await app.close();
