CREATE TYPE "public"."conversation_turn_role" AS ENUM('user', 'assistant', 'system');--> statement-breakpoint
CREATE TYPE "public"."docs_publish_job_status" AS ENUM('queued', 'leased', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."memory_p2_fact_status" AS ENUM('active', 'superseded', 'deleted');--> statement-breakpoint
CREATE TYPE "public"."outbox_message_kind" AS ENUM('processing_ack', 'final_reply', 'failure_reply', 'docs_publish_notice');--> statement-breakpoint
CREATE TYPE "public"."outbox_message_status" AS ENUM('pending', 'leased', 'sent', 'failed', 'cancelled');--> statement-breakpoint
CREATE TYPE "public"."reply_job_status" AS ENUM('queued', 'leased', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"category" text NOT NULL,
	"event_name" text NOT NULL,
	"actor_type" text NOT NULL,
	"actor_id" text,
	"conversation_id" text,
	"reply_job_id" uuid,
	"outbox_message_id" uuid,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_locks" (
	"conversation_id" text PRIMARY KEY NOT NULL,
	"lock_owner" text NOT NULL,
	"acquired_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_turns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"reply_job_id" uuid,
	"inbox_event_id" uuid,
	"role" "conversation_turn_role" NOT NULL,
	"content" text NOT NULL,
	"source_message_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"retention_expires_at" timestamp with time zone DEFAULT now() + interval '90 days' NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "docs_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"summary_date" date NOT NULL,
	"summary_id" uuid NOT NULL,
	"external_document_id" text NOT NULL,
	"external_node_token" text NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "docs_publish_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"summary_id" uuid NOT NULL,
	"target_summary_date" date NOT NULL,
	"status" "docs_publish_job_status" DEFAULT 'queued' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"locked_at" timestamp with time zone,
	"locked_by" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 10 NOT NULL,
	"last_error" text,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feishu_inbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_dedupe_key" text NOT NULL,
	"feishu_event_id" text NOT NULL,
	"feishu_event_type" text NOT NULL,
	"conversation_id" text NOT NULL,
	"sender_open_id" text NOT NULL,
	"message_id" text,
	"event_timestamp" timestamp with time zone NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "memory_p1_daily_summaries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"summary_date" date NOT NULL,
	"summary_text" text NOT NULL,
	"source_turn_ids" uuid[] DEFAULT ARRAY[]::uuid[] NOT NULL,
	"generated_by_reply_job_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"retention_expires_at" timestamp with time zone DEFAULT now() + interval '365 days' NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "memory_p2_facts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"fact_key" text NOT NULL,
	"fact_value" text NOT NULL,
	"status" "memory_p2_fact_status" DEFAULT 'active' NOT NULL,
	"confidence" numeric(5, 2) DEFAULT '1.00' NOT NULL,
	"provenance_turn_ids" uuid[] DEFAULT ARRAY[]::uuid[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"retention_expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "memory_p3_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"version" integer NOT NULL,
	"profile_text" text NOT NULL,
	"source_summary_ids" uuid[] DEFAULT ARRAY[]::uuid[] NOT NULL,
	"source_fact_ids" uuid[] DEFAULT ARRAY[]::uuid[] NOT NULL,
	"is_current" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"retention_expires_at" timestamp with time zone DEFAULT now() + interval '90 days' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"reply_job_id" uuid,
	"inbox_event_id" uuid,
	"kind" "outbox_message_kind" NOT NULL,
	"status" "outbox_message_status" DEFAULT 'pending' NOT NULL,
	"idempotency_key" text NOT NULL,
	"recipient_open_id" text NOT NULL,
	"message_text" text NOT NULL,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"locked_at" timestamp with time zone,
	"locked_by" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 10 NOT NULL,
	"last_error" text,
	"delivered_message_id" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reply_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" text NOT NULL,
	"source_inbox_event_id" uuid NOT NULL,
	"dedupe_key" text NOT NULL,
	"status" "reply_job_status" DEFAULT 'queued' NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_expires_at" timestamp with time zone,
	"locked_at" timestamp with time zone,
	"locked_by" text,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 10 NOT NULL,
	"last_error" text,
	"started_at" timestamp with time zone,
	"finished_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_reply_job_id_reply_jobs_id_fk" FOREIGN KEY ("reply_job_id") REFERENCES "public"."reply_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_outbox_message_id_outbox_messages_id_fk" FOREIGN KEY ("outbox_message_id") REFERENCES "public"."outbox_messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_reply_job_id_reply_jobs_id_fk" FOREIGN KEY ("reply_job_id") REFERENCES "public"."reply_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_turns" ADD CONSTRAINT "conversation_turns_inbox_event_id_feishu_inbox_events_id_fk" FOREIGN KEY ("inbox_event_id") REFERENCES "public"."feishu_inbox_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "docs_publications" ADD CONSTRAINT "docs_publications_summary_id_memory_p1_daily_summaries_id_fk" FOREIGN KEY ("summary_id") REFERENCES "public"."memory_p1_daily_summaries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "docs_publish_jobs" ADD CONSTRAINT "docs_publish_jobs_summary_id_memory_p1_daily_summaries_id_fk" FOREIGN KEY ("summary_id") REFERENCES "public"."memory_p1_daily_summaries"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "memory_p1_daily_summaries" ADD CONSTRAINT "memory_p1_daily_summaries_generated_by_reply_job_id_reply_jobs_id_fk" FOREIGN KEY ("generated_by_reply_job_id") REFERENCES "public"."reply_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_reply_job_id_reply_jobs_id_fk" FOREIGN KEY ("reply_job_id") REFERENCES "public"."reply_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_messages" ADD CONSTRAINT "outbox_messages_inbox_event_id_feishu_inbox_events_id_fk" FOREIGN KEY ("inbox_event_id") REFERENCES "public"."feishu_inbox_events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_jobs" ADD CONSTRAINT "reply_jobs_source_inbox_event_id_feishu_inbox_events_id_fk" FOREIGN KEY ("source_inbox_event_id") REFERENCES "public"."feishu_inbox_events"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_category_created_at_idx" ON "audit_events" USING btree ("category","created_at");--> statement-breakpoint
CREATE INDEX "audit_events_conversation_created_at_idx" ON "audit_events" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE INDEX "conversation_locks_lease_expires_idx" ON "conversation_locks" USING btree ("lease_expires_at");--> statement-breakpoint
CREATE INDEX "conversation_turns_conversation_created_at_idx" ON "conversation_turns" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "docs_publications_conversation_date_idx" ON "docs_publications" USING btree ("conversation_id","summary_date");--> statement-breakpoint
CREATE UNIQUE INDEX "docs_publications_summary_idx" ON "docs_publications" USING btree ("summary_id");--> statement-breakpoint
CREATE UNIQUE INDEX "docs_publish_jobs_summary_idx" ON "docs_publish_jobs" USING btree ("summary_id");--> statement-breakpoint
CREATE INDEX "docs_publish_jobs_dequeue_idx" ON "docs_publish_jobs" USING btree ("status","available_at");--> statement-breakpoint
CREATE UNIQUE INDEX "feishu_inbox_events_event_dedupe_key_idx" ON "feishu_inbox_events" USING btree ("event_dedupe_key");--> statement-breakpoint
CREATE INDEX "feishu_inbox_events_conversation_event_time_idx" ON "feishu_inbox_events" USING btree ("conversation_id","event_timestamp");--> statement-breakpoint
CREATE INDEX "feishu_inbox_events_message_id_idx" ON "feishu_inbox_events" USING btree ("message_id");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_p1_daily_summaries_conversation_date_idx" ON "memory_p1_daily_summaries" USING btree ("conversation_id","summary_date");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_p2_facts_active_fact_idx" ON "memory_p2_facts" USING btree ("conversation_id","fact_key") WHERE "memory_p2_facts"."status" = 'active' and "memory_p2_facts"."superseded_at" is null and "memory_p2_facts"."deleted_at" is null;--> statement-breakpoint
CREATE INDEX "memory_p2_facts_conversation_status_idx" ON "memory_p2_facts" USING btree ("conversation_id","status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_p3_profiles_conversation_version_idx" ON "memory_p3_profiles" USING btree ("conversation_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "memory_p3_profiles_current_conversation_idx" ON "memory_p3_profiles" USING btree ("conversation_id") WHERE "memory_p3_profiles"."is_current" = true;--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_messages_idempotency_key_idx" ON "outbox_messages" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "outbox_messages_dequeue_idx" ON "outbox_messages" USING btree ("status","available_at","kind");--> statement-breakpoint
CREATE INDEX "outbox_messages_conversation_idx" ON "outbox_messages" USING btree ("conversation_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "reply_jobs_dedupe_key_idx" ON "reply_jobs" USING btree ("dedupe_key");--> statement-breakpoint
CREATE UNIQUE INDEX "reply_jobs_source_inbox_event_idx" ON "reply_jobs" USING btree ("source_inbox_event_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reply_jobs_active_conversation_idx" ON "reply_jobs" USING btree ("conversation_id") WHERE "reply_jobs"."status" in ('leased', 'running');--> statement-breakpoint
CREATE INDEX "reply_jobs_dequeue_idx" ON "reply_jobs" USING btree ("status","available_at","conversation_id");