CREATE TABLE "workflow_checks" (
	"id" text PRIMARY KEY NOT NULL,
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
	"y" double precision DEFAULT 0 NOT NULL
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
CREATE TABLE "workflows" (
	"root_id" text PRIMARY KEY NOT NULL,
	"repository_key" text NOT NULL,
	"repository_path" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"git_state" text DEFAULT 'ready' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_id_narrator_messages_id_fk" FOREIGN KEY ("id") REFERENCES "public"."narrator_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_narrator_id_workflow_members_narrator_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_deliveries" ADD CONSTRAINT "workflow_deliveries_check_id_workflow_checks_id_fk" FOREIGN KEY ("check_id") REFERENCES "public"."workflow_checks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edge_types" ADD CONSTRAINT "workflow_edge_types_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_from_id_workflow_members_narrator_id_fk" FOREIGN KEY ("from_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_to_id_workflow_members_narrator_id_fk" FOREIGN KEY ("to_id") REFERENCES "public"."workflow_members"("narrator_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD CONSTRAINT "workflow_edges_type_id_workflow_edge_types_id_fk" FOREIGN KEY ("type_id") REFERENCES "public"."workflow_edge_types"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_members" ADD CONSTRAINT "workflow_members_narrator_id_narrators_id_fk" FOREIGN KEY ("narrator_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_members" ADD CONSTRAINT "workflow_members_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_root_id_narrators_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."narrators"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_check_root_created" ON "workflow_checks" USING btree ("root_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_workflow_check_queue" ON "workflow_checks" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_delivery_chain_edge" ON "workflow_deliveries" USING btree ("chain_id","edge_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_delivery_message" ON "workflow_deliveries" USING btree ("recipient_message_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_delivery_pending" ON "workflow_deliveries" USING btree ("state","check_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_type_name" ON "workflow_edge_types" USING btree ("root_id","name_fold");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_edge_direction" ON "workflow_edges" USING btree ("from_id","to_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_edge_to" ON "workflow_edges" USING btree ("to_id");--> statement-breakpoint
CREATE INDEX "idx_workflow_edge_root" ON "workflow_edges" USING btree ("root_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_member_registration" ON "workflow_members" USING btree ("root_id","registration");--> statement-breakpoint
CREATE INDEX "idx_workflow_member_root_state" ON "workflow_members" USING btree ("root_id","state");--> statement-breakpoint
CREATE INDEX "idx_workflow_operation_scope" ON "workflow_operations" USING btree ("scope_key","state");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_repository" ON "workflows" USING btree ("repository_key");