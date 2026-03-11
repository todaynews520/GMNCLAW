import { sql } from "drizzle-orm";

import type { AppDatabase } from "../../db";
import { auditEvents, maintenanceJobs } from "../../db";
import type {
  ClaimedDocsPublishJob,
  ClaimedJob,
  ClaimedMaintenanceJob,
  ClaimedOutboxMessage,
  ClaimedReplyJob,
  WorkerJobStore,
} from "./worker";

type RawResult = {
  rows?: Array<Record<string, unknown>>;
};

function getFirstRow<T>(result: unknown): T | null {
  const rows = (result as RawResult).rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    return null;
  }

  return rows[0] as T;
}

export class DrizzleWorkerJobStore implements WorkerJobStore {
  constructor(private readonly db: AppDatabase) {}

  async recoverStale(now: Date) {
    const recoveredReplyJobs = await this.db.execute(sql`
      UPDATE reply_jobs
      SET status = 'queued',
          available_at = ${now},
          lease_expires_at = NULL,
          locked_at = NULL,
          locked_by = NULL,
          updated_at = ${now}
      WHERE status IN ('leased', 'running')
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ${now}
      RETURNING id
    `);

    await this.db.execute(sql`
      UPDATE conversation_locks
      SET released_at = ${now},
          updated_at = ${now}
      WHERE released_at IS NULL
        AND lease_expires_at < ${now}
    `);

    const recoveredOutbox = await this.db.execute(sql`
      UPDATE outbox_messages
      SET status = 'pending',
          available_at = ${now},
          lease_expires_at = NULL,
          locked_at = NULL,
          locked_by = NULL,
          updated_at = ${now}
      WHERE status = 'leased'
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ${now}
      RETURNING id
    `);

    const recoveredDocs = await this.db.execute(sql`
      UPDATE docs_publish_jobs
      SET status = 'queued',
          available_at = ${now},
          lease_expires_at = NULL,
          locked_at = NULL,
          locked_by = NULL,
          updated_at = ${now}
      WHERE status IN ('leased', 'running')
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ${now}
      RETURNING id
    `);

    const recoveredMaintenance = await this.db.execute(sql`
      UPDATE maintenance_jobs
      SET status = 'queued',
          available_at = ${now},
          lease_expires_at = NULL,
          locked_at = NULL,
          locked_by = NULL,
          updated_at = ${now}
      WHERE status IN ('leased', 'running')
        AND lease_expires_at IS NOT NULL
        AND lease_expires_at < ${now}
      RETURNING id
    `);

    return (
      ((recoveredReplyJobs as RawResult).rows?.length ?? 0) +
      ((recoveredOutbox as RawResult).rows?.length ?? 0) +
      ((recoveredDocs as RawResult).rows?.length ?? 0) +
      ((recoveredMaintenance as RawResult).rows?.length ?? 0)
    );
  }

  async claimNextReplyJob(
    workerId: string,
    now: Date,
    leaseMs: number,
    requeueDelayMs: number,
  ): Promise<ClaimedReplyJob | null> {
    return this.db.transaction(async (tx) => {
      const leaseUntil = new Date(now.getTime() + leaseMs);
      const claimResult = await tx.execute(sql`
        WITH candidate AS (
          SELECT id, conversation_id, attempt_count, max_attempts
          FROM reply_jobs
          WHERE status = 'queued'
            AND available_at <= ${now}
            AND EXISTS (
              SELECT 1
              FROM outbox_messages
              WHERE outbox_messages.reply_job_id = reply_jobs.id
                AND outbox_messages.kind = 'processing_ack'
                AND outbox_messages.status = 'sent'
            )
          ORDER BY available_at, created_at
          FOR UPDATE SKIP LOCKED
          LIMIT 1
        )
        UPDATE reply_jobs AS jobs
        SET status = 'leased',
            locked_at = ${now},
            locked_by = ${workerId},
            lease_expires_at = ${leaseUntil},
            updated_at = ${now}
        FROM candidate
        WHERE jobs.id = candidate.id
        RETURNING jobs.id, jobs.conversation_id, jobs.attempt_count, jobs.max_attempts
      `);

      const claimed = getFirstRow<{
        id: string;
        conversation_id: string;
        attempt_count: number;
        max_attempts: number;
      }>(claimResult);

      if (!claimed) {
        return null;
      }

      const lockResult = await tx.execute(sql`
        INSERT INTO conversation_locks (
          conversation_id,
          lock_owner,
          acquired_at,
          lease_expires_at,
          released_at,
          created_at,
          updated_at
        )
        VALUES (
          ${claimed.conversation_id},
          ${workerId},
          ${now},
          ${leaseUntil},
          NULL,
          ${now},
          ${now}
        )
        ON CONFLICT (conversation_id)
        DO UPDATE SET
          lock_owner = EXCLUDED.lock_owner,
          acquired_at = EXCLUDED.acquired_at,
          lease_expires_at = EXCLUDED.lease_expires_at,
          released_at = NULL,
          updated_at = EXCLUDED.updated_at
        WHERE conversation_locks.lease_expires_at < ${now}
           OR conversation_locks.released_at IS NOT NULL
        RETURNING conversation_id
      `);

      if (!getFirstRow<{ conversation_id: string }>(lockResult)) {
        const requeueAt = new Date(now.getTime() + requeueDelayMs);
        await tx.execute(sql`
          UPDATE reply_jobs
          SET status = 'queued',
              available_at = ${requeueAt},
              lease_expires_at = NULL,
              locked_at = NULL,
              locked_by = NULL,
              updated_at = ${now}
          WHERE id = ${claimed.id}
        `);

        return null;
      }

      return {
        queue: "reply",
        id: claimed.id,
        conversationId: claimed.conversation_id,
        attemptCount: claimed.attempt_count,
        maxAttempts: claimed.max_attempts,
      };
    });
  }

