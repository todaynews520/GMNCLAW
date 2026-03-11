import { setTimeout as delay } from "node:timers/promises";

export type QueueKind = "reply" | "outbox" | "docs_publish" | "maintenance";

export type ClaimedReplyJob = {
  queue: "reply";
  id: string;
  conversationId: string;
  attemptCount: number;
  maxAttempts: number;
};

export type ClaimedOutboxMessage = {
  queue: "outbox";
  id: string;
  conversationId: string;
  attemptCount: number;
  maxAttempts: number;
};

export type ClaimedDocsPublishJob = {
  queue: "docs_publish";
  id: string;
  conversationId: string;
  attemptCount: number;
  maxAttempts: number;
};

export type ClaimedJob =
  | ClaimedReplyJob
  | ClaimedOutboxMessage
  | ClaimedDocsPublishJob
  | ClaimedMaintenanceJob;

export type ClaimedMaintenanceJob = {
  queue: "maintenance";
  id: string;
  conversationId: string;
  attemptCount: number;
  maxAttempts: number;
  kind: "retention_cleanup";
  targetDate: string;
};

export type WorkerJobStore = {
  recoverStale(now: Date): Promise<number>;
  claimNextReplyJob(
    workerId: string,
    now: Date,
    leaseMs: number,
    requeueDelayMs: number,
  ): Promise<ClaimedReplyJob | null>;
  claimNextOutboxMessage(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedOutboxMessage | null>;
  claimNextDocsPublishJob(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedDocsPublishJob | null>;
  claimNextMaintenanceJob(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedMaintenanceJob | null>;
  completeJob(
    job: ClaimedJob,
    workerId: string,
    now: Date,
    result?: WorkerProcessorResult,
  ): Promise<void>;
  retryJob(
    job: ClaimedJob,
    workerId: string,
    retryAt: Date,
    error: string,
    now: Date,
  ): Promise<void>;
  failJob(
    job: ClaimedJob,
    workerId: string,
    error: string,
    now: Date,
  ): Promise<void>;
};

export type JobProcessingErrorOptions = {
  retryable?: boolean;
};

export class JobProcessingError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options: JobProcessingErrorOptions = {}) {
    super(message);
    this.retryable = options.retryable ?? false;
  }
}

export type WorkerProcessorResult =
  | { kind: "completed" }
  | { kind: "retry_scheduled"; retryAt?: Date; error?: string }
  | { kind: "failed"; error?: string }
  | { kind: string; retryAt?: Date; error?: string };

type WorkerProcessorHandler<Job> = (
  job: Job,
) => Promise<WorkerProcessorResult> | Promise<void>;

export type WorkerProcessors = {
  reply: WorkerProcessorHandler<ClaimedReplyJob>;
  outbox: WorkerProcessorHandler<ClaimedOutboxMessage>;
  docsPublish: WorkerProcessorHandler<ClaimedDocsPublishJob>;
  maintenance: WorkerProcessorHandler<ClaimedMaintenanceJob>;
};

const COMPLETED_KINDS = new Set([
  "completed",
  "succeeded",
  "sent",
  "created",
  "updated",
  "already_sent",
]);

export type WorkerCoordinatorOptions = {
  store: WorkerJobStore;
  processors: WorkerProcessors;
  afterComplete?: (params: {
    job: ClaimedJob;
    result?: WorkerProcessorResult;
    now: Date;
  }) => Promise<void>;
  afterFailure?: (params: {
    job: ClaimedJob;
    error: string;
    now: Date;
  }) => Promise<void>;
  now?: () => Date;
  workerCount?: number;
  leaseMs?: number;
  pollIntervalMs?: number;
  recoverIntervalMs?: number;
  replyRequeueDelayMs?: number;
};

export function getWorkerRetryDelayMs(queue: QueueKind, attemptCount: number) {
  const baseDelayMs =
    queue === "reply"
      ? 10_000
      : queue === "outbox"
        ? 5_000
        : queue === "docs_publish"
          ? 15_000
          : 30_000;

  return Math.min(baseDelayMs * 2 ** attemptCount, 10 * 60_000);
}

export class WorkerCoordinator {
  private readonly now: () => Date;
  private readonly workerCount: number;
  private readonly leaseMs: number;
  private readonly pollIntervalMs: number;
  private readonly recoverIntervalMs: number;
  private readonly replyRequeueDelayMs: number;
  private running = false;
  private readonly loops: Array<Promise<void>> = [];
  private lastRecoveryAt = 0;

  constructor(private readonly options: WorkerCoordinatorOptions) {
    this.now = options.now ?? (() => new Date());
    this.workerCount = options.workerCount ?? 4;
    this.leaseMs = options.leaseMs ?? 300_000;
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.recoverIntervalMs = options.recoverIntervalMs ?? 5_000;
    this.replyRequeueDelayMs = options.replyRequeueDelayMs ?? 250;
  }

  async start() {
    if (this.running) {
      return;
    }

    this.running = true;
    for (let index = 0; index < this.workerCount; index += 1) {
      this.loops.push(this.runWorker(`worker-${index + 1}`));
    }
  }

  async stop() {
    this.running = false;
    await Promise.allSettled(this.loops);
    this.loops.length = 0;
  }

  private async runWorker(workerId: string) {
    while (this.running) {
      try {
        const now = this.now();

        if (now.getTime() - this.lastRecoveryAt >= this.recoverIntervalMs) {
          this.lastRecoveryAt = now.getTime();
          await this.options.store.recoverStale(now);
        }

        const job =
          (await this.options.store.claimNextOutboxMessage(
            workerId,
            now,
            this.leaseMs,
          )) ??
          (await this.options.store.claimNextReplyJob(
            workerId,
            now,
            this.leaseMs,
            this.replyRequeueDelayMs,
          )) ??
          (await this.options.store.claimNextDocsPublishJob(
            workerId,
            now,
            this.leaseMs,
          )) ??
          (await this.options.store.claimNextMaintenanceJob(
            workerId,
            now,
            this.leaseMs,
          ));

        if (!job) {
          await delay(this.pollIntervalMs);
          continue;
        }

        await this.processJob(workerId, job);
      } catch {
        await delay(this.pollIntervalMs);
      }
    }
  }

  private async processJob(workerId: string, job: ClaimedJob) {
    const now = this.now();

    try {
      let result: WorkerProcessorResult | undefined;

      if (job.queue === "reply") {
        result = (await this.options.processors.reply(job)) as
          | WorkerProcessorResult
          | undefined;
      } else if (job.queue === "outbox") {
        result = (await this.options.processors.outbox(job)) as
          | WorkerProcessorResult
          | undefined;
      } else if (job.queue === "docs_publish") {
        result = (await this.options.processors.docsPublish(job)) as
          | WorkerProcessorResult
          | undefined;
      } else {
        result = (await this.options.processors.maintenance(job)) as
          | WorkerProcessorResult
          | undefined;
      }

      if (!result || COMPLETED_KINDS.has(result.kind)) {
        await this.options.store.completeJob(job, workerId, now, result);
        await this.options.afterComplete?.({ job, result, now });
        return;
      }

      if (result.kind === "retry_scheduled") {
        const retryAt =
          result.retryAt ??
          new Date(
            now.getTime() + getWorkerRetryDelayMs(job.queue, job.attemptCount),
          );
        await this.options.store.retryJob(
          job,
          workerId,
          retryAt,
          result.error ?? "retry_scheduled",
          now,
        );
        return;
      }

      await this.options.store.failJob(
        job,
        workerId,
        ("error" in result ? result.error : undefined) ??
          ("reason" in result ? String(result.reason) : undefined) ??
          "processor_failed",
        now,
      );
      await this.options.afterFailure?.({
        job,
        error:
          ("error" in result ? result.error : undefined) ??
          ("reason" in result ? String(result.reason) : undefined) ??
          "processor_failed",
        now,
      });
    } catch (error) {
      const retryable =
        error instanceof JobProcessingError ? error.retryable : false;
      const message =
        error instanceof Error ? error.message : "Unknown worker error.";

      if (retryable && job.attemptCount + 1 < job.maxAttempts) {
        const retryAt = new Date(
          now.getTime() + getWorkerRetryDelayMs(job.queue, job.attemptCount),
        );
        await this.options.store.retryJob(job, workerId, retryAt, message, now);
        return;
      }

      await this.options.store.failJob(job, workerId, message, now);
      await this.options.afterFailure?.({ job, error: message, now });
    }
  }
}
