-- The Slate theme was listed twice: `slate`, which the Bulwark organization
-- published for its author l4kr, and `l4kr-slate`, which l4kr published. `slate`
-- keeps its address, versions and downloads and becomes l4kr's, built from
-- l4kr's repository by l4kr's trusted publisher. `l4kr-slate` is archived and
-- points to it. Everything hangs on the first row: without both entries in
-- that state, nothing changes.
CREATE TABLE `__one_slate` AS
	SELECT k.`id` AS `keep_id`, o.`id` AS `old_id`, o.`author_id` AS `author_id`, k.`author_id` AS `from_id`,
		k.`github_repo` AS `from_repo`, k.`subpath` AS `from_subpath`, o.`github_repo` AS `repo`, o.`subpath` AS `subpath`, o.`source_host` AS `host`, o.`source_repo_id` AS `repo_id`
	FROM `extensions` k
	JOIN `extensions` o ON o.`slug` = 'l4kr-slate' AND o.`status` = 'approved'
	JOIN `authors` a ON a.`id` = o.`author_id` AND lower(a.`github_login`) = 'l4kr' AND a.`kind` = 'user'
	WHERE k.`slug` = 'slate' AND k.`status` = 'approved' AND k.`author_id` = 'e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4';--> statement-breakpoint
UPDATE `submissions` SET `status` = 'withdrawn', `error` = 'Slate is one entry now: slate'
	WHERE `status` IN ('queued', 'awaiting_review') AND `extension_id` IN (SELECT `keep_id` FROM `__one_slate` UNION SELECT `old_id` FROM `__one_slate`);--> statement-breakpoint
DELETE FROM `publishers` WHERE `extension_id` IN (SELECT `keep_id` FROM `__one_slate`);--> statement-breakpoint
UPDATE `publishers` SET `extension_id` = (SELECT `keep_id` FROM `__one_slate`) WHERE `extension_id` IN (SELECT `old_id` FROM `__one_slate`);--> statement-breakpoint
DELETE FROM `extension_members` WHERE `extension_id` IN (SELECT `keep_id` FROM `__one_slate`);--> statement-breakpoint
INSERT INTO `extension_members` (`extension_id`, `author_id`, `role`, `created_at`)
	SELECT `keep_id`, `author_id`, 'owner', unixepoch() FROM `__one_slate`;--> statement-breakpoint
UPDATE `extensions` SET (`author_id`, `github_repo`, `subpath`, `source_host`, `source_repo_id`, `updated_at`) =
	(SELECT `author_id`, `repo`, `subpath`, `host`, `repo_id`, unixepoch() FROM `__one_slate`)
	WHERE `id` IN (SELECT `keep_id` FROM `__one_slate`);--> statement-breakpoint
UPDATE `extensions` SET `status` = 'archived', `deprecated_at` = unixepoch(), `replacement_slug` = 'slate', `updated_at` = unixepoch()
	WHERE `id` IN (SELECT `old_id` FROM `__one_slate`);--> statement-breakpoint
INSERT INTO `audit_log` (`at`, `actor_kind`, `action`, `target_kind`, `target_id`, `details`)
	SELECT unixepoch(), 'system', 'extension.transfer', 'extension', `keep_id`, json_object('slug', 'slate', 'from', 'bulwarkmail', 'to', 'l4kr', 'toKind', 'user') FROM `__one_slate`
	UNION ALL SELECT unixepoch(), 'system', 'extension.source', 'extension', `keep_id`, json_object('slug', 'slate', 'from', json_object('repo', `from_repo`, 'subpath', `from_subpath`), 'to', json_object('repo', `repo`, 'subpath', `subpath`)) FROM `__one_slate`
	UNION ALL SELECT unixepoch(), 'system', 'extension.archive', 'extension', `old_id`, json_object('slug', 'l4kr-slate', 'replacement', 'slate') FROM `__one_slate`;--> statement-breakpoint
DROP TABLE `__one_slate`;
