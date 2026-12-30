import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "@/tests/fixtures/seed";
import { db } from "./db/client";
import { authors, notifications, webhooks } from "./db/schema";
import { queueNotification } from "./notify";
import * as webhooksMod from "./webhooks";
import { renderMessage, sendPending, setTransport } from "./mailer";

beforeAll(async () => {
  await seed();
  db.insert(authors).values({ id: "author-carol", githubId: 9003, githubLogin: "carol", displayName: "Carol", avatarUrl: "", email: "carol@example.com" } as never).run();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  db.delete(webhooks).run();
});
const hook = (authorId: string) => db.insert(webhooks).values({ authorId, url: "https://hooks.example.com/x", secret: "s", events: ["submission.approved"] }).run();
const later = (minutes: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + minutes * 60_000 });

describe("sendPending", () => {
  it("keeps notifications queued while SMTP is not set up", async () => {
    setTransport(null);
    await queueNotification("author-alice", "submission.approved", { slug: "jitsi-meet", version: "2.0.0", submissionId: "s1" });
    expect(await sendPending()).toBe(0);
    expect(db.select().from(notifications).all().every((n) => n.sentAt === null)).toBe(true);
  });

  it("sends them once it is, to the verified address, and marks them sent", async () => {
    const sent: { to: string; subject: string }[] = [];
    setTransport({ sendMail: async (m: { to: string; subject: string }) => { sent.push(m); return {}; } } as never);
    expect(await sendPending()).toBe(1);
    expect(sent).toEqual([expect.objectContaining({ to: "alice@example.com", subject: "jitsi-meet 2.0.0 is published" })]);
    expect(db.select().from(notifications).where(eq(notifications.authorId, "author-alice")).get()!.sentAt).not.toBeNull();
  });

  it("sends each notification only once when two sendPending runs overlap", async () => {
    await queueNotification("author-alice", "submission.approved", { slug: "jitsi-meet", version: "2.1.0", submissionId: "s2" });
    const sent: string[] = [];
    setTransport({
      sendMail: async (m: { subject: string }) => {
        await new Promise((r) => setTimeout(r, 40));
        sent.push(m.subject);
        return {};
      },
    } as never);
    const [a, b] = await Promise.all([sendPending(), sendPending()]);
    expect(a + b).toBe(1);
    expect(sent).toEqual(["jitsi-meet 2.1.0 is published"]);
  });

  it("calls webhooks once and at once, also when the mail server refuses the first try", async () => {
    await queueNotification("author-alice", "submission.approved", { slug: "jitsi-meet", version: "2.2.0", submissionId: "s3" });
    hook("author-alice");
    const spy = vi.spyOn(webhooksMod, "deliverWebhooks").mockResolvedValue(undefined);
    let tries = 0;
    setTransport({
      sendMail: async () => {
        tries++;
        if (tries === 1) throw new Error("temporary 451");
        return {};
      },
    } as never);
    try {
      expect(await sendPending()).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await sendPending()).toBe(0);
      expect(tries).toBe(1);
      later(6);
      expect(await sendPending()).toBe(1);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps to the hourly limit and sends the rest an hour later", async () => {
    vi.stubEnv("MAIL_HOURLY_LIMIT", "3");
    const spy = vi.spyOn(webhooksMod, "deliverWebhooks").mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.delete(notifications).run();
    for (const id of ["author-alice", "author-bob", "author-carol"]) hook(id);
    const to = ["author-alice", "author-bob", "author-carol", "author-alice", "author-bob"];
    for (let i = 0; i < 5; i++) await queueNotification(to[i], "submission.approved", { slug: "jitsi-meet", version: `3.0.${i}` });
    let sent = 0;
    setTransport({ sendMail: async () => { sent++; return {}; } } as never);
    expect(await sendPending(2)).toBe(2);
    expect(await sendPending()).toBe(1);
    expect(await sendPending()).toBe(0);
    expect(spy).toHaveBeenCalledTimes(5);
    later(61);
    expect(await sendPending()).toBe(2);
    expect(sent).toBe(5);
    expect(spy).toHaveBeenCalledTimes(5);
    spy.mockRestore();
  });

  it("leaves room for others beside one busy author, and sends urgent mail first", async () => {
    vi.stubEnv("MAIL_HOURLY_LIMIT", "6");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.delete(notifications).run();
    const sent: string[] = [];
    setTransport({ sendMail: async (m: { to: string; subject: string }) => { sent.push(`${m.to.split("@")[0]}: ${m.subject}`); return {}; } } as never);
    for (let i = 0; i < 4; i++) await queueNotification("author-alice", "submission.approved", { slug: "a", version: `${i}` });
    expect(await sendPending()).toBe(2);
    expect(await sendPending()).toBe(0);
    await queueNotification("author-bob", "submission.approved", { slug: "b", version: "1" });
    await queueNotification("author-alice", "report.malware", { slug: "c", details: "x" });
    expect(await sendPending()).toBe(2);
    expect(sent).toEqual(["alice: a 0 is published", "alice: a 1 is published", "alice: Malware report: c", "bob: b 1 is published"]);
    later(61);
    expect(await sendPending()).toBe(2);
  });

  it("stops calling webhooks after a while and lets the authors take turns", async () => {
    db.delete(notifications).run();
    for (const [i, id] of ["slow-1", "slow-2", "quick", "none"].entries()) {
      db.insert(authors).values({ id, githubId: 9100 + i, githubLogin: id, displayName: id, avatarUrl: "", email: `${id}@example.com` } as never).run();
      if (id !== "none") hook(id);
    }
    later(0);
    const called: string[] = [];
    const spy = vi.spyOn(webhooksMod, "deliverWebhooks").mockImplementation(async (id, _kind, p) => {
      called.push(`${id} ${p.version}`);
      if (id !== "quick") vi.setSystemTime(Date.now() + 10_000);
    });
    const mails: string[] = [];
    setTransport({ sendMail: async (m: { to: string }) => { mails.push(m.to.split("@")[0]); return {}; } } as never);
    const queue = (id: string, version: string, at: number) =>
      db.insert(notifications).values({ authorId: id, kind: "submission.approved", payload: { slug: "x", version }, createdAt: new Date(at * 1000) }).run();
    for (const v of [1, 2, 3]) { queue("slow-1", String(v), v * 2); queue("slow-2", String(v), v * 2 + 1); }
    queue("quick", "1", 100);
    queue("none", "1", 101);
    await sendPending();
    expect(called).toEqual(["slow-1 1", "slow-2 1"]);
    // No webhook of their own to wait for.
    expect(mails).toContain("none");
    await sendPending();
    expect(called.slice(2)).toEqual(["quick 1", "slow-1 2", "slow-2 2"]);
    expect(mails).toContain("quick");
    for (let i = 0; i < 2; i++) await sendPending();
    expect(called.toSorted()).toEqual(["quick 1", "slow-1 1", "slow-1 2", "slow-1 3", "slow-2 1", "slow-2 2", "slow-2 3"]);
    expect(mails).toHaveLength(8);
    spy.mockRestore();
  });

  it("does not count notifications that need no mail", async () => {
    vi.stubEnv("MAIL_HOURLY_LIMIT", "3");
    db.delete(notifications).run();
    db.update(authors).set({ notifyEmail: false }).where(eq(authors.id, "author-bob")).run();
    for (let i = 0; i < 4; i++) await queueNotification("author-bob", "submission.approved", { slug: "b", version: `2.${i}` });
    let sent = 0;
    setTransport({ sendMail: async () => { sent++; return {}; } } as never);
    for (let i = 0; i < 2; i++) expect(await sendPending()).toBe(0);
    await queueNotification("author-carol", "submission.approved", { slug: "d", version: "1" });
    expect(await sendPending()).toBe(1);
    expect(sent).toBe(1);
    expect(db.select().from(notifications).all().filter((n) => !n.sentAt)).toEqual([]);
  });

  it("asks a mail server that does not answer once a run, and goes on when it refuses only one mail", async () => {
    db.delete(notifications).run();
    for (let i = 0; i < 3; i++) await queueNotification("author-alice", "submission.approved", { slug: "jitsi-meet", version: `4.0.${i}` });
    let tries = 0;
    setTransport({ sendMail: async () => { tries++; throw new Error("connect ETIMEDOUT"); } } as never);
    expect(await sendPending()).toBe(0);
    expect(tries).toBe(1);
    setTransport({ sendMail: async () => { if (++tries === 2) throw Object.assign(new Error("452 later"), { responseCode: 452 }); return {}; } } as never);
    expect(await sendPending()).toBe(1);
    expect(tries).toBe(3);
  });

  it("has a message for every kind it queues", () => {
    for (const kind of ["submission.awaiting_review", "submission.approved", "submission.rejected", "submission.build_failed", "submission.blocked",
      "text_change.approved", "text_change.rejected", "reservation.expiring", "reservation.released", "token.revoked", "advisory.published", "report.malware"]) {
      expect(renderMessage(kind, { slug: "x" }), kind).not.toBeNull();
    }
  });
});
