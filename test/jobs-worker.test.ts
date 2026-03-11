import { describe, expect, it } from "vitest";

import {
  type ClaimedDocsPublishJob,
  type ClaimedJob,
  type ClaimedOutboxMessage,
  type ClaimedReplyJob,
  JobProcessingError,
  WorkerCoordinator,
  type WorkerJobStore,
} from "../src/modules/jobs";

type JobState = ClaimedJob & {
  status: "queued" | "leased" | "running" | "succeeded" | "failed";
  availableAt: number;
  leaseExpiresAt?: number;
  lockedBy?: string;
};

class InMemoryWorkerStore implements WorkerJobStore {
  constructor(readonly jobs: JobState[]) {}

  readonly attempts: Array<{ kind: string; id: string; action: string }> = [];
  readonly conversationLocks = new Map<string, string>();

  async recoverStale(now: Date) {
    let recovered = 0;

    for (const job of this.jobs) {
      if (
        (job.status === "leased" || job.status === "running") &&
        job.leaseExpiresAt !== undefined &&
        job.leaseExpiresAt < now.getTime()
      ) {
        job.status = "queued";
        job.availableAt = now.getTime();
        if (job.queue === "reply") {
          this.conversationLocks.delete(job.conversationId);
        }
        recovered += 1;
      }
    }

    return recovered;
  }

  async claimNextReplyJob(
    workerId: string,
    now: Date,
    leaseMs: number,
    requeueDelayMs: number,
  ) {
    const job = this.jobs.find(
      (candidate): candidate is JobState & ClaimedReplyJob =>
        candidate.queue === "reply" &&
        candidate.status === "queued" &&
        candidate.availableAt <= now.getTime(),
    );

    if (!job) {
      return null;
    }

    if (this.conversationLocks.has(job.conversationId)) {
      job.availableAt = now.getTime() + requeueDelayMs;
      return null;
    }

    this.conversationLocks.set(job.conversationId, workerId);
    job.status = "leased";
    job.lockedBy = workerId;
    job.leaseExpiresAt = now.getTime() + leaseMs;
    return job;
  }

  async claimNextOutboxMessage(workerId: string, now: Date, leaseMs: number) {
    const job = this.jobs.find(
      (candidate): candidate is JobState & ClaimedOutboxMessage =>
        candidate.queue === "outbox" &&
        candidate.status === "queued" &&
        candidate.availableAt <= now.getTime(),
    );

    if (!job) {
      return null;
    }

    job.status = "leased";
    job.lockedBy = workerId;
    job.leaseExpiresAt = now.getTime() + leaseMs;
    return job;
  }

  async claimNextDocsPublishJob(workerId: string, now: Date, leaseMs: number) {
    const job = this.jobs.find(
      (candidate): candidate is JobState & ClaimedDocsPublishJob =>
        candidate.queue === "docs_publish" &&
        candidate.status === "queued" &&
        candidate.availableAt <= now.getTime(),
    );

    if (!job) {
      return null;
    }

    job.status = "leased";
    job.lockedBy = workerId;
    job.leaseExpiresAt = now.getTime() + leaseMs;
    return job;
  }

  async claimNextMaintenanceJob() {
    return null;
  }

  async completeJob(
    job: ClaimedJob,
    _workerId: string,
    _now: Date,
    _result?: { kind?: string; deliveredMessageId?: string },
  ) {
    const target = this.jobs.find((candidate) => candidate.id === job.id);
    if (!target) return;
    target.status = "succeeded";
    if (target.queue === "reply") {
      this.conversationLocks.delete(target.conversationId);
    }
    this.attempts.push({
      kind: target.queue,
      id: target.id,
      action: "complete",
    });
  }

  async retryJob(job: ClaimedJob, _workerId: string, retryAt: Date) {
    const target = this.jobs.find((candidate) => candidate.id === job.id);
    if (!target) return;
    target.status = "queued";
    target.attemptCount += 1;
    target.availableAt = retryAt.getTime();
    if (target.queue === "reply") {
      this.conversationLocks.delete(target.conversationId);
    }
    this.attempts.push({ kind: target.queue, id: target.id, action: "retry" });
  }

  async failJob(job: ClaimedJob) {
    const target = this.jobs.find((candidate) => candidate.id === job.id);
    if (!target) return;
    target.status = "failed";
    if (target.queue === "reply") {
      this.conversationLocks.delete(target.conversationId);
    }
    this.attempts.push({ kind: target.queue, id: target.id, action: "fail" });
  }
}

function createReplyJob(
  id: string,
  conversationId: string,
  availableAt = 0,
): JobState & ClaimedReplyJob {
  return {
    id,
    queue: "reply",
    conversationId,
    attemptCount: 0,
    maxAttempts: 3,
    status: "queued",
    availableAt,
  };
}

function createOutboxJob(
  id: string,
  conversationId: string,
  availableAt = 0,
): JobState & ClaimedOutboxMessage {
  return {
    id,
    queue: "outbox",
    conversationId,
    attemptCount: 0,
    maxAttempts: 3,
    status: "queued",
    availableAt,
  };
}

function createDocsJob(
  id: string,
  conversationId: string,
  availableAt = 0,
): JobState & ClaimedDocsPublishJob {
  return {
    id,
    queue: "docs_publish",
    conversationId,
    attemptCount: 0,
    maxAttempts: 3,
    status: "queued",
    availableAt,
  };
}

