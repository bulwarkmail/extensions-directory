// Sends queued notifications (lib/notify.ts) by email and to webhooks. Runs
// in the worker. Email goes to the address GitHub reports as the author's
// verified primary address, from MAIL_FROM through SMTP_*, and never more than
// MAIL_HOURLY_LIMIT an hour, a third of it to one author: what is over that
// waits in the queue. Malware reports and advisories go first.
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, lt, min, notInArray, or, sql } from "drizzle-orm";
import nodemailer, { type Transporter } from "nodemailer";
import { db } from "./db/client";
import { authors, notifications, webhooks } from "./db/schema";
import { deliverWebhooks } from "./webhooks";

const SITE = () => process.env.NEXT_PUBLIC_SITE_URL || "https://extensions.bulwarkmail.org";
const MAX_ATTEMPTS = 5;
const SENDING_PREFIX = "sending:";
const SENDING_LEASE_SEC = 300;
const RETRY_PREFIX = "retry:";
/** The webhooks were called, the mail is next. */
const MAIL_NEXT = "mail next";
/** One call takes up to 10 more seconds. */
const WEBHOOK_STEP_MS = 20_000;
const URGENT = ["report.malware", "advisory.published"];
/** Wait after the first, second, ... failed try. The mail server's own limits last an hour. */
const RETRY_WAIT_SEC = [300, 1200, 4800, 19200];
const DEFAULT_HOURLY_LIMIT = 60;
/** The mail server drops a client that connects more than five times a second. */
let pauseMs = 1000;

type Payload = Record<string, unknown>;

export function renderMessage(kind: string, p: Payload): { subject: string; text: string } | null {
  const name = `${p.slug ?? "your extension"}${p.version ? ` ${p.version}` : ""}`;
  const link = p.submissionId ? `${SITE()}/dashboard/submissions/${p.submissionId}` : `${SITE()}/dashboard`;
  switch (kind) {
    case "submission.awaiting_review":
      return { subject: `${name} is waiting for review`, text: `${name} was built and passed the checks. A reviewer will look at it soon.\n\n${link}\n` };
    case "submission.approved":
      return { subject: `${name} is published`, text: `${name} was approved and is now available in the directory.${p.notes ? `\n\nReviewer notes:\n${p.notes}` : ""}\n\n${link}\n` };
    case "submission.rejected":
      return { subject: `${name} was not approved`, text: `A reviewer did not approve ${name}.\n\nReviewer notes:\n${p.notes ?? "(none)"}\n\n${link}\n` };
    case "submission.build_failed":
      return { subject: `${name} could not be built`, text: `The directory could not build ${name}:\n\n${p.error ?? ""}\n\nThe build log is on the submission page:\n${link}\n` };
    case "submission.blocked":
      return { subject: `${name} did not pass the checks`, text: `${name} was built but did not pass the checks:\n\n${p.error ?? ""}\n\n${link}\n` };
    case "text_change.approved":
      return { subject: `Your change to ${name} is live`, text: `A reviewer approved your change to the ${p.field} of ${name}.\n\n${SITE()}/extension/${p.slug}\n` };
    case "text_change.rejected":
      return { subject: `Your change to ${name} was not approved`, text: `A reviewer did not approve your change to the ${p.field} of ${name}.\n\nReviewer notes:\n${p.notes ?? "(none)"}\n` };
    case "reservation.expiring":
      return { subject: `${p.slug} will be released in 7 days`, text: `You reserved the name "${p.slug}" but no version has been published. Unless a version is submitted, the name is released on ${p.releaseOn}.\n\n${SITE()}/dashboard\n` };
    case "reservation.released":
      return { subject: `${p.slug} was released`, text: `No version of "${p.slug}" was published within 90 days, so the name was released.\n` };
    case "token.revoked":
      return { subject: `API token "${p.name}" was revoked`, text: `The API token "${p.name}" (${p.prefix}…) was revoked${p.reason ? `: ${p.reason}` : ""}.\n\n${SITE()}/dashboard/tokens\n` };
    case "report.malware":
      return { subject: `Malware report: ${p.slug}`, text: `Someone reported ${p.slug} as malware:\n\n${p.details}\n\n${SITE()}/admin/reports\n` };
    case "advisory.published":
      return { subject: `Security advisory for ${name}`, text: `${p.id}: ${p.summary}\n\n${SITE()}/extension/${p.slug}\n` };
    default:
      return null;
  }
}

