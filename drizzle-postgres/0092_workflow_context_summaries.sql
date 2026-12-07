CREATE TABLE "workflow_context_summaries" (
	"target_id" text PRIMARY KEY NOT NULL,
	"source_id" text,
	"actor_id" text NOT NULL,
	"source_version" integer NOT NULL,
	"target_version" integer NOT NULL,
	"model" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"failure" text,
	"attempt" integer DEFAULT 0 NOT NULL,
	"queue_epoch" text NOT NULL,
	"queued_at" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_context_summaries" ADD CONSTRAINT "workflow_context_summaries_target_id_workflow_mem_2404e0d27c_fk" FOREIGN KEY ("target_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_context_summaries" ADD CONSTRAINT "workflow_context_summaries_source_id_workflow_mem_be61e2142e_fk" FOREIGN KEY ("source_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_context_summary_queue" ON "workflow_context_summaries" USING btree ("status","queued_at","target_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_context_summary_source" ON "workflow_context_summaries" USING btree ("source_id");