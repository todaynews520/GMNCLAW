CREATE TYPE "public"."docs_publication_status" AS ENUM('pending', 'published');--> statement-breakpoint
CREATE TYPE "public"."maintenance_job_kind" AS ENUM('retention_cleanup');--> statement-breakpoint
CREATE TYPE "public"."maintenance_job_status" AS ENUM('queued', 'leased', 'running', 'succeeded', 'failed', 'cancelled');--> statement-breakpoint
CREATE TABLE "maintenance_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "maintenance_job_kind" NOT NULL,
	"target_date" date NOT NULL,
	"status" "maintenance_job_status" DEFAULT 'queued' NOT NULL,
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
ALTER TABLE "docs_publications" ALTER COLUMN "external_document_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "docs_publications" ALTER COLUMN "external_node_token" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "docs_publications" ADD COLUMN "request_key" text NOT NULL;--> statement-breakpoint
ALTER TABLE "docs_publications" ADD COLUMN "status" "docs_publication_status" DEFAULT 'pending' NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "maintenance_jobs_kind_target_date_idx" ON "maintenance_jobs" USING btree ("kind","target_date");--> statement-breakpoint
CREATE INDEX "maintenance_jobs_dequeue_idx" ON "maintenance_jobs" USING btree ("status","available_at","kind");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_turns_assistant_reply_job_idx" ON "conversation_turns" USING btree ("reply_job_id") WHERE "conversation_turns"."role" = 'assistant' and "conversation_turns"."reply_job_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "docs_publications_request_key_idx" ON "docs_publications" USING btree ("request_key");