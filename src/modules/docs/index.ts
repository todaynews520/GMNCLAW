import { and, eq, sql } from "drizzle-orm";

import type { AppDatabase } from "../../db";
import {
  auditEvents,
  docsPublications,
  docsPublishJobs,
  feishuInboxEvents,
  memoryP1DailySummaries,
  outboxMessages,
} from "../../db";

export type DocsBlock = {
  type: "heading" | "paragraph" | "bullet";
  text: string;
};

export type DocsPublishJobContext = {
  jobId: string;
  summaryId: string;
  conversationId: string;
  summaryDate: string;
  summaryText: string;
  attemptCount: number;
  maxAttempts: number;
  publication: {
    documentId: string;
    nodeToken: string;
    requestKey: string;
  } | null;
  pendingRequestKey: string | null;
};

export type DocsPublicationResult = {
  documentId: string;
  nodeToken: string;
};

export class DocsPublishError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export type DocsTransport = {
  createDocument(input: {
    parentNodeToken: string;
    title: string;
    blocks: DocsBlock[];
    requestKey: string;
  }): Promise<DocsPublicationResult>;
  updateDocument(input: {
    documentId: string;
    nodeToken: string;
    title: string;
    blocks: DocsBlock[];
  }): Promise<void>;
};

export type DocsPublishStore = {
  enqueueSummaryPublication(summaryId: string): Promise<string>;
  getPublishJob(jobId: string): Promise<DocsPublishJobContext | null>;
  reservePublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
  }): Promise<{ requestKey: string }>;
  upsertPublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
    requestKey: string;
    documentId: string;
    nodeToken: string;
    now: Date;
  }): Promise<void>;
  appendAudit(
    jobId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ): Promise<void>;
  enqueuePublishNotice(jobId: string, now: Date): Promise<void>;
};

export function buildDailySummaryTitle(
  summaryDate: string,
  conversationId: string,
) {
  return `${summaryDate} - ${conversationId} Daily Summary`;
}

export function renderDailySummaryBlocks(input: {
  conversationId: string;
  summaryDate: string;
  summaryText: string;
}): DocsBlock[] {
  return [
    {
      type: "heading",
      text: buildDailySummaryTitle(input.summaryDate, input.conversationId),
    },
    {
      type: "paragraph",
      text: `Conversation: ${input.conversationId} | Date: ${input.summaryDate}`,
    },
    ...input.summaryText
      .split(/\r?\n+/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => ({
        type: "bullet" as const,
        text: line,
      })),
  ];
}

export function getDocsRetryDelayMs(attemptCount: number) {
  return Math.min(15_000 * 2 ** attemptCount, 10 * 60_000);
}

function buildDocxBlockRequests(
  documentId: string,
  blocks: DocsBlock[],
  title: string,
) {
  return [
    {
      update_text_elements: {
        block_id: documentId,
        elements: [{ text_run: { content: title } }],
      },
    },
    ...blocks.map((block) => ({
      update_text_elements: {
        block_id: documentId,
        style:
          block.type === "heading"
            ? "heading1"
            : block.type === "bullet"
              ? "bullet"
              : "text",
        elements: [{ text_run: { content: block.text } }],
      },
    })),
  ];
}

export async function publishDocsSummaryJob(params: {
  jobId: string;
  store: DocsPublishStore;
  transport: DocsTransport;
  parentNodeToken: string;
  now?: () => Date;
}) {
  const now = params.now ?? (() => new Date());
  const job = await params.store.getPublishJob(params.jobId);

  if (!job) {
    return { kind: "missing" as const };
  }

  const title = buildDailySummaryTitle(job.summaryDate, job.conversationId);
  const blocks = renderDailySummaryBlocks({
    conversationId: job.conversationId,
    summaryDate: job.summaryDate,
    summaryText: job.summaryText,
  });

  try {
    if (job.publication) {
      await params.transport.updateDocument({
        documentId: job.publication.documentId,
        nodeToken: job.publication.nodeToken,
        title,
        blocks,
      });
      await params.store.appendAudit(job.jobId, "docs_publish_updated", {
        correlationId: job.publication.requestKey,
        requestKey: job.publication.requestKey,
      });
      return { kind: "updated" as const };
    }

    const reservation = await params.store.reservePublication({
      conversationId: job.conversationId,
      summaryDate: job.summaryDate,
      summaryId: job.summaryId,
    });

    const publication = await params.transport.createDocument({
      parentNodeToken: params.parentNodeToken,
      title,
      blocks,
      requestKey: reservation.requestKey,
    });

    await params.store.appendAudit(job.jobId, "docs_publish_created", {
      correlationId: reservation.requestKey,
      requestKey: reservation.requestKey,
      documentId: publication.documentId,
    });
    await params.store.enqueuePublishNotice(job.jobId, now());

    await params.store.upsertPublication({
      conversationId: job.conversationId,
      summaryDate: job.summaryDate,
      summaryId: job.summaryId,
      requestKey: reservation.requestKey,
      documentId: publication.documentId,
      nodeToken: publication.nodeToken,
      now: now(),
    });
    return { kind: "created" as const, publication };
  } catch (error) {
    const retryable =
      error instanceof DocsPublishError ? error.retryable : false;
    const message =
      error instanceof Error ? error.message : "Unknown docs publish error.";

    if (retryable && job.attemptCount + 1 < job.maxAttempts) {
      const retryAt = new Date(
        now().getTime() + getDocsRetryDelayMs(job.attemptCount),
      );
      return { kind: "retry_scheduled" as const, retryAt, error: message };
    }

    return { kind: "failed" as const, error: message };
  }
}