  async claimNextOutboxMessage(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedOutboxMessage | null> {
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const result = await this.db.execute(sql`
      WITH candidate AS (
        SELECT id, conversation_id, attempt_count, max_attempts
        FROM outbox_messages
        WHERE status = 'pending'
          AND available_at <= ${now}
        ORDER BY available_at, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE outbox_messages AS messages
      SET status = 'leased',
          locked_at = ${now},
          locked_by = ${workerId},
          lease_expires_at = ${leaseUntil},
          updated_at = ${now}
      FROM candidate
      WHERE messages.id = candidate.id
      RETURNING messages.id, messages.conversation_id, messages.attempt_count, messages.max_attempts
    `);

    const claimed = getFirstRow<{
      id: string;
      conversation_id: string;
      attempt_count: number;
      max_attempts: number;
    }>(result);

    if (!claimed) {
      return null;
    }

    return {
      queue: "outbox",
      id: claimed.id,
      conversationId: claimed.conversation_id,
      attemptCount: claimed.attempt_count,
      maxAttempts: claimed.max_attempts,
    };
  }

  async claimNextDocsPublishJob(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedDocsPublishJob | null> {
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const result = await this.db.execute(sql`
      WITH candidate AS (
        SELECT id, conversation_id, attempt_count, max_attempts
        FROM docs_publish_jobs
        WHERE status = 'queued'
          AND available_at <= ${now}
        ORDER BY available_at, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE docs_publish_jobs AS jobs
      SET status = 'leased',
          locked_at = ${now},
          locked_by = ${workerId},
          lease_expires_at = ${leaseUntil},
          updated_at = ${now}
      FROM candidate
      WHERE jobs.id = candidate.id
      RETURNING jobs.id, jobs.conversation_id, jobs.attempt_count, jobs.max_attempts
    `);

    const claimed = getFirstRow<{
      id: string;
      conversation_id: string;
      attempt_count: number;
      max_attempts: number;
    }>(result);

    if (!claimed) {
      return null;
    }

    return {
      queue: "docs_publish",
      id: claimed.id,
      conversationId: claimed.conversation_id,
      attemptCount: claimed.attempt_count,
      maxAttempts: claimed.max_attempts,
    };
  }

  async claimNextMaintenanceJob(
    workerId: string,
    now: Date,
    leaseMs: number,
  ): Promise<ClaimedMaintenanceJob | null> {
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const result = await this.db.execute(sql`
      WITH candidate AS (
        SELECT id, kind, target_date, attempt_count, max_attempts
        FROM maintenance_jobs
        WHERE status = 'queued'
          AND available_at <= ${now}
        ORDER BY available_at, created_at
        FOR UPDATE SKIP LOCKED
        LIMIT 1
      )
      UPDATE maintenance_jobs AS jobs
      SET status = 'leased',
          locked_at = ${now},
          locked_by = ${workerId},
          lease_expires_at = ${leaseUntil},
          updated_at = ${now}
      FROM candidate
      WHERE jobs.id = candidate.id
      RETURNING jobs.id, jobs.kind, jobs.target_date, jobs.attempt_count, jobs.max_attempts
    `);

    const claimed = getFirstRow<{
      id: string;
      kind: "retention_cleanup";
      target_date: string;
      attempt_count: number;
      max_attempts: number;
    }>(result);

    if (!claimed) {
      return null;
    }

    return {
      queue: "maintenance",
      id: claimed.id,
      conversationId: `maintenance:${claimed.kind}`,
      kind: claimed.kind,
      targetDate: claimed.target_date,
      attemptCount: claimed.attempt_count,
      maxAttempts: claimed.max_attempts,
    };
  }

  async completeJob(
    job: ClaimedJob,
    workerId: string,
    now: Date,
    result?: { kind?: string; deliveredMessageId?: string },
  ) {
    await this.updateJobStatus(job, workerId, now, result);
  }

  async retryJob(
    job: ClaimedJob,
    workerId: string,
    retryAt: Date,
    error: string,
    now: Date,
  ) {
    if (job.queue === "reply") {
      await this.db.execute(sql`
        UPDATE reply_jobs
        SET status = 'queued',
            available_at = ${retryAt},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      await this.releaseConversationLock(job.conversationId, workerId, now);
      return;
    }

    if (job.queue === "outbox") {
      await this.db.execute(sql`
        UPDATE outbox_messages
        SET status = 'pending',
            available_at = ${retryAt},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      return;
    }

    if (job.queue === "docs_publish") {
      await this.db.execute(sql`
        UPDATE docs_publish_jobs
        SET status = 'queued',
            available_at = ${retryAt},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      return;
    }

    if (job.queue === "maintenance") {
      await this.db.execute(sql`
        UPDATE maintenance_jobs
        SET status = 'queued',
            available_at = ${retryAt},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
    }
  }

  async failJob(job: ClaimedJob, workerId: string, error: string, now: Date) {
    if (job.queue === "reply") {
      await this.db.execute(sql`
        UPDATE reply_jobs
        SET status = 'failed',
            finished_at = ${now},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      await this.releaseConversationLock(job.conversationId, workerId, now);
      return;
    }

    if (job.queue === "outbox") {
      await this.db.execute(sql`
        UPDATE outbox_messages
        SET status = 'failed',
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      return;
    }

    if (job.queue === "docs_publish") {
      await this.db.execute(sql`
        UPDATE docs_publish_jobs
        SET status = 'failed',
            finished_at = ${now},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      return;
    }

    if (job.queue === "maintenance") {
      await this.db.execute(sql`
        UPDATE maintenance_jobs
        SET status = 'failed',
            finished_at = ${now},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            last_error = ${error},
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
    }
  }

  private async updateJobStatus(
    job: ClaimedJob,
    workerId: string,
    now: Date,
    result?: { kind?: string; deliveredMessageId?: string },
  ) {
    if (job.queue === "reply") {
      await this.db.execute(sql`
        UPDATE reply_jobs
        SET status = 'succeeded',
            finished_at = ${now},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      await this.releaseConversationLock(job.conversationId, workerId, now);
      return;
    }

    if (job.queue === "outbox") {
      await this.db.execute(sql`
        UPDATE outbox_messages
        SET status = 'sent',
            delivered_message_id = coalesce(${result?.deliveredMessageId ?? null}, delivered_message_id),
            sent_at = coalesce(sent_at, ${now}),
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      return;
    }

    if (job.queue === "docs_publish") {
      await this.db.execute(sql`
        UPDATE docs_publish_jobs
        SET status = 'succeeded',
            finished_at = ${now},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
      return;
    }

    if (job.queue === "maintenance") {
      await this.db.execute(sql`
        UPDATE maintenance_jobs
        SET status = 'succeeded',
            finished_at = ${now},
            lease_expires_at = NULL,
            locked_at = NULL,
            locked_by = NULL,
            attempt_count = attempt_count + 1,
            updated_at = ${now}
        WHERE id = ${job.id}
          AND locked_by = ${workerId}
      `);
    }
  }

  private async releaseConversationLock(
    conversationId: string,
    workerId: string,
    now: Date,
  ) {
    await this.db.execute(sql`
      UPDATE conversation_locks
      SET released_at = ${now},
          updated_at = ${now}
      WHERE conversation_id = ${conversationId}
        AND lock_owner = ${workerId}
        AND released_at IS NULL
    `);
  }
}

export async function appendWorkerAudit(
  db: AppDatabase,
  eventName: string,
  payload: Record<string, unknown>,
) {
  await db.insert(auditEvents).values({
    category: "job_workers",
    eventName,
    actorType: "system",
    payload,
  });
}
