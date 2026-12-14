PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `workflow_navigation_preferences` (
	`user_id` text NOT NULL,
	`root_id` text NOT NULL,
	`child_order` text NOT NULL,
	`pinned_children` text NOT NULL,
	`revision` integer NOT NULL,
	PRIMARY KEY(`user_id`, `root_id`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_navigation_root` ON `workflow_navigation_preferences` (`root_id`);
--> statement-breakpoint
CREATE TABLE `workflow_presets` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text,
	`user_id` text,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`name_key` text NOT NULL,
	`value` text NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "ck_workflow_preset_scope" CHECK(("workflow_presets"."root_id" is null) <> ("workflow_presets"."user_id" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_presets_root` ON `workflow_presets` (`root_id`,`kind`,`name_key`);
--> statement-breakpoint
CREATE UNIQUE INDEX `idx_workflow_presets_user` ON `workflow_presets` (`user_id`,`kind`,`name_key`);
--> statement-breakpoint
CREATE TABLE `__new_workflow_checks` (
	`id` text PRIMARY KEY NOT NULL,
	`source_message_id` text,
	`event` text,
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
	FOREIGN KEY (`source_message_id`) REFERENCES `narrator_messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`narrator_id`) REFERENCES `workflow_members`(`narrator_id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_workflow_checks`("id", "root_id", "narrator_id", "actor_id", "locale", "input", "output", "chain_json", "status", "sent", "error", "created_at") SELECT "id", "root_id", "narrator_id", "actor_id", "locale", "input", "output", "chain_json", "status", "sent", "error", "created_at" FROM `workflow_checks`;
--> statement-breakpoint
DROP TABLE `workflow_checks`;
--> statement-breakpoint
ALTER TABLE `__new_workflow_checks` RENAME TO `workflow_checks`;
--> statement-breakpoint
CREATE INDEX `idx_workflow_check_root_created` ON `workflow_checks` (`root_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_check_queue` ON `workflow_checks` (`status`,`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_check_source_message` ON `workflow_checks` (`source_message_id`);
--> statement-breakpoint
ALTER TABLE `workflow_edges` ADD `send_rule` text;
--> statement-breakpoint
ALTER TABLE `workflow_members` ADD `duties` text;
--> statement-breakpoint
ALTER TABLE `workflow_members` ADD `duty_revision` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
PRAGMA foreign_keys=ON;