let transport: Transporter | null | undefined;
function getTransport(): Transporter | null {
  if (transport !== undefined) return transport;
  const host = process.env.SMTP_HOST;
  transport = host
    ? nodemailer.createTransport({
        host,
        port: Number(process.env.SMTP_PORT || 465),
        secure: (process.env.SMTP_PORT || "465") === "465",
        // The worker builds nothing while it waits for the mail server.
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 30_000,
        auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD } : undefined,
      })
    : null;
  return transport;
}

/** For tests. */
export function setTransport(t: Transporter | null): void {
  transport = t;
  pauseMs = 0;
}

function inFlight(error: string | null, nowSec: number): boolean {
  if (!error || !error.startsWith(SENDING_PREFIX)) return false;
  const started = Number(error.slice(SENDING_PREFIX.length));
  return Number.isFinite(started) && started <= nowSec + 60 && nowSec - started < SENDING_LEASE_SEC;
}

function hourlyLimit(): number {
  const raw = process.env.MAIL_HOURLY_LIMIT?.trim();
  return raw && /^\d+$/.test(raw) ? Number(raw) : DEFAULT_HOURLY_LIMIT;
}

/** Mails that went out in the last hour, by author. Rows that needed none carry an error. */
function sentThisHour(): Map<string, number> {
  const hourAgo = new Date(Date.now() - 3600_000);
  const rows = db.select({ id: notifications.authorId, n: count() }).from(notifications)
    .where(and(gt(notifications.sentAt, hourAgo), isNull(notifications.error))).groupBy(notifications.authorId).all();
  return new Map(rows.map((r) => [r.id, r.n]));
}

/** Changes a waiting row only if nobody else did since it was read. */
function claim(n: typeof notifications.$inferSelect, set: Partial<typeof notifications.$inferInsert>): boolean {
  return db.update(notifications).set(set).where(and(
    eq(notifications.id, n.id),
    isNull(notifications.sentAt),
    eq(notifications.attempts, n.attempts),
    n.error === null ? isNull(notifications.error) : eq(notifications.error, n.error)
  )).run().changes === 1;
}

/** When an author's webhooks were last called, so the authors take turns across runs. */
const lastCalled = new Map<string, number>();

/**
 * Calls the webhooks of new notifications, once and whatever the mail does. One notification
 * per author at a time, first for whoever waited longest since their last one. No new one
 * starts after WEBHOOK_STEP_MS; the rest waits for the next run.
 */
async function sendWebhooks(): Promise<void> {
  const fresh = and(isNull(notifications.sentAt), isNull(notifications.error), eq(notifications.attempts, 0));
  db.update(notifications).set({ error: MAIL_NEXT }).where(and(fresh, sql`not exists (
    select 1 from ${webhooks} w, json_each(w.events) e
    where w.author_id = ${notifications.authorId} and w.disabled_at is null and e.value = ${notifications.kind})`)).run();
  const end = Date.now() + WEBHOOK_STEP_MS;
  for (;;) {
    const waiting = db.select({ id: notifications.authorId, since: min(notifications.createdAt) })
      .from(notifications).where(fresh).groupBy(notifications.authorId).orderBy(min(notifications.createdAt)).all();
    if (!waiting.length) return;
    waiting.sort((a, b) => (lastCalled.get(a.id) ?? 0) - (lastCalled.get(b.id) ?? 0));
    for (const { id } of waiting) {
      if (Date.now() >= end) return;
      const n = db.select().from(notifications).where(and(fresh, eq(notifications.authorId, id)))
        .orderBy(asc(notifications.createdAt)).limit(1).get();
      if (!n || !claim(n, { error: MAIL_NEXT })) continue;
      await deliverWebhooks(n.authorId, n.kind, n.payload);
      lastCalled.set(id, Date.now());
    }
  }
}

