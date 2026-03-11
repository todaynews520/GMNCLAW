import { describe, expect, it, vi } from "vitest";

import {
  DocsPublishError,
  type DocsPublishJobContext,
  type DocsPublishStore,
  type DocsTransport,
  buildDailySummaryTitle,
  publishDocsSummaryJob,
  renderDailySummaryBlocks,
} from "../src/modules/docs";
import { type MemoryStore, runDailySummaryJob } from "../src/modules/memory";

class InMemoryDocsStore implements DocsPublishStore {
  readonly queuedSummaryIds: string[] = [];
  readonly jobs = new Map<string, DocsPublishJobContext>();
  readonly publications: Array<{
    conversationId: string;
    summaryDate: string;
    summaryId: string;
    requestKey: string;
    documentId: string;
    nodeToken: string;
  }> = [];
  readonly audits: Array<{
    eventName: string;
    payload: Record<string, unknown>;
  }> = [];
  readonly notices: string[] = [];

  async enqueueSummaryPublication(summaryId: string) {
    if (!this.queuedSummaryIds.includes(summaryId)) {
      this.queuedSummaryIds.push(summaryId);
    }

    const existingJob = Array.from(this.jobs.values()).find(
      (job) => job.summaryId === summaryId,
    );

    if (existingJob) {
      return existingJob.jobId;
    }

    const jobId = `docs-job-${this.jobs.size + 1}`;
    this.jobs.set(jobId, {
      jobId,
      summaryId,
      conversationId: "chat-1",
      summaryDate: "2026-03-09",
      summaryText: "line 1\nline 2",
      attemptCount: 0,
      maxAttempts: 3,
      publication: null,
      pendingRequestKey: null,
    });
    return jobId;
  }

  async getPublishJob(jobId: string) {
    return this.jobs.get(jobId) ?? null;
  }

  async reservePublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
  }) {
    const requestKey = `docs:${input.conversationId}:${input.summaryDate}`;
    const existing = this.jobs.get("docs-job-1");
    if (existing) {
      existing.pendingRequestKey = requestKey;
    }
    return { requestKey };
  }

  async upsertPublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
    requestKey: string;
    documentId: string;
    nodeToken: string;
    now: Date;
  }) {
    const existing = this.publications.find(
      (publication) =>
        publication.conversationId === input.conversationId &&
        publication.summaryDate === input.summaryDate,
    );

    if (existing) {
      existing.summaryId = input.summaryId;
      existing.requestKey = input.requestKey;
      existing.documentId = input.documentId;
      existing.nodeToken = input.nodeToken;
    } else {
      this.publications.push(input);
    }

    const job = Array.from(this.jobs.values()).find(
      (current) => current.summaryId === input.summaryId,
    );
    if (job) {
      job.publication = {
        documentId: input.documentId,
        nodeToken: input.nodeToken,
        requestKey: input.requestKey,
      };
      job.pendingRequestKey = input.requestKey;
    }
  }

  async appendAudit(
    _jobId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ) {
    this.audits.push({ eventName, payload });
  }

  async enqueuePublishNotice(jobId: string) {
    this.notices.push(jobId);
  }
}

class InMemorySummaryStore implements MemoryStore {
  async listConversationIdsForSummaryDate() {
    return ["chat-1"];
  }

  async listTurnsForSummaryDate() {
    return [
      {
        id: "turn-1",
        conversationId: "chat-1",
        role: "user" as const,
        content: "hello",
        createdAt: new Date("2026-03-09T08:00:00.000Z"),
      },
    ];
  }

  async upsertDailySummary() {
    return {
      id: "summary-1",
      conversationId: "chat-1",
      summaryDate: "2026-03-09",
      summaryText: "summary text",
      sourceTurnIds: ["turn-1"],
    };
  }

  async listRecentTurns() {
    return [];
  }

  async getCurrentProfile() {
    return null;
  }

  async persistExtractedFacts() {
    return [];
  }

  async listRecentDailySummaries() {
    return [];
  }

  async listActiveFacts() {
    return [];
  }

  async replaceCurrentProfile() {
    return {
      id: "profile-1",
      conversationId: "chat-1",
      version: 1,
      profileText: "profile",
      sourceSummaryIds: [],
      sourceFactIds: [],
      isCurrent: true,
    };
  }

