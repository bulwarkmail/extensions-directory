// Sends queued notifications (lib/notify.ts) by email and to webhooks. Runs
// in the worker. Email goes to the address GitHub reports as the author's
// verified primary address, from MAIL_FROM through SMTP_*, and never more than
// MAIL_HOURLY_LIMIT an hour: what is over it waits in the queue.
import { and, asc, count, eq, gt, isNull, lt, sql } from "drizzle-orm";
import nodemailer, { type Transporter } from "nodemailer";
import { db } from "./db/client";
import { authors, notifications } from "./db/schema";
import { deliverWebhooks } from "./webhooks";

const SITE = () => process.env.NEXT_PUBLIC_SITE_URL || "https://extensions.bulwarkmail.org";
const MAX_ATTEMPTS = 5;
const SENDING_PREFIX = "sending:";
const SENDING_LEASE_SEC = 300;
const RETRY_PREFIX = "retry:";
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

/** How many may still go out in this hour. */
function sendsLeft(): number {
  const hourAgo = new Date(Date.now() - 3600_000);
  const sent = db.select({ n: count() }).from(notifications).where(gt(notifications.sentAt, hourAgo)).get()?.n ?? 0;
  return Math.max(0, hourlyLimit() - sent);
}

export async function sendPending(limit = 20): Promise<number> {
  // Without SMTP nothing is sent or marked: the queue waits until it is set up.
  if (!getTransport()) return 0;
  // A failed try waits for its time in the query, so it never takes the place of one that is due.
  const due = and(
    isNull(notifications.sentAt),
    lt(notifications.attempts, MAX_ATTEMPTS),
    sql`(${notifications.error} is null or substr(${notifications.error}, 1, ${RETRY_PREFIX.length}) <> ${RETRY_PREFIX}
      or cast(substr(${notifications.error}, ${RETRY_PREFIX.length + 1}) as integer) <= ${Math.floor(Date.now() / 1000)})`
  );
  const left = sendsLeft();
  if (left === 0) {
    const waiting = db.select({ n: count() }).from(notifications).where(due).get()?.n ?? 0;
    if (waiting) console.warn(`mail: ${hourlyLimit()} an hour reached, ${waiting} waiting`);
    return 0;
  }
  const rows = await db
    .select({ n: notifications, email: authors.email, notifyEmail: authors.notifyEmail, banned: authors.banned })
    .from(notifications)
    .innerJoin(authors, eq(authors.id, notifications.authorId))
    .where(due)
    .orderBy(asc(notifications.createdAt))
    .limit(Math.min(limit, left));
  let sent = 0;
  for (const { n, email, notifyEmail } of rows) {
    // Per row: with a slow mail server the last one starts minutes after the first.
    const nowSec = Math.floor(Date.now() / 1000);
    if (inFlight(n.error, nowSec)) continue;
    // Claim the row atomically so overlapping workers never send the same notification twice.
    const claimed = db
      .update(notifications)
      .set({ attempts: n.attempts + 1, error: `${SENDING_PREFIX}${nowSec}` })
      .where(
        and(
          eq(notifications.id, n.id),
          isNull(notifications.sentAt),
          eq(notifications.attempts, n.attempts),
          n.error === null ? isNull(notifications.error) : eq(notifications.error, n.error)
        )
      )
      .run();
    if (claimed.changes !== 1) continue;

    const message = renderMessage(n.kind, n.payload);
    let error: string | null = null;
    try {
      // Only with the first try, so a mail that is tried again calls no webhook twice, and
      // a mail server that is down holds none back. deliverWebhooks never throws.
      if (n.attempts === 0) await deliverWebhooks(n.authorId, n.kind, n.payload);
      const t = getTransport();
      if (message && email && notifyEmail && t) {
        if (sent && pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
        await t.sendMail({
          from: process.env.MAIL_FROM || "Bulwark Extensions <extensions@bulwarkmail.org>",
          to: email,
          subject: message.subject,
          text: `${message.text}\n-- \nBulwark Extensions. Replies reach the Bulwark team.\nChange email settings at ${SITE()}/dashboard/settings\n`,
          // Keeps out-of-office replies away.
          headers: { "Auto-Submitted": "auto-generated" },
        });
        sent++;
      } else if (message && notifyEmail && !email) {
        error = "no email address";
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      const wait = RETRY_WAIT_SEC[n.attempts];
      const stored = wait === undefined ? error : `${RETRY_PREFIX}${Math.floor(Date.now() / 1000) + wait}:${error}`;
      await db.update(notifications).set({ error: stored }).where(eq(notifications.id, n.id));
      // No answer at all: the next ones would only wait for the same server.
      if (!(err as { responseCode?: number }).responseCode) break;
      continue;
    }
    await db.update(notifications).set({ sentAt: new Date(), error }).where(eq(notifications.id, n.id));
  }
  return sent;
}