describe("worker coordinator", () => {
  it("processes different conversations in parallel while serializing the same conversation", async () => {
    const jobs = [
      createReplyJob("reply-1", "chat-a"),
      createReplyJob("reply-2", "chat-a"),
      createReplyJob("reply-3", "chat-b"),
      createReplyJob("reply-4", "chat-c"),
    ];
    const store = new InMemoryWorkerStore(jobs);
    let active = 0;
    let maxActive = 0;
    const activeByConversation = new Map<string, number>();

    const coordinator = new WorkerCoordinator({
      store,
      workerCount: 4,
      pollIntervalMs: 10,
      recoverIntervalMs: 50,
      processors: {
        reply: async (job) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          activeByConversation.set(
            job.conversationId,
            (activeByConversation.get(job.conversationId) ?? 0) + 1,
          );
          expect(activeByConversation.get(job.conversationId)).toBe(1);
          await new Promise((resolve) => setTimeout(resolve, 80));
          activeByConversation.set(job.conversationId, 0);
          active -= 1;
        },
        outbox: async () => {},
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await coordinator.stop();

    expect(maxActive).toBeGreaterThanOrEqual(2);
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(
      store.attempts.filter((entry) => entry.action === "complete"),
    ).toHaveLength(4);
  });

  it("recovers stale leased jobs and processes them exactly once logically", async () => {
    const staleJob = createReplyJob("reply-stale", "chat-stale");
    staleJob.status = "leased";
    staleJob.lockedBy = "old-worker";
    staleJob.leaseExpiresAt = Date.now() - 1_000;

    const store = new InMemoryWorkerStore([staleJob]);
    let processed = 0;
    const coordinator = new WorkerCoordinator({
      store,
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 10,
      processors: {
        reply: async () => {
          processed += 1;
        },
        outbox: async () => {},
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await coordinator.stop();

    expect(processed).toBe(1);
    expect(
      store.attempts.filter((entry) => entry.action === "complete"),
    ).toHaveLength(1);
  });

  it("recovers stale leased jobs older than 5 minutes and processes them exactly once", async () => {
    // Create a lease that is clearly older than 5 minutes (300_000 ms)
    const staleJob = createReplyJob("reply-stale-5m", "chat-stale-5m");
    staleJob.status = "leased";
    staleJob.lockedBy = "old-worker-5m";
    staleJob.leaseExpiresAt = Date.now() - 6 * 60 * 1000; // 6 minutes in the past

    const store = new InMemoryWorkerStore([staleJob]);
    let processed = 0;
    const coordinator = new WorkerCoordinator({
      store,
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 10,
      processors: {
        reply: async () => {
          processed += 1;
        },
        outbox: async () => {},
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 120));
    await coordinator.stop();

    expect(processed).toBe(1);
    expect(
      store.attempts.filter((entry) => entry.action === "complete"),
    ).toHaveLength(1);
  });

  it("processes pending outbox work before reply jobs when both are available", async () => {
    const store = new InMemoryWorkerStore([
      createReplyJob("reply-1", "chat-a"),
      createOutboxJob("outbox-1", "chat-a"),
    ]);
    const processedOrder: string[] = [];
    const coordinator = new WorkerCoordinator({
      store,
      workerCount: 1,
      pollIntervalMs: 10,
      recoverIntervalMs: 50,
      processors: {
        reply: async (job) => {
          processedOrder.push(job.id);
        },
        outbox: async (job) => {
          processedOrder.push(job.id);
        },
        docsPublish: async () => {},
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 80));
    await coordinator.stop();

    expect(processedOrder[0]).toBe("outbox-1");
    expect(processedOrder[1]).toBe("reply-1");
  });

  it("recovers stale outbox and docs jobs in addition to reply jobs", async () => {
    const staleReply = createReplyJob("reply-stale", "chat-r");
    staleReply.status = "leased";
    staleReply.leaseExpiresAt = Date.now() - 1_000;
    const staleOutbox = createOutboxJob("outbox-stale", "chat-o");
    staleOutbox.status = "leased";
    staleOutbox.leaseExpiresAt = Date.now() - 1_000;
    const staleDocs = createDocsJob("docs-stale", "chat-d");
    staleDocs.status = "leased";
    staleDocs.leaseExpiresAt = Date.now() - 1_000;

    const store = new InMemoryWorkerStore([staleReply, staleOutbox, staleDocs]);

    const recovered = await store.recoverStale(new Date());

    expect(recovered).toBe(3);
    expect(store.jobs.every((job) => job.status === "queued")).toBe(true);
  });

  it("applies queue-specific retry behavior when processors raise retryable errors", async () => {
    const outboxJob: JobState & ClaimedOutboxMessage = {
      id: "outbox-1",
      queue: "outbox",
      conversationId: "chat-a",
      attemptCount: 0,
      maxAttempts: 3,
      status: "queued",
      availableAt: 0,
    };
    const docsJob: JobState & ClaimedDocsPublishJob = {
      id: "docs-1",
      queue: "docs_publish",
      conversationId: "chat-b",
      attemptCount: 2,
      maxAttempts: 3,
      status: "queued",
      availableAt: 0,
    };
    const store = new InMemoryWorkerStore([outboxJob, docsJob]);
    const coordinator = new WorkerCoordinator({
      store,
      workerCount: 2,
      pollIntervalMs: 10,
      recoverIntervalMs: 50,
      processors: {
        reply: async () => {},
        outbox: async () => {
          throw new JobProcessingError("rate limited", { retryable: true });
        },
        docsPublish: async () => {
          throw new JobProcessingError("fatal", { retryable: true });
        },
        maintenance: async () => {},
      },
    });

    await coordinator.start();
    await new Promise((resolve) => setTimeout(resolve, 100));
    await coordinator.stop();

    expect(store.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "outbox-1", action: "retry" }),
        expect.objectContaining({ id: "docs-1", action: "fail" }),
      ]),
    );
  });
});
