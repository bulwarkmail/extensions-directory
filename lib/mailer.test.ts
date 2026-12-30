import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "@/tests/fixtures/seed";
import { db } from "./db/client";
import { notifications } from "./db/schema";
import { queueNotification } from "./notify";
import * as webhooksMod from "./webhooks";
import { renderMessage, sendPending, setTransport } from "./mailer";

beforeAll(seed);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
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
    vi.spyOn(console, "warn").mockImplementation(() => {});
    later(240);
    for (let i = 0; i < 5; i++) await queueNotification("author-alice", "submission.approved", { slug: "jitsi-meet", version: `3.0.${i}` });
    let sent = 0;
    setTransport({ sendMail: async () => { sent++; return {}; } } as never);
    expect(await sendPending(2)).toBe(2);
    expect(await sendPending()).toBe(1);
    expect(await sendPending()).toBe(0);
    later(61);
    expect(await sendPending()).toBe(2);
    expect(sent).toBe(5);
  });

  it("asks a mail server that does not answer once a run, and goes on when it refuses only one mail", async () => {
    later(600);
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