  async cleanupExpiredMemory() {
    return { p0Deleted: 0, p1Deleted: 0, p3Deleted: 0 };
  }
}

describe("docs publishing", () => {
  it("queues one docs publish job when a daily summary is completed", async () => {
    const summaryStore = new InMemorySummaryStore();
    const docsStore = new InMemoryDocsStore();

    await runDailySummaryJob({
      store: summaryStore,
      summaryDate: "2026-03-09",
      generateSummary: async () => "summary text",
      onSummaryCreated: async (summary) => {
        await docsStore.enqueueSummaryPublication(summary.id);
      },
    });

    expect(docsStore.queuedSummaryIds).toEqual(["summary-1"]);
    expect(Array.from(docsStore.jobs.values())).toHaveLength(1);
  });

  it("creates a deterministic Docs publication on first publish", async () => {
    const store = new InMemoryDocsStore();
    const jobId = await store.enqueueSummaryPublication("summary-1");
    const transport: DocsTransport = {
      createDocument: vi.fn(async () => ({
        documentId: "doc-1",
        nodeToken: "node-1",
      })),
      updateDocument: vi.fn(async () => {}),
    };

    const result = await publishDocsSummaryJob({
      jobId,
      store,
      transport,
      parentNodeToken: "parent-node",
    });

    expect(result).toEqual({
      kind: "created",
      publication: { documentId: "doc-1", nodeToken: "node-1" },
    });
    expect(store.publications).toHaveLength(1);
    expect(store.publications[0]?.conversationId).toBe("chat-1");
    expect(store.publications[0]?.requestKey).toBe("docs:chat-1:2026-03-09");
    expect(store.notices).toEqual([jobId]);
    expect(store.jobs.get(jobId)?.attemptCount).toBe(0);
  });

  it("updates the existing Docs publication instead of creating a duplicate", async () => {
    const store = new InMemoryDocsStore();
    const jobId = await store.enqueueSummaryPublication("summary-1");
    await store.upsertPublication({
      conversationId: "chat-1",
      summaryDate: "2026-03-09",
      summaryId: "summary-1",
      requestKey: "docs:chat-1:2026-03-09",
      documentId: "doc-1",
      nodeToken: "node-1",
      now: new Date(),
    });
    const transport: DocsTransport = {
      createDocument: vi.fn(async () => ({
        documentId: "doc-2",
        nodeToken: "node-2",
      })),
      updateDocument: vi.fn(async () => {}),
    };

    const result = await publishDocsSummaryJob({
      jobId,
      store,
      transport,
      parentNodeToken: "parent-node",
    });

    expect(result).toEqual({ kind: "updated" });
    expect(transport.createDocument).not.toHaveBeenCalled();
    expect(transport.updateDocument).toHaveBeenCalledTimes(1);
    expect(store.publications).toHaveLength(1);
    expect(store.jobs.get(jobId)?.attemptCount).toBe(0);
  });

  it("schedules retry on retryable Docs failures without affecting publication state", async () => {
    const store = new InMemoryDocsStore();
    const jobId = await store.enqueueSummaryPublication("summary-1");
    const transport: DocsTransport = {
      createDocument: vi.fn(async () => {
        throw new DocsPublishError("rate limited", true);
      }),
      updateDocument: vi.fn(async () => {}),
    };

    const result = await publishDocsSummaryJob({
      jobId,
      store,
      transport,
      parentNodeToken: "parent-node",
      now: () => new Date("2026-03-10T00:00:00.000Z"),
    });

    expect(result.kind).toBe("retry_scheduled");
    expect(store.publications).toHaveLength(0);
    expect(store.jobs.get(jobId)?.attemptCount).toBe(0);
  });

  it("renders deterministic title and bullet blocks for summaries", () => {
    expect(buildDailySummaryTitle("2026-03-09", "chat-1")).toBe(
      "2026-03-09 - chat-1 Daily Summary",
    );
    expect(
      renderDailySummaryBlocks({
        conversationId: "chat-1",
        summaryDate: "2026-03-09",
        summaryText: "line 1\nline 2",
      }),
    ).toEqual([
      {
        type: "heading",
        text: "2026-03-09 - chat-1 Daily Summary",
      },
      {
        type: "paragraph",
        text: "Conversation: chat-1 | Date: 2026-03-09",
      },
      { type: "bullet", text: "line 1" },
      { type: "bullet", text: "line 2" },
    ]);
  });
});