export async function sendPending(limit = 20): Promise<number> {
  // Without SMTP nothing is sent or marked: the queue waits until it is set up.
  if (!getTransport()) return 0;
  await sendWebhooks();

  const total = hourlyLimit();
  const share = Math.max(1, Math.floor(total / 3));
  const byAuthor = sentThisHour();
  const left = total - [...byAuthor.values()].reduce((x, y) => x + y, 0);
  const full = [...byAuthor].filter(([, n]) => n >= share).map(([id]) => id);
  const urgent = inArray(notifications.kind, URGENT);
  const due = and(
    isNull(notifications.sentAt),
    lt(notifications.attempts, MAX_ATTEMPTS),
    // Null is a new one whose webhooks come first. A failed try waits for its time here, so it
    // never takes the place of one that is due.
    isNotNull(notifications.error),
    sql`(substr(${notifications.error}, 1, ${RETRY_PREFIX.length}) <> ${RETRY_PREFIX}
      or cast(substr(${notifications.error}, ${RETRY_PREFIX.length + 1}) as integer) <= ${Math.floor(Date.now() / 1000)})`
  );
  if (left <= 0) {
    const waiting = db.select({ n: count() }).from(notifications).where(due).get()?.n ?? 0;
    if (waiting) console.warn(`mail: ${total} an hour reached, ${waiting} waiting`);
    return 0;
  }
  const rows = await db
    .select({ n: notifications, email: authors.email, notifyEmail: authors.notifyEmail })
    .from(notifications)
    .innerJoin(authors, eq(authors.id, notifications.authorId))
    .where(and(due, full.length ? or(urgent, notInArray(notifications.authorId, full)) : undefined))
    .orderBy(desc(urgent), asc(notifications.createdAt))
    .limit(Math.min(limit, left));
  let sent = 0;
  let tried = false;
  for (const { n, email, notifyEmail } of rows) {
    const mine = byAuthor.get(n.authorId) ?? 0;
    if (mine >= share && !URGENT.includes(n.kind)) continue;
    // Per row: with a slow mail server the last one starts minutes after the first.
    const nowSec = Math.floor(Date.now() / 1000);
    if (inFlight(n.error, nowSec)) continue;
    // Claim the row atomically so overlapping workers never send the same notification twice.
    if (!claim(n, { attempts: n.attempts + 1, error: `${SENDING_PREFIX}${nowSec}` })) continue;

    const message = renderMessage(n.kind, n.payload);
    const t = getTransport();
    if (!message || !notifyEmail || !email || !t) {
      const why = !message ? "no mail for this kind" : !notifyEmail ? "mail switched off" : "no email address";
      await db.update(notifications).set({ sentAt: new Date(), error: why }).where(eq(notifications.id, n.id));
      continue;
    }
    if (tried && pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    tried = true;
    try {
      await t.sendMail({
        from: process.env.MAIL_FROM || "Bulwark Extensions <extensions@bulwarkmail.org>",
        to: email,
        subject: message.subject,
        text: `${message.text}\n-- \nBulwark Extensions. Replies reach the Bulwark team.\nChange email settings at ${SITE()}/dashboard/settings\n`,
        // Keeps out-of-office replies away.
        headers: { "Auto-Submitted": "auto-generated" },
      });
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      const wait = RETRY_WAIT_SEC[n.attempts];
      const stored = wait === undefined ? error : `${RETRY_PREFIX}${Math.floor(Date.now() / 1000) + wait}:${error}`;
      await db.update(notifications).set({ error: stored }).where(eq(notifications.id, n.id));
      // No answer at all: the next ones would only wait for the same server.
      if (!(err as { responseCode?: number }).responseCode) break;
      continue;
    }
    sent++;
    byAuthor.set(n.authorId, mine + 1);
    await db.update(notifications).set({ sentAt: new Date(), error: null }).where(eq(notifications.id, n.id));
  }
  return sent;
}