export class DrizzleDocsPublishStore implements DocsPublishStore {
  constructor(private readonly db: AppDatabase) {}

  async enqueueSummaryPublication(summaryId: string) {
    const [summary] = await this.db
      .select({
        id: memoryP1DailySummaries.id,
        conversationId: memoryP1DailySummaries.conversationId,
        summaryDate: memoryP1DailySummaries.summaryDate,
      })
      .from(memoryP1DailySummaries)
      .where(eq(memoryP1DailySummaries.id, summaryId))
      .limit(1);

    if (!summary) {
      throw new Error(`Summary ${summaryId} not found.`);
    }

    const [job] = await this.db
      .insert(docsPublishJobs)
      .values({
        conversationId: summary.conversationId,
        summaryId: summary.id,
        targetSummaryDate: summary.summaryDate,
        status: "queued",
      })
      .onConflictDoNothing({ target: docsPublishJobs.summaryId })
      .returning({ id: docsPublishJobs.id });

    if (job) {
      return job.id;
    }

    const existing = await this.db
      .select({ id: docsPublishJobs.id })
      .from(docsPublishJobs)
      .where(eq(docsPublishJobs.summaryId, summary.id))
      .limit(1);

    const existingJobId = existing[0]?.id;

    if (!existingJobId) {
      throw new Error(`Docs publish job for summary ${summary.id} not found.`);
    }

    return existingJobId;
  }

  async getPublishJob(jobId: string) {
    const rows = await this.db
      .select({
        jobId: docsPublishJobs.id,
        summaryId: docsPublishJobs.summaryId,
        conversationId: docsPublishJobs.conversationId,
        summaryDate: docsPublishJobs.targetSummaryDate,
        summaryText: memoryP1DailySummaries.summaryText,
        attemptCount: docsPublishJobs.attemptCount,
        maxAttempts: docsPublishJobs.maxAttempts,
        requestKey: docsPublications.requestKey,
        documentId: docsPublications.externalDocumentId,
        nodeToken: docsPublications.externalNodeToken,
      })
      .from(docsPublishJobs)
      .innerJoin(
        memoryP1DailySummaries,
        eq(docsPublishJobs.summaryId, memoryP1DailySummaries.id),
      )
      .leftJoin(
        docsPublications,
        and(
          eq(docsPublications.summaryId, docsPublishJobs.summaryId),
          eq(docsPublications.conversationId, docsPublishJobs.conversationId),
        ),
      )
      .where(eq(docsPublishJobs.id, jobId))
      .limit(1);

    const job = rows[0];

    if (!job) {
      return null;
    }

    return {
      jobId: job.jobId,
      summaryId: job.summaryId,
      conversationId: job.conversationId,
      summaryDate: job.summaryDate,
      summaryText: job.summaryText,
      attemptCount: job.attemptCount,
      maxAttempts: job.maxAttempts,
      publication:
        job.documentId && job.nodeToken
          ? {
              documentId: job.documentId,
              nodeToken: job.nodeToken,
              requestKey: job.requestKey ?? "",
            }
          : null,
      pendingRequestKey: job.requestKey ?? null,
    };
  }

  async reservePublication(input: {
    conversationId: string;
    summaryDate: string;
    summaryId: string;
  }) {
    const requestKey = `docs:${input.conversationId}:${input.summaryDate}`;

    await this.db
      .insert(docsPublications)
      .values({
        conversationId: input.conversationId,
        summaryDate: input.summaryDate,
        summaryId: input.summaryId,
        requestKey,
        status: "pending",
      })
      .onConflictDoNothing({
        target: [docsPublications.conversationId, docsPublications.summaryDate],
      });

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
    await this.db
      .insert(docsPublications)
      .values({
        conversationId: input.conversationId,
        summaryDate: input.summaryDate,
        summaryId: input.summaryId,
        requestKey: input.requestKey,
        status: "published",
        externalDocumentId: input.documentId,
        externalNodeToken: input.nodeToken,
        publishedAt: input.now,
      })
      .onConflictDoUpdate({
        target: [docsPublications.conversationId, docsPublications.summaryDate],
        set: {
          summaryId: input.summaryId,
          requestKey: input.requestKey,
          status: "published",
          externalDocumentId: input.documentId,
          externalNodeToken: input.nodeToken,
          publishedAt: input.now,
          updatedAt: input.now,
        },
      });
  }

