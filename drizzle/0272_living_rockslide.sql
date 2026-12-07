PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `workflow_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`narrator_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`locale` text NOT NULL,
	`input` text NOT NULL,
	`output` text NOT NULL,
	`chain_json` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`sent` integer DEFAULT 0 NOT NULL,
	`error` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`id`) REFERENCES `narrator_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`narrator_id`) REFERENCES `workflow_members`(`narrator_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_check_root_created` ON `workflow_checks` (`root_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_check_queue` ON `workflow_checks` (`status`,`created_at`);
--> statement-breakpoint
CREATE TABLE `workflow_deliveries` (
	`check_id` text NOT NULL,
	`edge_id` text NOT NULL,
	`edge_revision` integer NOT NULL,
	`recipient_id` text NOT NULL,
	`recipient_message_id` text,
	`chain_id` text NOT NULL,
	`text` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	PRIMARY KEY(`check_id`, `edge_id`),
	FOREIGN KEY (`check_id`) REFERENCES `workflow_checks`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_delivery_chain_edge` ON `workflow_deliveries` (`chain_id`,`edge_id`);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_delivery_message` ON `workflow_deliveries` (`recipient_message_id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_delivery_pending` ON `workflow_deliveries` (`state`,`check_id`);
--> statement-breakpoint
CREATE TABLE `workflow_edge_types` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`name` text NOT NULL,
	`name_fold` text NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_type_name` ON `workflow_edge_types` (`root_id`,`name_fold`);
--> statement-breakpoint
CREATE TABLE `workflow_edges` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`from_id` text NOT NULL,
	`to_id` text NOT NULL,
	`type_id` text,
	`prompt` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`from_id`) REFERENCES `workflow_members`(`narrator_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`to_id`) REFERENCES `workflow_members`(`narrator_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`type_id`) REFERENCES `workflow_edge_types`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "ck_workflow_edge_distinct" CHECK("workflow_edges"."from_id" <> "workflow_edges"."to_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_edge_direction` ON `workflow_edges` (`from_id`,`to_id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_edge_to` ON `workflow_edges` (`to_id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_edge_root` ON `workflow_edges` (`root_id`);
--> statement-breakpoint
CREATE TABLE `workflow_members` (
	`narrator_id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`registration` text,
	`path` text NOT NULL,
	`branch` text,
	`label` text,
	`state` text DEFAULT 'active' NOT NULL,
	`x` real DEFAULT 0 NOT NULL,
	`y` real DEFAULT 0 NOT NULL,
	FOREIGN KEY (`narrator_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_member_registration` ON `workflow_members` (`root_id`,`registration`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_member_root_state` ON `workflow_members` (`root_id`,`state`);
--> statement-breakpoint
CREATE TABLE `workflow_operations` (
	`id` text PRIMARY KEY NOT NULL,
	`actor_id` text NOT NULL,
	`scope_key` text NOT NULL,
	`kind` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`proposal` text NOT NULL,
	`result_id` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_operation_scope` ON `workflow_operations` (`scope_key`,`state`);
--> statement-breakpoint
CREATE TABLE `workflows` (
	`root_id` text PRIMARY KEY NOT NULL,
	`repository_key` text NOT NULL,
	`repository_path` text NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`git_state` text DEFAULT 'ready' NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_repository` ON `workflows` (`repository_key`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
