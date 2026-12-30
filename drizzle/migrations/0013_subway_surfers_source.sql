-- subway-surfers moved from rathlinus/subway-surfers-bulwark into the plugins
-- repository of the Bulwark organization, which owns the entry already. It is
-- built from there now, and that repository's publish workflow may submit it,
-- like 0004 did for the others. Changes nothing when the entry isn't the
-- organization's or already has another source.
INSERT INTO `publishers` (`id`, `extension_id`, `provider`, `repository`, `repository_id`, `repository_owner_id`, `workflow_path`, `environment`, `subpath`, `allowed_refs`, `created_by`, `created_at`)
	SELECT lower(hex(randomblob(16))), e.`id`, 'github', 'bulwarkmail/plugins', '1191052237', '266882946', '.github/workflows/publish.yml', 'extensions', 'subway-surfers', 'tags', m.`author_id`, unixepoch()
	FROM `extensions` e
	JOIN `org_members` m ON m.`org_id` = e.`author_id` AND m.`author_id` = 'b99d8e35-0a4a-49da-b768-689c7125bd3c'
	WHERE e.`slug` = 'subway-surfers' AND e.`author_id` = 'e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4' AND lower(e.`github_repo`) = 'rathlinus/subway-surfers-bulwark'
		AND NOT EXISTS (SELECT 1 FROM `publishers` p WHERE p.`repository_id` = '1191052237' AND p.`workflow_path` = '.github/workflows/publish.yml' AND p.`subpath` = 'subway-surfers');--> statement-breakpoint
INSERT INTO `audit_log` (`at`, `actor_kind`, `action`, `target_kind`, `target_id`, `details`)
	SELECT unixepoch(), 'system', 'extension.source', 'extension', `id`, json_object('slug', 'subway-surfers', 'from', json_object('repo', `github_repo`, 'subpath', `subpath`), 'to', json_object('repo', 'bulwarkmail/plugins', 'subpath', 'subway-surfers'))
	FROM `extensions` WHERE `slug` = 'subway-surfers' AND `author_id` = 'e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4' AND lower(`github_repo`) = 'rathlinus/subway-surfers-bulwark';--> statement-breakpoint
UPDATE `extensions` SET `github_repo` = 'bulwarkmail/plugins', `subpath` = 'subway-surfers', `source_host` = 'github.com', `source_repo_id` = '1191052237', `updated_at` = unixepoch()
	WHERE `slug` = 'subway-surfers' AND `author_id` = 'e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4' AND lower(`github_repo`) = 'rathlinus/subway-surfers-bulwark';
