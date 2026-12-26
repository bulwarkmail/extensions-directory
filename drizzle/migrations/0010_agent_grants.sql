-- Lets agents reserve, review and approve the Bulwark organization's own
-- plugins through the Official extensions workflow (lib/official.ts). The
-- grant acts for the super admin who gave it, runs out, and can be revoked or
-- given again under /admin/tokens. The first one runs for 180 days and is only
-- added where rathlinus owns the organization.
CREATE TABLE `agent_grants` (
	`id` text PRIMARY KEY NOT NULL,
	`org_id` text NOT NULL,
	`created_by` text NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`revoked_by` text,
	FOREIGN KEY (`org_id`) REFERENCES `authors`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by`) REFERENCES `authors`(`id`) ON UPDATE no action ON DELETE no action
);--> statement-breakpoint
ALTER TABLE `submissions` ADD `review_run` text;--> statement-breakpoint
INSERT INTO `agent_grants` (`id`, `org_id`, `created_by`, `created_at`, `expires_at`)
	SELECT 'official-extensions', `org_id`, `author_id`, unixepoch(), unixepoch() + 180 * 86400 FROM `org_members`
	WHERE `org_id` = 'e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4' AND `author_id` = 'b99d8e35-0a4a-49da-b768-689c7125bd3c' AND `role` = 'owner';
