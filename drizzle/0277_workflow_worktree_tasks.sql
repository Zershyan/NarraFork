PRAGMA foreign_keys=OFF;
--> statement-breakpoint
CREATE TABLE `workflow_worktree_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`root_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`source_id` text NOT NULL,
	`operation_id` text NOT NULL,
	`proposal` text NOT NULL,
	`options` text,
	`requirement` text,
	`title` text,
	`branch` text,
	`created_id` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`failure` text,
	`attempt` integer DEFAULT 0 NOT NULL,
	`queue_epoch` text NOT NULL,
	`queued_at` text NOT NULL,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`root_id`) REFERENCES `workflows`(`root_id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`actor_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_id`) REFERENCES `narrators`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workflow_worktree_tasks_operation_id_unique` ON `workflow_worktree_tasks` (`operation_id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_worktree_task_scope` ON `workflow_worktree_tasks` (`root_id`,`actor_id`,`updated_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_worktree_task_queue` ON `workflow_worktree_tasks` (`status`,`queued_at`,`id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_worktree_task_actor` ON `workflow_worktree_tasks` (`actor_id`);
--> statement-breakpoint
CREATE INDEX `idx_workflow_worktree_task_result` ON `workflow_worktree_tasks` (`created_id`);
--> statement-breakpoint
PRAGMA foreign_keys=ON;
