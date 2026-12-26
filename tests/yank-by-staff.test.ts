// Who may undo a withdrawal, and what 0011 reads from the audit log for
// versions that were withdrawn before it.
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import * as s from "@/lib/db/schema";
import { v2Routes } from "@/lib/api/v2";

const call = async (path: string, userId: string, body: unknown = {}) => {
  const route = v2Routes.find((r) => r.method === "POST" && r.path === path)!;
  const user = db.select().from(s.authors).where(eq(s.authors.id, userId)).get()!;
  const request = new Request("http://x/", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return route.handler({ request, params: { slug: "jitsi-meet", version: "1.10.0" }, query: new URLSearchParams(), user, ipHash: "x" } as never);
};
const yank = "/extensions/:slug/versions/:version/yank";
const unyank = "/extensions/:slug/versions/:version/unyank";
const row = () => db.select().from(s.extensionVersions).where(eq(s.extensionVersions.version, "1.10.0")).all()[0];

beforeAll(async () => {
  await seed();
  await db.insert(s.authors).values([
    { id: "staff", githubId: 9001, githubLogin: "staff", displayName: "Staff", role: "admin" },
    { id: "maint", githubId: 9002, githubLogin: "maint", displayName: "Maintainer" },
  ]);
  await db.insert(s.extensionMembers).values({ extensionId: "ext-jitsi", authorId: "maint", role: "maintainer" });
});

describe("withdrawn versions", () => {
  it("lets a maintainer restore what a maintainer withdrew", async () => {
    await call(yank, "maint", { reason: "Broken build" });
    await call(unyank, "maint");
    expect(row().yankedAt).toBeNull();
  });

  it("keeps a staff withdrawal until staff restore it", async () => {
    await call(yank, "staff", { reason: "Needs a fix" });
    await expect(call(unyank, "maint")).rejects.toThrow(/staff withdrew this version: Needs a fix/);
    await expect(call(yank, "maint", { reason: "Another reason" })).rejects.toThrow(/staff withdrew/);
    expect(row()).toMatchObject({ yankReason: "Needs a fix", yankedBy: "staff" });
    await call(unyank, "staff");
    expect(row().yankedAt).toBeNull();
  });
});

describe("staff who also maintain the extension", () => {
  beforeAll(async () => {
    await db.insert(s.authors).values({ id: "both", githubId: 9003, githubLogin: "both", displayName: "Both", role: "admin" });
    await db.insert(s.extensionMembers).values({ extensionId: "ext-jitsi", authorId: "both", role: "owner" });
  });

  it("choose whether they withdraw as staff", async () => {
    await call(yank, "both", { reason: "Broken build" });
    await call(unyank, "maint");
    await call(yank, "both", { reason: "Needs a fix", asStaff: true });
    await expect(call(unyank, "maint")).rejects.toThrow(/staff withdrew/);
    await expect(call(yank, "maint", { reason: "Another reason", asStaff: true })).rejects.toThrow(/Only directory staff/);
    await call(unyank, "both");
    expect(row().yankedAt).toBeNull();
  });

  it("leaves a mark without a withdrawal out of account", async () => {
    // What an earlier release leaves behind after restoring a version.
    await db.update(s.extensionVersions).set({ yankedAt: null, yankedByStaff: true }).where(eq(s.extensionVersions.version, "1.10.0"));
    await call(yank, "maint", { reason: "Broken build" });
    expect(row().yankedByStaff).toBe(false);
  });
});

describe("0011_yanked_by_staff", () => {
  it("marks earlier staff withdrawals, also ones a maintainer wrote over", () => {
    const all = path.join(import.meta.dirname, "..", "drizzle", "migrations");
    const before = fs.mkdtempSync(path.join(os.tmpdir(), "extdir-migrations-"));
    fs.mkdirSync(path.join(before, "meta"));
    const journal = JSON.parse(fs.readFileSync(path.join(all, "meta", "_journal.json"), "utf8"));
    journal.entries = journal.entries.filter((e: { idx: number }) => e.idx <= 10);
    fs.writeFileSync(path.join(before, "meta", "_journal.json"), JSON.stringify(journal));
    for (const e of journal.entries) fs.copyFileSync(path.join(all, `${e.tag}.sql`), path.join(before, `${e.tag}.sql`));

    const old = new Database(path.join(before, "x.db"));
    old.pragma("foreign_keys = OFF");
    migrate(drizzle(old), { migrationsFolder: before });
    const version = old.prepare("insert into extension_versions (id, extension_id, version, bundle_path, bundle_size, bundle_sha256, manifest, permissions, yanked_at, created_at) values (?, 'e', ?, 'p', 1, 'h', '{}', '[]', 1, 1)");
    const log = old.prepare("insert into audit_log (at, actor_kind, action, target_kind, target_id) values (1, ?, ?, 'version', ?)");
    for (const id of ["staff", "overwritten", "own", "restored"]) version.run(id, id);
    log.run("admin", "version.yank", "staff");
    log.run("admin", "version.yank", "overwritten");
    log.run("author", "version.yank", "overwritten");
    log.run("author", "version.yank", "own");
    log.run("admin", "version.yank", "restored");
    log.run("author", "version.unyank", "restored");
    log.run("author", "version.yank", "restored");

    migrate(drizzle(old), { migrationsFolder: all });
    expect(old.prepare("select id from extension_versions where yanked_by_staff = 1 order by id").all()).toEqual([{ id: "overwritten" }, { id: "staff" }]);
  });
});
