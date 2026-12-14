CREATE TABLE "workflow_navigation_preferences" (
	"user_id" text NOT NULL,
	"root_id" text NOT NULL,
	"child_order" text NOT NULL,
	"pinned_children" text NOT NULL,
	"revision" integer NOT NULL,
	CONSTRAINT "workflow_navigation_preferences_user_id_root_id_pk" PRIMARY KEY("user_id","root_id")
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
ALTER TABLE "workflow_checks" DROP CONSTRAINT "workflow_checks_id_narrator_messages_id_fk";
--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD COLUMN "source_message_id" text;--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD COLUMN "event" text;--> statement-breakpoint
ALTER TABLE "workflow_edges" ADD COLUMN "send_rule" text;--> statement-breakpoint
ALTER TABLE "workflow_members" ADD COLUMN "duties" text;--> statement-breakpoint
ALTER TABLE "workflow_members" ADD COLUMN "duty_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "workflow_navigation_preferences" ADD CONSTRAINT "workflow_navigation_preferences_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_navigation_preferences" ADD CONSTRAINT "workflow_navigation_preferences_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_presets" ADD CONSTRAINT "workflow_presets_root_id_workflows_root_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."workflows"("root_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workflow_presets" ADD CONSTRAINT "workflow_presets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_navigation_root" ON "workflow_navigation_preferences" USING btree ("root_id");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_presets_root" ON "workflow_presets" USING btree ("root_id","kind","name_key");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_workflow_presets_user" ON "workflow_presets" USING btree ("user_id","kind","name_key");--> statement-breakpoint
ALTER TABLE "workflow_checks" ADD CONSTRAINT "workflow_checks_source_message_id_narrator_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."narrator_messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_workflow_check_source_message" ON "workflow_checks" USING btree ("source_message_id");