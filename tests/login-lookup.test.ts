// Which account a GitHub login means, when adding members and transferring.
import { beforeAll, expect, it } from "vitest";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import * as s from "@/lib/db/schema";
import { addMember, extensionOr404, membersOf, transferExtension } from "@/lib/lifecycle";
import { addOrgMember, orgOr404 } from "@/lib/orgs";

const staff = { kind: "admin" as const, id: "staff" };

beforeAll(async () => {
  await seed();
  await db.insert(s.authors).values([
    { id: "carol-a", githubId: 9001, githubLogin: "Carol", displayName: "Carol A" },
    { id: "carol-b", githubId: 9002, githubLogin: "carol", displayName: "Carol B" },
    { id: "club", githubId: 9003, githubLogin: "club", displayName: "Club", kind: "org" },
    { id: "team", githubId: 9004, githubLogin: "Carol", displayName: "Carol Org", kind: "org" },
  ]);
});

it("asks for the GitHub number when two people share a login, in any capitals", async () => {
  const ext = extensionOr404("jitsi-meet");
  const asks = /as #<number>/;
  for (const login of ["Carol", "CAROL"]) {
    await expect(addMember(ext, login, "owner", staff)).rejects.toThrow(asks);
    await expect(addOrgMember(orgOr404("club"), login, "member", staff)).rejects.toThrow(asks);
  }
  await addMember(ext, "#9002", "owner", staff);
  expect(membersOf(ext.id).filter((m) => m.name.startsWith("Carol")).map((m) => m.authorId)).toEqual(["carol-b"]);
});

it("transfers to the organization of that name", async () => {
  await transferExtension(extensionOr404("jitsi-meet"), "carol", staff);
  expect(extensionOr404("jitsi-meet").authorId).toBe("team");
});
