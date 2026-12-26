-- Who may undo a withdrawal: one made by staff stays until staff bring the
-- version back. Earlier rows are read from the audit log, counting yanks
-- since the last unyank.
ALTER TABLE `extension_versions` ADD `yanked_by_staff` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `extension_versions` SET `yanked_by_staff` = 1 WHERE `yanked_at` IS NOT NULL AND EXISTS (
  SELECT 1 FROM `audit_log` a WHERE a.`action` = 'version.yank' AND a.`target_id` = `extension_versions`.`id` AND a.`actor_kind` = 'admin'
    AND a.`id` > COALESCE((SELECT MAX(u.`id`) FROM `audit_log` u WHERE u.`action` = 'version.unyank' AND u.`target_id` = `extension_versions`.`id`), 0)
);
