-- Sign-in moved to the Bulwark account (Bulwark ID). Authors stay keyed by
-- their GitHub id; this remembers which Bulwark account signed in as each
-- author. Filled on the next sign-in, empty until then.
ALTER TABLE `authors` ADD `bulwark_sub` text;--> statement-breakpoint
CREATE UNIQUE INDEX `authors_bulwark_sub_unique` ON `authors` (`bulwark_sub`);
