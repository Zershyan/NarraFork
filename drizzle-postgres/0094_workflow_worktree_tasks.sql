CREATE TABLE "workflow_worktree_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"root_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"source_id" text NOT NULL,
	"operation_id" text NOT NULL,
	"proposal" text NOT NULL,
	"options" text,
	"requirement" text,
	"title" text,
	"branch" text,
	"created_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"failure" text,
	"attempt" integer DEFAULT 0 NOT NULL,
	"queue_epoch" text NOT NULL,
	"queued_at" text NOT NULL,
	"updated_at" text NOT NULL,
	CONSTRAINT "workflow_worktree_tasks_operation_id_unique" UNIQUE("operation_id")
);
--> statement-breakpoint
ALTER TABLE "workflow_worktree_tasks" ADD CONSTRAINT "workflow_worktree_tasks_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_worktree_tasks" ADD CONSTRAINT "workflow_worktree_tasks_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_worktree_tasks" ADD CONSTRAINT "workflow_worktree_tasks_created_id_narrators_id_fk" FOREIGN KEY ("created_id") REFERENCES "public"."narrators"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_scope" ON "workflow_worktree_tasks" USING btree ("root_id","actor_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_queue" ON "workflow_worktree_tasks" USING btree ("status","queued_at","id");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_actor" ON "workflow_worktree_tasks" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_result" ON "workflow_worktree_tasks" USING btree ("created_id");