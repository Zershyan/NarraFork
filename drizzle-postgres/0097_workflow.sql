CREATE TABLE "workflow_checks" (
	"id" text PRIMARY KEY NOT NULL,
	"source_message_id" text,
	"event" text,
	"root_id" text NOT NULL,
	"narrator_id" text NOT NULL,
	"actor_id" text NOT NULL,
	"locale" text NOT NULL,
	"input" text NOT NULL,
	"output" text NOT NULL,
	"chain_json" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"sent" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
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
CREATE TABLE "workflow_deliveries" (
	"check_id" text NOT NULL,
	"edge_id" text NOT NULL,
	"edge_revision" integer NOT NULL,
	"recipient_id" text NOT NULL,
	"recipient_message_id" text,
	"chain_id" text NOT NULL,
	"text" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	CONSTRAINT "workflow_deliveries_check_id_edge_id_pk" PRIMARY KEY("check_id","edge_id")
);
--> statement-breakpoint
CREATE TABLE "workflow_edge_types" (
	"id" text PRIMARY KEY NOT NULL,
	"root_id" text NOT NULL,
	"name" text NOT NULL,
	"name_fold" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_edges" (
	"id" text PRIMARY KEY NOT NULL,
	"root_id" text NOT NULL,
	"from_id" text NOT NULL,
	"to_id" text NOT NULL,
	"type_id" text,
	"prompt" text NOT NULL,
	"send_rule" text,
	"revision" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "ck_workflow_edge_distinct" CHECK ("from_id" <> "to_id")
);
--> statement-breakpoint
CREATE TABLE "workflow_members" (
	"narrator_id" text PRIMARY KEY NOT NULL,
	"root_id" text NOT NULL,
	"registration" text,
	"path" text NOT NULL,
	"branch" text,
	"label" text,
	"state" text DEFAULT 'active' NOT NULL,
	"x" double precision DEFAULT 0 NOT NULL,
	"y" double precision DEFAULT 0 NOT NULL,
	"duties" text,
	"duty_revision" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_navigation_preferences" (
	"user_id" text NOT NULL,
	"root_id" text NOT NULL,
	"child_order" text NOT NULL,
	"pinned_children" text NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "workflow_navigation_preferences_user_id_root_id_pk" PRIMARY KEY("user_id","root_id")
);
--> statement-breakpoint
CREATE TABLE "workflow_operations" (
	"id" text PRIMARY KEY NOT NULL,
	"actor_id" text NOT NULL,
	"scope_key" text NOT NULL,
	"kind" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"proposal" text NOT NULL,
	"result_id" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "workflow_presets" (
	"id" text PRIMARY KEY NOT NULL,
	"root_id" text,
	"user_id" text,
	"kind" text NOT NULL,
	"name" text NOT NULL,
	"name_key" text NOT NULL,
	"value" text NOT NULL,
	CONSTRAINT "ck_workflow_preset_scope" CHECK (("root_id" is null) <> ("user_id" is null))
);
--> statement-breakpoint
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
CREATE TABLE "workflows" (
	"root_id" text PRIMARY KEY NOT NULL,
	"repository_key" text NOT NULL,
	"repository_path" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"git_state" text DEFAULT 'ready' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_source_message_id_narrator_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."narrator_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_narrator_id_workflow_members_narrator_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_context_summaries" ADD CONSTRAINT "workflow_context_summaries_target_id_workflow_mem_2404e0d27c_fk" FOREIGN KEY ("target_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_context_summaries" ADD CONSTRAINT "workflow_context_summaries_source_id_workflow_mem_be61e2142e_fk" FOREIGN KEY ("source_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deliveries" ADD CONSTRAINT "workflow_deliveries_check_id_workflow_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."workflow_checks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edge_types" ADD CONSTRAINT "workflow_edge_types_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_from_id_workflow_members_narrator_id_fk" FOREIGN KEY ("from_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_to_id_workflow_members_narrator_id_fk" FOREIGN KEY ("to_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_type_id_workflow_edge_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."workflow_edge_types"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_members" ADD CONSTRAINT "workflow_members_narrator_id_narrators_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_members" ADD CONSTRAINT "workflow_members_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_navigation_preferences" ADD CONSTRAINT "workflow_navigation_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_navigation_preferences" ADD CONSTRAINT "workflow_navigation_preferences_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_presets" ADD CONSTRAINT "workflow_presets_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_presets" ADD CONSTRAINT "workflow_presets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_worktree_tasks" ADD CONSTRAINT "workflow_worktree_tasks_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_worktree_tasks" ADD CONSTRAINT "workflow_worktree_tasks_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_worktree_tasks" ADD CONSTRAINT "workflow_worktree_tasks_created_id_narrators_id_fk" FOREIGN KEY ("created_id") REFERENCES "public"."narrators"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_root_id_narrators_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_check_root_created" ON "workflow_checks" USING btree ("root_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_workflow_check_queue" ON "workflow_checks" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "idx_workflow_check_source_message" ON "workflow_checks" USING btree ("source_message_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_context_summary_queue" ON "workflow_context_summaries" USING btree ("status","queued_at","target_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_context_summary_source" ON "workflow_context_summaries" USING btree ("source_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_delivery_chain_edge" ON "workflow_deliveries" USING btree ("chain_id","edge_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_delivery_message" ON "workflow_deliveries" USING btree ("recipient_message_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_delivery_pending" ON "workflow_deliveries" USING btree ("state","check_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_type_name" ON "workflow_edge_types" USING btree ("root_id","name_fold");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_edge_direction" ON "workflow_edges" USING btree ("from_id","to_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_edge_to" ON "workflow_edges" USING btree ("to_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_edge_root" ON "workflow_edges" USING btree ("root_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_member_registration" ON "workflow_members" USING btree ("root_id","registration");--> statement-breakpoint
CREATE INDEX "idx_workflow_member_root_state" ON "workflow_members" USING btree ("root_id","state");--> statement-breakpoint
CREATE INDEX "idx_workflow_navigation_root" ON "workflow_navigation_preferences" USING btree ("root_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_operation_scope" ON "workflow_operations" USING btree ("scope_key","state");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_presets_root" ON "workflow_presets" USING btree ("root_id","kind","name_key");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_presets_user" ON "workflow_presets" USING btree ("user_id","kind","name_key");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_scope" ON "workflow_worktree_tasks" USING btree ("root_id","actor_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_queue" ON "workflow_worktree_tasks" USING btree ("status","queued_at","id");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_actor" ON "workflow_worktree_tasks" USING btree ("actor_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_worktree_task_result" ON "workflow_worktree_tasks" USING btree ("created_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_repository" ON "workflows" USING btree ("repository_key");