-- Post-quantum directory signatures (mldsa65-ed25519) next to the Ed25519
-- ones: keyrings get a version (1 Ed25519 at /api/v2/keys, 2 hybrid at
-- /api/v3/keys), signing keys their algorithm, and each version a second
-- signature over its release v2 statement. Filled when a hybrid key signs.
ALTER TABLE `keyrings` ADD `version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `signing_keys` ADD `alg` text DEFAULT 'ed25519' NOT NULL;--> statement-breakpoint
ALTER TABLE `extension_versions` ADD `hybrid_signature` text;--> statement-breakpoint
ALTER TABLE `extension_versions` ADD `hybrid_signing_key_id` text;--> statement-breakpoint
ALTER TABLE `extension_versions` ADD `hybrid_signed_statement` text;
