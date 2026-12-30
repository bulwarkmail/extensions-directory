// 0012_one_slate applied to a database with both Slate entries like
// production's, and to databases where one of them isn't as expected.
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

/** Both entries as they are on the site, changed by `setup`, then every migration. */
function migrated(setup: (db: Database.Database) => void = () => {}): Database.Database {
  const db = new Database(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "extdir-migration-")), "x.db"));
  migrate(drizzle(db), { migrationsFolder: migrationsUpTo(3) });
  db.prepare("insert into authors (id, github_id, github_login, display_name, role, created_at, updated_at) values (?, 100, 'rathlinus', 'Linus Rath', 'super_admin', 1, 1)").run(LINUS);
  migrate(drizzle(db), { migrationsFolder: migrationsUpTo(11) });
  db.prepare("insert into authors (id, github_id, github_login, display_name, created_at, updated_at) values ('l4kr', 73653844, 'l4kr', 'l4kr', 1, 1)").run();
  const ext = db.prepare("insert into extensions (id, slug, name, type, author_id, description, github_repo, subpath, source_repo_id, status, total_downloads, created_at, updated_at) values (?, ?, 'Theme', 'theme', ?, 'd', ?, ?, ?, 'approved', ?, 10, 20)");
  ext.run("e-slate", "slate", ORG, "bulwarkmail/themes", "slate", "1191052400", 26);
  ext.run("e-nord", "nord", ORG, "bulwarkmail/themes", "nord", "1191052400", 34);
  ext.run("e-l4kr", "l4kr-slate", "l4kr", "l4kr/bulwark-slate", "", "555", 0);
  const member = db.prepare("insert into extension_members (extension_id, author_id, role, created_at) values (?, ?, 'owner', 1)");
  member.run("e-slate", LINUS);
  member.run("e-l4kr", "l4kr");
  const pub = db.prepare("insert into publishers (id, extension_id, provider, repository, repository_id, repository_owner_id, workflow_path, environment, subpath, allowed_refs, created_by, created_at) values (?, ?, 'github', ?, ?, ?, '.github/workflows/publish.yml', ?, ?, 'tags', ?, 1)");
  pub.run("p-org", "e-slate", "bulwarkmail/themes", "1191052400", "266882946", "extensions", "slate", LINUS);
  pub.run("p-nord", "e-nord", "bulwarkmail/themes", "1191052400", "266882946", "extensions", "nord", LINUS);
  pub.run("p-l4kr", "e-l4kr", "l4kr/bulwark-slate", "555", "73653844", null, "", "l4kr");
  setup(db);
  migrate(drizzle(db), { migrationsFolder: MIGRATIONS });
  return db;
}

const entry = (db: Database.Database, slug: string) =>
  db.prepare("select author_id, github_repo, subpath, source_repo_id, status, total_downloads, replacement_slug from extensions where slug = ?").get(slug);
const publishers = (db: Database.Database) => db.prepare("select id, extension_id from publishers where id like 'p-%' order by id").all();

describe("0012_one_slate", () => {
  it("makes slate l4kr's, with its downloads, and archives l4kr-slate in its favour", () => {
    const db = migrated();
    expect(entry(db, "slate")).toEqual({ author_id: "l4kr", github_repo: "l4kr/bulwark-slate", subpath: "", source_repo_id: "555", status: "approved", total_downloads: 26, replacement_slug: null });
    expect(entry(db, "l4kr-slate")).toMatchObject({ author_id: "l4kr", status: "archived", replacement_slug: "slate" });
    expect(db.prepare("select author_id, role from extension_members where extension_id = 'e-slate'").all()).toEqual([{ author_id: "l4kr", role: "owner" }]);
    expect(publishers(db)).toEqual([{ id: "p-l4kr", extension_id: "e-slate" }, { id: "p-nord", extension_id: "e-nord" }]);
    expect(db.prepare("select action, target_id from audit_log where actor_kind = 'system' and target_id in ('e-slate', 'e-l4kr') order by id").all()).toEqual([
      { action: "extension.transfer", target_id: "e-slate" }, { action: "extension.source", target_id: "e-slate" }, { action: "extension.archive", target_id: "e-l4kr" },
    ]);
    expect(db.prepare("select name from sqlite_master where name = '__one_slate'").get()).toBeUndefined();
  });

  it.each([
    ["slate no longer belongs to the organization", "update extensions set author_id = 'l4kr' where slug = 'slate'"],
    ["l4kr-slate is gone", "update extensions set slug = 'other' where slug = 'l4kr-slate'"],
    ["l4kr-slate belongs to someone else", `update extensions set author_id = '${LINUS}' where slug = 'l4kr-slate'`],
  ])("changes nothing when %s", (_, change) => {
    const before: unknown[] = [];
    const read = (db: Database.Database) => [db.prepare("select * from extensions where id in ('e-slate', 'e-l4kr') order by id").all(), db.prepare("select * from extension_members order by extension_id, author_id").all(), publishers(db)];
    const db = migrated((d) => { d.prepare(change).run(); before.push(...read(d)); });
    expect(read(db)).toEqual(before);
  });
});