  async appendAudit(
    jobId: string,
    eventName: string,
    payload: Record<string, unknown>,
  ) {
    const [job] = await this.db
      .select({
        conversationId: docsPublishJobs.conversationId,
      })
      .from(docsPublishJobs)
      .where(eq(docsPublishJobs.id, jobId))
      .limit(1);

    await this.db.insert(auditEvents).values({
      category: "docs_publish",
      eventName,
      actorType: "system",
      conversationId: job?.conversationId,
      payload,
    });
  }

  async enqueuePublishNotice(jobId: string, now: Date) {
    const [job] = await this.db
      .select({
        conversationId: docsPublishJobs.conversationId,
        summaryId: docsPublishJobs.summaryId,
      })
      .from(docsPublishJobs)
      .where(eq(docsPublishJobs.id, jobId))
      .limit(1);

    if (!job) {
      return;
    }

    const [latestSender] = await this.db
      .select({ senderOpenId: feishuInboxEvents.senderOpenId })
      .from(feishuInboxEvents)
      .where(eq(feishuInboxEvents.conversationId, job.conversationId))
      .orderBy(sql`${feishuInboxEvents.eventTimestamp} desc`)
      .limit(1);

    if (!latestSender) {
      return;
    }

    await this.db
      .insert(outboxMessages)
      .values({
        conversationId: job.conversationId,
        kind: "docs_publish_notice",
        status: "pending",
        idempotencyKey: `docs_publish_notice:${job.summaryId}`,
        recipientOpenId: latestSender.senderOpenId,
        messageText: "每日总结文档已更新。",
        payload: { source: "docs_publish", jobId },
        availableAt: now,
      })
      .onConflictDoNothing({ target: outboxMessages.idempotencyKey });
  }
}

export function createFeishuDocsTransport(
  getAccessToken: () => Promise<string>,
  invalidateAccessToken?: () => void,
  fetchImpl: typeof fetch = fetch,
  apiBaseUrl = "https://open.feishu.cn",
): DocsTransport {
  const fetchWithTimeout = async (
    path: string,
    init: RequestInit,
    hasRetried = false,
  ) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5_000);

    try {
      const accessToken = await getAccessToken();
      const response = await fetchImpl(`${apiBaseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          ...(init.headers ?? {}),
        },
      });

      const payload = (await response.json().catch(() => ({}))) as {
        code?: number;
        msg?: string;
        data?: Record<string, unknown>;
      };

      if (!response.ok || payload.code !== 0) {
        if (
          !hasRetried &&
          (response.status === 401 || response.status === 403)
        ) {
          invalidateAccessToken?.();
          return fetchWithTimeout(path, init, true);
        }

        throw new DocsPublishError(
          payload.msg ?? "Feishu docs request failed.",
          response.status >= 500 || response.status === 429,
        );
      }

      return payload.data ?? {};
    } catch (error) {
      if (error instanceof DocsPublishError) {
        throw error;
      }

      throw new DocsPublishError(
        error instanceof Error ? error.message : "Feishu docs network error.",
        true,
      );
    } finally {
      clearTimeout(timeout);
    }
  };

  const request = async (
    path: string,
    init: RequestInit,
    hasRetried = false,
  ) => {
    return fetchWithTimeout(path, init, hasRetried);
  };

  return {
    async createDocument(input) {
      const created = await request("/open-apis/docx/v1/documents", {
        method: "POST",
        headers: {
          "x-request-id": input.requestKey,
        },
        body: JSON.stringify({
          folder_token: input.parentNodeToken,
          title: input.title,
        }),
      });

      const documentId = String(
        created.document_id ?? created.documentId ?? "",
      );
      const nodeToken = String(created.document_id ?? created.documentId ?? "");

      await request(
        `/open-apis/docx/v1/documents/${documentId}/blocks/batch_update`,
        {
          method: "POST",
          body: JSON.stringify({
            requests: buildDocxBlockRequests(
              documentId,
              input.blocks,
              input.title,
            ),
          }),
        },
      );

      return { documentId, nodeToken };
    },

    async updateDocument(input) {
      await request(
        `/open-apis/docx/v1/documents/${input.documentId}/blocks/batch_update`,
        {
          method: "POST",
          body: JSON.stringify({
            requests: buildDocxBlockRequests(
              input.documentId,
              input.blocks,
              input.title,
            ),
          }),
        },
      );
    },
  };
}
