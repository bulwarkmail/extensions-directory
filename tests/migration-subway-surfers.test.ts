// 0013_subway_surfers_source applied to the entry as it is in production, and
// to one that has another owner or source.
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { describe, expect, it } from "vitest";

const MIGRATIONS = path.join(import.meta.dirname, "..", "drizzle", "migrations");
const ORG = "e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4";
const LINUS = "b99d8e35-0a4a-49da-b768-689c7125bd3c";

function migrationsUpTo(idx: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "extdir-migrations-"));
  fs.mkdirSync(path.join(dir, "meta"));
  const journal = JSON.parse(fs.readFileSync(path.join(MIGRATIONS, "meta", "_journal.json"), "utf8"));
  journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= idx);
  fs.writeFileSync(path.join(dir, "meta", "_journal.json"), JSON.stringify(journal));
  for (const e of journal.entries) fs.copyFileSync(path.join(MIGRATIONS, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
  return dir;
}

function migrated(owner: string, repo: string): Database.Database {
  const db = new Database(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "extdir-migration-")), "x.db"));
  migrate(drizzle(db), { migrationsFolder: migrationsUpTo(3) });
  db.prepare("insert into authors (id, github_id, github_login, display_name, role, created_at, updated_at) values (?, 100, 'rathlinus', 'Linus Rath', 'super_admin', 1, 1)").run(LINUS);
  migrate(drizzle(db), { migrationsFolder: migrationsUpTo(12) });
  db.prepare("insert into extensions (id, slug, name, type, plugin_type, author_id, description, github_repo, subpath, status, total_downloads, created_at, updated_at) values ('e-subway', 'subway-surfers', 'Subway Surfers', 'plugin', 'ui-extension', ?, 'd', ?, '', 'approved', 1776, 10, 20)").run(owner, repo);
  migrate(drizzle(db), { migrationsFolder: MIGRATIONS });
  return db;
}

const entry = (db: Database.Database) => db.prepare("select author_id, github_repo, subpath, source_repo_id, status, total_downloads from extensions where id = 'e-subway'").get();
const publishers = (db: Database.Database) => db.prepare("select repository, repository_id, workflow_path, environment, subpath, allowed_refs, created_by from publishers where extension_id = 'e-subway'").all();

describe("0013_subway_surfers_source", () => {
  it("builds the entry from the plugins repository, whose publish workflow may submit it", () => {
    const db = migrated(ORG, "rathlinus/subway-surfers-bulwark");
    expect(entry(db)).toEqual({ author_id: ORG, github_repo: "bulwarkmail/plugins", subpath: "subway-surfers", source_repo_id: "1191052237", status: "approved", total_downloads: 1776 });
    expect(publishers(db)).toEqual([{ repository: "bulwarkmail/plugins", repository_id: "1191052237", workflow_path: ".github/workflows/publish.yml", environment: "extensions", subpath: "subway-surfers", allowed_refs: "tags", created_by: LINUS }]);
    expect(db.prepare("select count(*) n from audit_log where action = 'extension.source' and target_id = 'e-subway'").get()).toEqual({ n: 1 });
  });

  it.each([[LINUS, "rathlinus/subway-surfers-bulwark"], [ORG, "someone/fork"]])("leaves an entry of %s from %s alone", (owner, repo) => {
    const db = migrated(owner, repo);
    expect(entry(db)).toMatchObject({ author_id: owner, github_repo: repo, subpath: "" });
    expect(publishers(db)).toEqual([]);
  });
});
