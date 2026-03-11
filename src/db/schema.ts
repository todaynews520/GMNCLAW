import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  P0_RETENTION_DAYS,
  P1_RETENTION_DAYS,
  P3_HISTORY_RETENTION_DAYS,
} from "./constants";

const emptyJsonObject = sql`'{}'::jsonb`;
const emptyUuidArray = sql`ARRAY[]::uuid[]`;
const p0RetentionDefault = sql.raw(
  `now() + interval '${P0_RETENTION_DAYS} days'`,
);
const p1RetentionDefault = sql.raw(
  `now() + interval '${P1_RETENTION_DAYS} days'`,
);
const p3HistoryRetentionDefault = sql.raw(
  `now() + interval '${P3_HISTORY_RETENTION_DAYS} days'`,
);

export const replyJobStatusEnum = pgEnum("reply_job_status", [
  "queued",
  "leased",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

export const outboxMessageKindEnum = pgEnum("outbox_message_kind", [
  "processing_ack",
  "final_reply",
  "failure_reply",
  "docs_publish_notice",
]);

export const outboxMessageStatusEnum = pgEnum("outbox_message_status", [
  "pending",
  "leased",
  "sent",
  "failed",
  "cancelled",
]);

export const conversationTurnRoleEnum = pgEnum("conversation_turn_role", [
  "user",
  "assistant",
  "system",
]);

export const docsPublishJobStatusEnum = pgEnum("docs_publish_job_status", [
  "queued",
  "leased",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

export const docsPublicationStatusEnum = pgEnum("docs_publication_status", [
  "pending",
  "published",
]);

export const maintenanceJobKindEnum = pgEnum("maintenance_job_kind", [
  "retention_cleanup",
]);

export const maintenanceJobStatusEnum = pgEnum("maintenance_job_status", [
  "queued",
  "leased",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

export const memoryP2FactStatusEnum = pgEnum("memory_p2_fact_status", [
  "active",
  "superseded",
  "deleted",
]);

export const feishuInboxEvents = pgTable(
  "feishu_inbox_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    eventDedupeKey: text("event_dedupe_key").notNull(),
    feishuEventId: text("feishu_event_id").notNull(),
    feishuEventType: text("feishu_event_type").notNull(),
    conversationId: text("conversation_id").notNull(),
    senderOpenId: text("sender_open_id").notNull(),
    messageId: text("message_id"),
    eventTimestamp: timestamp("event_timestamp", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp("received_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    processedAt: timestamp("processed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => ({
    dedupeKeyUnique: uniqueIndex("feishu_inbox_events_event_dedupe_key_idx").on(
      table.eventDedupeKey,
    ),
    conversationEventTimeIdx: index(
      "feishu_inbox_events_conversation_event_time_idx",
    ).on(table.conversationId, table.eventTimestamp),
    messageIdIdx: index("feishu_inbox_events_message_id_idx").on(
      table.messageId,
    ),
  }),
);

export const replyJobs = pgTable(
  "reply_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    sourceInboxEventId: uuid("source_inbox_event_id")
      .notNull()
      .references(() => feishuInboxEvents.id, { onDelete: "restrict" }),
    dedupeKey: text("dedupe_key").notNull(),
    status: replyJobStatusEnum("status").default("queued").notNull(),
    availableAt: timestamp("available_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedAt: timestamp("locked_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedBy: text("locked_by"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(10).notNull(),
    lastError: text("last_error"),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    dedupeKeyUnique: uniqueIndex("reply_jobs_dedupe_key_idx").on(
      table.dedupeKey,
    ),
    sourceInboxEventUnique: uniqueIndex("reply_jobs_source_inbox_event_idx").on(
      table.sourceInboxEventId,
    ),
    activeConversationUnique: uniqueIndex("reply_jobs_active_conversation_idx")
      .on(table.conversationId)
      .where(sql`${table.status} in ('leased', 'running')`),
    dequeueIdx: index("reply_jobs_dequeue_idx").on(
      table.status,
      table.availableAt,
      table.conversationId,
    ),
  }),
);

export const outboxMessages = pgTable(
  "outbox_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    replyJobId: uuid("reply_job_id").references(() => replyJobs.id, {
      onDelete: "set null",
    }),
    inboxEventId: uuid("inbox_event_id").references(
      () => feishuInboxEvents.id,
      {
        onDelete: "set null",
      },
    ),
    kind: outboxMessageKindEnum("kind").notNull(),
    status: outboxMessageStatusEnum("status").default("pending").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    recipientOpenId: text("recipient_open_id").notNull(),
    messageText: text("message_text").notNull(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .default(emptyJsonObject)
      .notNull(),
    availableAt: timestamp("available_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedAt: timestamp("locked_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedBy: text("locked_by"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(10).notNull(),
    lastError: text("last_error"),
    deliveredMessageId: text("delivered_message_id"),
    sentAt: timestamp("sent_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    idempotencyKeyUnique: uniqueIndex("outbox_messages_idempotency_key_idx").on(
      table.idempotencyKey,
    ),
    dequeueIdx: index("outbox_messages_dequeue_idx").on(
      table.status,
      table.availableAt,
      table.kind,
    ),
    conversationIdx: index("outbox_messages_conversation_idx").on(
      table.conversationId,
      table.createdAt,
    ),
  }),
);

export const conversationLocks = pgTable(
  "conversation_locks",
  {
    conversationId: text("conversation_id").primaryKey(),
    lockOwner: text("lock_owner").notNull(),
    acquiredAt: timestamp("acquired_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    releasedAt: timestamp("released_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    leaseExpiresIdx: index("conversation_locks_lease_expires_idx").on(
      table.leaseExpiresAt,
    ),
  }),
);

export const conversationTurns = pgTable(
  "conversation_turns",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    replyJobId: uuid("reply_job_id").references(() => replyJobs.id, {
      onDelete: "set null",
    }),
    inboxEventId: uuid("inbox_event_id").references(
      () => feishuInboxEvents.id,
      {
        onDelete: "set null",
      },
    ),
    role: conversationTurnRoleEnum("role").notNull(),
    content: text("content").notNull(),
    sourceMessageId: text("source_message_id"),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    retentionExpiresAt: timestamp("retention_expires_at", {
      withTimezone: true,
      mode: "date",
    })
      .default(p0RetentionDefault)
      .notNull(),
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => ({
    conversationCreatedAtIdx: index(
      "conversation_turns_conversation_created_at_idx",
    ).on(table.conversationId, table.createdAt),
    assistantReplyJobUnique: uniqueIndex(
      "conversation_turns_assistant_reply_job_idx",
    )
      .on(table.replyJobId)
      .where(
        sql`${table.role} = 'assistant' and ${table.replyJobId} is not null`,
      ),
  }),
);

export const memoryP1DailySummaries = pgTable(
  "memory_p1_daily_summaries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    summaryDate: date("summary_date", { mode: "string" }).notNull(),
    summaryText: text("summary_text").notNull(),
    sourceTurnIds: uuid("source_turn_ids")
      .array()
      .default(emptyUuidArray)
      .notNull(),
    generatedByReplyJobId: uuid("generated_by_reply_job_id").references(
      () => replyJobs.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    publishedAt: timestamp("published_at", {
      withTimezone: true,
      mode: "date",
    }),
    retentionExpiresAt: timestamp("retention_expires_at", {
      withTimezone: true,
      mode: "date",
    })
      .default(p1RetentionDefault)
      .notNull(),
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => ({
    conversationDateUnique: uniqueIndex(
      "memory_p1_daily_summaries_conversation_date_idx",
    ).on(table.conversationId, table.summaryDate),
  }),
);

export const memoryP2Facts = pgTable(
  "memory_p2_facts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    factKey: text("fact_key").notNull(),
    factValue: text("fact_value").notNull(),
    status: memoryP2FactStatusEnum("status").default("active").notNull(),
    confidence: numeric("confidence", { precision: 5, scale: 2 })
      .default("1.00")
      .notNull(),
    provenanceTurnIds: uuid("provenance_turn_ids")
      .array()
      .default(emptyUuidArray)
      .notNull(),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    supersededAt: timestamp("superseded_at", {
      withTimezone: true,
      mode: "date",
    }),
    deletedAt: timestamp("deleted_at", {
      withTimezone: true,
      mode: "date",
    }),
    retentionExpiresAt: timestamp("retention_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (table) => ({
    activeFactUnique: uniqueIndex("memory_p2_facts_active_fact_idx")
      .on(table.conversationId, table.factKey)
      .where(
        sql`${table.status} = 'active' and ${table.supersededAt} is null and ${table.deletedAt} is null`,
      ),
    conversationStatusIdx: index("memory_p2_facts_conversation_status_idx").on(
      table.conversationId,
      table.status,
      table.updatedAt,
    ),
  }),
);

export const memoryP3Profiles = pgTable(
  "memory_p3_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    version: integer("version").notNull(),
    profileText: text("profile_text").notNull(),
    sourceSummaryIds: uuid("source_summary_ids")
      .array()
      .default(emptyUuidArray)
      .notNull(),
    sourceFactIds: uuid("source_fact_ids")
      .array()
      .default(emptyUuidArray)
      .notNull(),
    isCurrent: boolean("is_current").default(false).notNull(),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    supersededAt: timestamp("superseded_at", {
      withTimezone: true,
      mode: "date",
    }),
    retentionExpiresAt: timestamp("retention_expires_at", {
      withTimezone: true,
      mode: "date",
    })
      .default(p3HistoryRetentionDefault)
      .notNull(),
  },
  (table) => ({
    conversationVersionUnique: uniqueIndex(
      "memory_p3_profiles_conversation_version_idx",
    ).on(table.conversationId, table.version),
    currentConversationUnique: uniqueIndex(
      "memory_p3_profiles_current_conversation_idx",
    )
      .on(table.conversationId)
      .where(sql`${table.isCurrent} = true`),
  }),
);

export const docsPublishJobs = pgTable(
  "docs_publish_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    summaryId: uuid("summary_id")
      .notNull()
      .references(() => memoryP1DailySummaries.id, { onDelete: "restrict" }),
    targetSummaryDate: date("target_summary_date", {
      mode: "string",
    }).notNull(),
    status: docsPublishJobStatusEnum("status").default("queued").notNull(),
    availableAt: timestamp("available_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedAt: timestamp("locked_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedBy: text("locked_by"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(10).notNull(),
    lastError: text("last_error"),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    summaryUnique: uniqueIndex("docs_publish_jobs_summary_idx").on(
      table.summaryId,
    ),
    dequeueIdx: index("docs_publish_jobs_dequeue_idx").on(
      table.status,
      table.availableAt,
    ),
  }),
);

export const docsPublications = pgTable(
  "docs_publications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    conversationId: text("conversation_id").notNull(),
    summaryDate: date("summary_date", { mode: "string" }).notNull(),
    summaryId: uuid("summary_id")
      .notNull()
      .references(() => memoryP1DailySummaries.id, { onDelete: "restrict" }),
    requestKey: text("request_key").notNull(),
    status: docsPublicationStatusEnum("status").default("pending").notNull(),
    externalDocumentId: text("external_document_id"),
    externalNodeToken: text("external_node_token"),
    publishedAt: timestamp("published_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    conversationDateUnique: uniqueIndex(
      "docs_publications_conversation_date_idx",
    ).on(table.conversationId, table.summaryDate),
    requestKeyUnique: uniqueIndex("docs_publications_request_key_idx").on(
      table.requestKey,
    ),
    summaryUnique: uniqueIndex("docs_publications_summary_idx").on(
      table.summaryId,
    ),
  }),
);

export const maintenanceJobs = pgTable(
  "maintenance_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    kind: maintenanceJobKindEnum("kind").notNull(),
    targetDate: date("target_date", { mode: "string" }).notNull(),
    status: maintenanceJobStatusEnum("status").default("queued").notNull(),
    availableAt: timestamp("available_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedAt: timestamp("locked_at", {
      withTimezone: true,
      mode: "date",
    }),
    lockedBy: text("locked_by"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(10).notNull(),
    lastError: text("last_error"),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    kindTargetDateUnique: uniqueIndex(
      "maintenance_jobs_kind_target_date_idx",
    ).on(table.kind, table.targetDate),
    dequeueIdx: index("maintenance_jobs_dequeue_idx").on(
      table.status,
      table.availableAt,
      table.kind,
    ),
  }),
);

export const auditEvents = pgTable(
  "audit_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    category: text("category").notNull(),
    eventName: text("event_name").notNull(),
    actorType: text("actor_type").notNull(),
    actorId: text("actor_id"),
    conversationId: text("conversation_id"),
    replyJobId: uuid("reply_job_id").references(() => replyJobs.id, {
      onDelete: "set null",
    }),
    outboxMessageId: uuid("outbox_message_id").references(
      () => outboxMessages.id,
      {
        onDelete: "set null",
      },
    ),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .default(emptyJsonObject)
      .notNull(),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    })
      .defaultNow()
      .notNull(),
  },
  (table) => ({
    categoryCreatedAtIdx: index("audit_events_category_created_at_idx").on(
      table.category,
      table.createdAt,
    ),
    conversationCreatedAtIdx: index(
      "audit_events_conversation_created_at_idx",
    ).on(table.conversationId, table.createdAt),
  }),
);

export const schemaTableNames = [
  "audit_events",
  "conversation_locks",
  "conversation_turns",
  "docs_publications",
  "docs_publish_jobs",
  "feishu_inbox_events",
  "memory_p1_daily_summaries",
  "memory_p2_facts",
  "memory_p3_profiles",
  "maintenance_jobs",
  "outbox_messages",
  "reply_jobs",
] as const;
