PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `workflow_context_summaries` (
	`target_id` text PRIMARY KEY NOT NULL,
	`source_id` text,
	`actor_id` text NOT NULL,
	`source_version` integer NOT NULL,
	`target_version` integer NOT NULL,
	`model` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`failure` text,
	`attempt` integer DEFAULT 0 NOT NULL,
	`queue_epoch` text NOT NULL,
	`queued_at` text NOT NULL,
	FOREIGN KEY (`target_id`) REFERENCES `workflow_members`(`narrator_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`source_id`) REFERENCES `workflow_members`(`narrator_id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `idx_workflow_context_summary_queue` ON `workflow_context_summaries` (`status`,`queued_at`,`target_id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_context_summary_source` ON `workflow_context_summaries` (`source_id`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
