import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { siteConfig } from "@/config/site";
import { isRecordId } from "@/lib/email/template-rules";
import { incompleteCheckoutEventKey, normalizeContactEmail } from "@/lib/email/marketing";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe";
import { EMAIL_MANUAL_MAX_CARTS, EMAIL_MANUAL_MAX_JOBS } from "@/lib/email/queue-policy";
import {
  assessCheckoutForReminder, buildIncompleteCheckoutMessage, CHECKOUT_SKIP_LABEL, INCOMPLETE_CHECKOUT_MAX_AGE_DAYS, INCOMPLETE_CHECKOUT_STEP, type CheckoutSkipReason,
} from "@/lib/email/incomplete-checkout-recovery-rules";
import { createCheckoutRecoveryUrl } from "@/lib/email/checkout-recovery-link";
import { readSnapshotLines } from "@/lib/checkout-recovery";
import { parseAbandonedHours } from "@/server/services/abandoned-cart.service";
import { getEmailTemplate } from "@/server/services/email-template.service";
import { getMarketingEligibility } from "@/server/services/email-marketing-eligibility.service";
import { ensureContactUnsubscribeLink } from "@/server/services/email-unsubscribe.service";
import { enqueueEmails } from "@/server/services/email-queue.service";
import { describeManualRun, runEmailQueueNow, type ManualRunReport } from "@/server/services/email-manual-run.service";
import { assertAdminActor, recordAudit } from "@/server/services/advance.service";
import { hasOrderSinceCheckout, hasRecentOtherKindRecovery, lockContactForRecovery } from "@/server/services/incomplete-checkout-guard.service";
import { logServerInfo, logServerWarning } from "@/lib/logger";

type Db = typeof prisma;
type Tx = Prisma.TransactionClient;
type EligibilityDb = NonNullable<Parameters<typeof getMarketingEligibility>[1]>["db"];
type Env = Record<string, string | undefined>;

/**
 * Incomplete-checkout reminder e-mails (P14, admin-triggered ONLY). The admin selects saved checkouts on /admin/incomplete-checkouts/reminders and clicks
 * "Send reminders"; that one request:
 *   1. re-checks the admin and RE-DERIVES every selected record from the database (still ACTIVE, no order matches it by user / e-mail / phone / checkout key, a valid
 *      saved e-mail, idle for the chosen period). The browser sends only record ids and the period; never an address, a message or an eligibility verdict;
 *   2. re-checks marketing eligibility NOW with the existing getMarketingEligibility (active contact + valid explicit MARKETING consent + no suppression). The
 *      checkout's own "save my progress" consent (consentAt) is not marketing consent and is never read; an address that is not already a consented contact is
 *      skipped, and NO contact is ever created from checkout data;
 *   3. skips a contact that recently got a recovery e-mail of the other kind (abandoned cart);
 *   4. in ONE transaction per record: writes the RecoveryEmail row (unique [eventKey, step]: one reminder per checkout record, also under concurrent clicks) and puts
 *      the personalised message, with the contact's own unsubscribe link, on the EXISTING EmailJob queue (kind "incomplete-checkout", unique dedupe key);
 *   5. runs ONE bounded, awaited batch of the EXISTING queue worker for exactly these jobs. The worker gates every reminder again right before SMTP
 *      (email-recovery-delivery.service) and marks it SENT only after the SMTP server accepted it.
 * Whatever did not fit in the batch stays PENDING and is sent by a later explicit click (Retry on the send queue page). Nothing here finds, queues, sends or
 * retries anything in the background.
 */

export type CheckoutReminderOutcome = {
  queued: number;
  skipped: { checkoutId: string; reason: CheckoutSkipReason; label: string }[];
  delivery: (ManualRunReport & { waiting: number }) | null;
};
export type CheckoutReminderFailure = { ok: false; code: string; message: string };
export type CheckoutReminderResult = ({ ok: true; message: string } & CheckoutReminderOutcome) | CheckoutReminderFailure;

const fail = (code: string, message: string): CheckoutReminderFailure => ({ ok: false, code, message });
const REMINDER_TEMPLATE_CATEGORIES: readonly string[] = ["RECOVERY", "MARKETING"];
const TX_OPTIONS = { timeout: 15_000, maxWait: 5_000 };
const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");
const elig = (db: Db) => db as unknown as EligibilityDb;

type RecordRow = {
  id: string; ownerKey: string; userId: string | null; status: string; email: string | null; phone: string | null; phoneNorm: string | null; customerName: string | null;
  items: unknown; itemCount: number; estimatedTotal: unknown; checkoutKey: string | null; orderId: string | null; createdAt: Date; lastActivityAt: Date;
};
const RECORD_SELECT = {
  id: true, ownerKey: true, userId: true, status: true, email: true, phone: true, phoneNorm: true, customerName: true, items: true, itemCount: true, estimatedTotal: true,
  checkoutKey: true, orderId: true, createdAt: true, lastActivityAt: true,
} as const;

/** The snapshot's lines that are still on sale RIGHT NOW (the snapshot's own flag is only as old as the last autosave). */
async function availableLines(db: Db, items: unknown) {
  const lines = readSnapshotLines(items);
  if (lines.length === 0) return { all: lines, available: [] as typeof lines };
  const products = (await db.product.findMany({ where: { id: { in: [...new Set(lines.map((l) => l.productId))] } }, select: { id: true, status: true } })) as { id: string; status: string }[];
  const live = new Set(products.filter((p) => p.status === "ACTIVE").map((p) => p.id));
  return { all: lines, available: lines.filter((l) => !l.unavailable && live.has(l.productId)) };
}

// ------------------------------------------------------------------------------------------------------------------------------- send

export async function adminSendIncompleteCheckoutReminders(
  adminId: unknown,
  input: { checkoutIds?: unknown; hours?: unknown; templateId?: unknown },
  opts: { db?: Db; now?: Date; unsubscribeEnv?: Env; smtpEnv?: Env; factory?: Parameters<typeof runEmailQueueNow>[0]["factory"]; startedAt?: number } = {},
): Promise<CheckoutReminderResult> {
  const startedAt = opts.startedAt ?? Date.now();
  const db = opts.db ?? prisma;
  let actor: string;
  try { actor = await assertAdminActor(db as unknown as Parameters<typeof assertAdminActor>[0], typeof adminId === "string" ? adminId : null); } catch { return fail("forbidden", "You are not authorised to do this."); }
  const now = opts.now ?? new Date();
  const env = opts.unsubscribeEnv ?? process.env;

  const raw = Array.isArray(input?.checkoutIds) ? input.checkoutIds : [];
  const ids = [...new Set(raw.filter((x): x is string => isRecordId(x)))];
  if (ids.length === 0) return fail("invalid_selection", "Select at least one checkout.");
  if (raw.length !== ids.length && raw.some((x) => !isRecordId(x))) return fail("invalid_selection", "The selection contains an invalid checkout.");
  if (ids.length > EMAIL_MANUAL_MAX_CARTS) return fail("too_many", `Select at most ${EMAIL_MANUAL_MAX_CARTS} checkouts per click.`);
  const hours = parseAbandonedHours(input.hours);

  // Nothing is queued without a working unsubscribe link: both the dedicated secret and the public https base URL must be usable.
  const unsubscribe = readUnsubscribeConfig(env);
  if (!unsubscribe.ok) return fail("unsubscribe_link_unavailable", "Unsubscribe links cannot be created (EMAIL_UNSUBSCRIBE_SECRET or NEXT_PUBLIC_APP_URL is not set correctly). Nothing was queued.");

  let template: { subject: string; textBody: string; htmlBody: string | null } | null = null;
  if (input.templateId !== undefined && input.templateId !== null && input.templateId !== "") {
    const t = await getEmailTemplate(input.templateId, { db });
    if (!t.ok || !t.template.isActive || !REMINDER_TEMPLATE_CATEGORIES.includes(t.template.category)) return fail("template_unavailable", "The chosen e-mail template is not available. Nothing was queued.");
    template = { subject: t.template.subject, textBody: t.template.textBody, htmlBody: t.template.htmlBody };
  }

  const skipped: CheckoutReminderOutcome["skipped"] = [];
  const jobIds: string[] = [];
  const skip = (checkoutId: string, reason: CheckoutSkipReason) => skipped.push({ checkoutId, reason, label: CHECKOUT_SKIP_LABEL[reason] });

  for (const checkoutId of ids) {
    try {
      const rec = (await db.incompleteCheckout.findUnique({ where: { id: checkoutId }, select: RECORD_SELECT })) as RecordRow | null;
      if (!rec) { skip(checkoutId, "not_found"); continue; }
      const orderedSince = await hasOrderSinceCheckout(db, rec);
      const verdict = assessCheckoutForReminder(rec.id, { status: rec.status, orderId: rec.orderId, email: rec.email, lastActivityAt: rec.lastActivityAt, orderedSince }, hours, now);
      if (!verdict.ok) { skip(checkoutId, verdict.reason); continue; }

      // Marketing eligibility NOW. Checkout activity, the typed address and consentAt grant nothing: no contact or no consent = not eligible.
      const eligible = await getMarketingEligibility(verdict.email, { db: elig(db), now });
      if (!eligible.eligible || !eligible.consentId) { skip(checkoutId, eligible.eligible ? "unverifiable" : (eligible.reason as CheckoutSkipReason)); continue; }

      const { available } = await availableLines(db, rec.items);
      if (available.length === 0) { skip(checkoutId, "nothing_available"); continue; }

      const res = await queueReminder(db, {
        checkoutId, eventKey: verdict.eventKey, email: verdict.email, consentId: eligible.consentId, lastActivityAt: verdict.lastActivityAt,
        items: available.map((l) => ({ name: l.name, variant: l.variant, quantity: l.quantity })), config: unsubscribe, env, now, template,
      });
      if (res.ok) jobIds.push(res.jobId); else skip(checkoutId, res.reason);
    } catch (error) {
      // One record's failure never stops the others; it simply was not queued and can be selected again.
      logServerWarning("incomplete_checkout.queue_failed", `Could not queue a reminder (${errName(error)})`, { checkoutId });
      skip(checkoutId, "not_queued");
    }
  }

  let delivery: CheckoutReminderOutcome["delivery"] = null;
  if (jobIds.length) {
    const report = await runEmailQueueNow({ startedAt, jobIds: jobIds.slice(0, EMAIL_MANUAL_MAX_JOBS * 2), db, env: opts.smtpEnv, factory: opts.factory, now, maxJobs: EMAIL_MANUAL_MAX_JOBS });
    let waiting = jobIds.length;
    try { waiting = await db.emailJob.count({ where: { id: { in: jobIds }, status: "PENDING" } }); } catch { /* informational */ }
    delivery = { ...report, waiting };
  }
  await recordAudit(db as unknown as Parameters<typeof recordAudit>[0], { actorId: actor, action: "incomplete_checkout.send_reminders", entityType: "RecoveryEmail", entityId: null, detail: { selected: ids.length, queued: jobIds.length, skipped: skipped.length, sent: delivery?.sent ?? 0, hours } }).catch(() => undefined);
  logServerInfo("incomplete_checkout.reminders", "Incomplete-checkout reminders handled by an admin click", { selected: ids.length, queued: jobIds.length, skipped: skipped.length, sent: delivery?.sent ?? 0 });

  const head = jobIds.length ? `${jobIds.length} reminder(s) queued.` : "No reminder was queued.";
  const skippedText = skipped.length ? ` ${skipped.length} checkout(s) skipped.` : "";
  const run = delivery ? ` ${describeManualRun(delivery, delivery.waiting)}` : "";
  return { ok: true, queued: jobIds.length, skipped, delivery, message: `${head}${skippedText}${run}` };
}

/** One record, one transaction: recovery row + job together. Never queues the same checkout twice, and never queues over a checkout that changed meanwhile. */
async function queueReminder(
  db: Db,
  a: { checkoutId: string; eventKey: string; email: string; consentId: string; lastActivityAt: Date; items: { name: string; variant: string | null; quantity: number }[]; config: Extract<ReturnType<typeof readUnsubscribeConfig>, { ok: true }>; env: Env; now: Date; template: { subject: string; textBody: string; htmlBody: string | null } | null },
): Promise<{ ok: true; jobId: string } | { ok: false; reason: CheckoutSkipReason }> {
  class Skip extends Error { constructor(readonly reason: CheckoutSkipReason) { super(reason); } }
  try {
    const jobId = await db.$transaction(async (tx: Tx) => {
      const existing = await tx.recoveryEmail.findFirst({ where: { eventKey: a.eventKey, step: INCOMPLETE_CHECKOUT_STEP }, select: { id: true } });
      if (existing) throw new Skip("already_reminded");
      // The record must be exactly what was assessed: an autosave (or an order) between the check and now must not be queued over.
      const fresh = (await tx.incompleteCheckout.findUnique({ where: { id: a.checkoutId }, select: { status: true, orderId: true, email: true, lastActivityAt: true } })) as { status: string; orderId: string | null; email: string | null; lastActivityAt: Date } | null;
      if (!fresh || fresh.status !== "ACTIVE" || fresh.orderId) throw new Skip("not_open");
      const freshEmail = fresh.email ? normalizeContactEmail(fresh.email) : null;
      if (!freshEmail || !freshEmail.ok || freshEmail.email !== a.email) throw new Skip("active_again");
      if (fresh.lastActivityAt.getTime() !== a.lastActivityAt.getTime()) throw new Skip("active_again");
      // NEVER creates a contact: the address must already be one (consent was verified for it just before).
      const contact = await tx.emailContact.findUnique({ where: { email: a.email }, select: { id: true, email: true, name: true, unsubscribeTokenHash: true } });
      if (!contact) throw new Skip("no_contact");
      // Under the contact's database advisory lock: a P13 click on another server cannot queue its reminder between this check and this row's insert.
      await lockContactForRecovery(tx as unknown as Db, contact.id);
      if (await hasRecentOtherKindRecovery(tx as unknown as Db, { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: a.now })) throw new Skip("recently_reminded");
      const link = await ensureContactUnsubscribeLink(tx as never, contact, a.config, a.env);
      if (!link.ok) throw new Skip("unsubscribe_unavailable");
      const recoveryUrl = createCheckoutRecoveryUrl(a.config, a.eventKey, a.now);
      if (!recoveryUrl) throw new Skip("invalid_message");
      const message = buildIncompleteCheckoutMessage({ eventKey: a.eventKey, contact: { email: contact.email, name: contact.name ?? null }, items: a.items, storeName: siteConfig.name, recoveryUrl, unsubscribeUrl: link.url, template: a.template });
      if (!message.ok) throw new Skip("invalid_message");
      const queued = await enqueueEmails([message.input], { db: tx as unknown as Db, now: a.now, priority: "bulk" });
      if (!queued.ok || queued.invalid.length > 0) throw new Error("enqueue_failed");
      if (queued.queued !== 1) throw new Skip("already_reminded"); // a job with this key exists already: never link or resend it from here
      const job = await tx.emailJob.findUnique({ where: { dedupeKey: message.dedupeKey }, select: { id: true } });
      if (!job) throw new Error("job_missing");
      await tx.recoveryEmail.create({ data: { kind: "INCOMPLETE_CHECKOUT", eventKey: a.eventKey, step: INCOMPLETE_CHECKOUT_STEP, contactId: contact.id, incompleteCheckoutId: a.checkoutId, status: "QUEUED", emailJobId: job.id, consentId: a.consentId, queuedAt: a.now } });
      return job.id;
    }, TX_OPTIONS);
    return { ok: true, jobId };
  } catch (error) {
    if (error instanceof Skip) return { ok: false, reason: error.reason };
    if ((error as { code?: string })?.code === "P2002") return { ok: false, reason: "already_reminded" }; // a concurrent click won the unique [eventKey, step]
    throw error;
  }
}

// ------------------------------------------------------------------------------------------------------------------------- display state

export type CheckoutReminderState = { status: "QUEUED" | "SENT" | "FAILED" | "SKIPPED" | "PENDING"; label: string };
/** The four statuses an admin sees. A reminder that is queued (or chosen) and not yet sent is "Pending". */
export const CHECKOUT_REMINDER_STATUS_LABEL: Record<CheckoutReminderState["status"], string> = { PENDING: "Pending", QUEUED: "Pending", SENT: "Sent", FAILED: "Failed", SKIPPED: "Skipped" };

/** Read-only: the reminder state of each saved checkout (one reminder per record). Sends and queues nothing. */
export async function getCheckoutReminderStates(ids: readonly string[], opts: { db?: Db } = {}): Promise<Map<string, CheckoutReminderState>> {
  const db = opts.db ?? prisma;
  const out = new Map<string, CheckoutReminderState>();
  const keys = new Map<string, string>();
  for (const id of ids) { const k = incompleteCheckoutEventKey(id); if (k) keys.set(k, id); }
  if (!keys.size) return out;
  const rows = (await db.recoveryEmail.findMany({ where: { eventKey: { in: [...keys.keys()] }, step: INCOMPLETE_CHECKOUT_STEP }, select: { eventKey: true, status: true } })) as { eventKey: string; status: CheckoutReminderState["status"] }[];
  for (const r of rows) { const id = keys.get(r.eventKey); if (id) out.set(id, { status: r.status, label: CHECKOUT_REMINDER_STATUS_LABEL[r.status] ?? "Reminder recorded" }); }
  return out;
}

// ------------------------------------------------------------------------------------------------------------ admin list (filters, search)

export const CHECKOUT_LIST_FILTERS = ["all", "eligible", "not_eligible", "no_email", "pending", "sent", "failed", "skipped"] as const;
export type CheckoutListFilter = (typeof CHECKOUT_LIST_FILTERS)[number];
export const parseCheckoutListFilter = (v: unknown): CheckoutListFilter => ((CHECKOUT_LIST_FILTERS as readonly string[]).includes(v as string) ? (v as CheckoutListFilter) : "all");

export type AdminCheckoutState =
  | { kind: "eligible"; label: string }
  | { kind: "not_eligible"; label: string; reason: CheckoutSkipReason }
  | { kind: "no_email"; label: string }
  | { kind: "reminded"; label: string; status: CheckoutReminderState["status"] };

export type AdminCheckoutRow = {
  id: string;
  contact: { name: string | null; email: string | null; phone: string | null; kind: "customer" | "guest" };
  lastActivity: Date;
  itemCount: number;
  /** Subtotal + delivery as saved with the checkout (no discounts or tax). */
  estimatedTotal: number;
  items: { name: string; variant: string | null; quantity: number; unavailable: boolean }[];
  state: AdminCheckoutState;
};

const SELECT_CHUNK = 8;

/**
 * Read-only. For each candidate record: its contact and items, and its CURRENT reminder state: already reminded (Pending / Sent / Failed / Skipped), no e-mail (phone
 * only), not eligible (with the reason: order placed, no contact, consent, suppression, recent other reminder, ...) or eligible. Eligibility uses the existing
 * getMarketingEligibility; the send action checks everything again. Sends and queues nothing.
 */
export async function classifyIncompleteCheckouts(rows: readonly RecordRow[], opts: { db?: Db; now?: Date; hours?: number; skipEligibility?: boolean } = {}): Promise<AdminCheckoutRow[]> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const hours = opts.hours ?? 24;
  if (rows.length === 0) return [];
  const reminders = await getCheckoutReminderStates(rows.map((r) => r.id), { db });
  const out: AdminCheckoutRow[] = rows.map((r) => ({
    id: r.id,
    contact: { name: r.customerName, email: r.email, phone: r.phone, kind: r.ownerKey.startsWith("u:") ? "customer" : "guest" },
    lastActivity: r.lastActivityAt,
    itemCount: r.itemCount,
    estimatedTotal: Number(r.estimatedTotal),
    items: readSnapshotLines(r.items).map((l) => ({ name: l.name, variant: l.variant, quantity: l.quantity, unavailable: l.unavailable })),
    state: { kind: "eligible", label: "Eligible" },
  }));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const toCheck: AdminCheckoutRow[] = [];
  const notEligible = (row: AdminCheckoutRow, reason: CheckoutSkipReason) => { row.state = { kind: "not_eligible", reason, label: CHECKOUT_SKIP_LABEL[reason] ?? "Not eligible" }; };
  for (const row of out) {
    const reminder = reminders.get(row.id);
    const rec = byId.get(row.id)!;
    if (reminder) { row.state = { kind: "reminded", label: reminder.label, status: reminder.status === "QUEUED" ? "PENDING" : reminder.status }; continue; }
    if (!rec.email) { row.state = { kind: "no_email", label: CHECKOUT_SKIP_LABEL.no_email }; continue; }
    if (!opts.skipEligibility) toCheck.push(row);
  }
  for (let i = 0; i < toCheck.length; i += SELECT_CHUNK) {
    await Promise.all(toCheck.slice(i, i + SELECT_CHUNK).map(async (row) => {
      const rec = byId.get(row.id)!;
      const verdict = assessCheckoutForReminder(rec.id, { status: rec.status, orderId: rec.orderId, email: rec.email, lastActivityAt: rec.lastActivityAt, orderedSince: await hasOrderSinceCheckout(db, rec) }, hours, now);
      if (!verdict.ok) { notEligible(row, verdict.reason); return; }
      const { available } = await availableLines(db, rec.items);
      if (available.length === 0) { notEligible(row, "nothing_available"); return; }
      const e = await getMarketingEligibility(verdict.email, { db: elig(db), now });
      if (!e.eligible || !e.consentId) { notEligible(row, (e.eligible ? "unverifiable" : e.reason) as CheckoutSkipReason); return; }
      const contact = await db.emailContact.findUnique({ where: { email: verdict.email }, select: { id: true } });
      if (!contact) { notEligible(row, "no_contact"); return; }
      if (await hasRecentOtherKindRecovery(db, { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now })) notEligible(row, "recently_reminded");
    }));
  }
  return out;
}

export const matchesCheckoutFilter = (row: AdminCheckoutRow, filter: CheckoutListFilter): boolean => {
  const s = row.state;
  switch (filter) {
    case "all": return true;
    case "eligible": return s.kind === "eligible";
    case "not_eligible": return s.kind === "not_eligible";
    case "no_email": return s.kind === "no_email";
    case "pending": return s.kind === "reminded" && s.status === "PENDING";
    case "sent": return s.kind === "reminded" && s.status === "SENT";
    case "failed": return s.kind === "reminded" && s.status === "FAILED";
    case "skipped": return s.kind === "reminded" && s.status === "SKIPPED";
  }
};

const REMINDER_DB_STATUS: Partial<Record<CheckoutListFilter, string[]>> = { pending: ["PENDING", "QUEUED"], sent: ["SENT"], failed: ["FAILED"], skipped: ["SKIPPED"] };
const reminderRelation = (status?: string[]) => ({ kind: "INCOMPLETE_CHECKOUT", step: INCOMPLETE_CHECKOUT_STEP, ...(status ? { status: { in: status } } : {}) });

/** The candidates: ACTIVE, unlinked to an order, idle for the period but not older than the stale limit; searched by saved name / e-mail / phone; newest first. */
function candidateWhere(hours: number, now: Date, filter: CheckoutListFilter, search: string | null): Record<string, unknown> {
  const and: Record<string, unknown>[] = [
    { status: "ACTIVE", orderId: null, lastActivityAt: { lt: new Date(now.getTime() - hours * 3_600_000), gte: new Date(now.getTime() - INCOMPLETE_CHECKOUT_MAX_AGE_DAYS * 86_400_000) } },
  ];
  const q = typeof search === "string" ? search.trim().slice(0, 100) : "";
  if (q) and.push({ OR: [{ email: { contains: q, mode: "insensitive" } }, { customerName: { contains: q, mode: "insensitive" } }, { phone: { contains: q } }] });
  if (filter === "no_email") and.push({ email: null }, { recoveryEmails: { none: reminderRelation() } });
  else if (REMINDER_DB_STATUS[filter]) and.push({ recoveryEmails: { some: reminderRelation(REMINDER_DB_STATUS[filter]) } });
  else if (filter === "eligible" || filter === "not_eligible") and.push({ email: { not: null } }, { recoveryEmails: { none: reminderRelation() } });
  return { AND: and };
}
const ORDER = [{ lastActivityAt: "desc" }, { id: "asc" }] as never;

export type AdminCheckoutListInput = { hours: number; filter?: CheckoutListFilter; search?: string | null; page?: number; pageSize?: number };

/**
 * One page of the admin list, with the TOTAL number of matching records and the real page count: none is hidden.
 *  - all / no e-mail / pending / sent / failed / skipped: filtered and paged in the database;
 *  - eligible / not eligible: need a verdict per record, so every matching record without a reminder is read in chunks and classified with the existing checks, then
 *    the result is paged.
 * A page number beyond the last page shows the last page.
 */
export async function listAdminCheckoutsForReminders(input: AdminCheckoutListInput, opts: { db?: Db; now?: Date; chunk?: number } = {}) {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  const filter = input.filter ?? "all";
  const pageSize = input.pageSize ?? 20;
  const wanted = Number.isInteger(input.page) && (input.page as number) > 0 ? (input.page as number) : 1;
  const where = candidateWhere(input.hours, now, filter, input.search ?? null) as never;

  if (filter === "eligible" || filter === "not_eligible") {
    const chunk = opts.chunk ?? 100;
    const matching: AdminCheckoutRow[] = [];
    for (let offset = 0; ; offset += chunk) {
      const rows = (await db.incompleteCheckout.findMany({ where, orderBy: ORDER, skip: offset, take: chunk, select: RECORD_SELECT })) as RecordRow[];
      if (rows.length === 0) break;
      for (const r of await classifyIncompleteCheckouts(rows, { db, now, hours: input.hours })) if (matchesCheckoutFilter(r, filter)) matching.push(r);
      if (rows.length < chunk) break;
    }
    const pageCount = Math.max(1, Math.ceil(matching.length / pageSize));
    const page = Math.min(wanted, pageCount);
    return { checkouts: matching.slice((page - 1) * pageSize, page * pageSize), total: matching.length, page, pageCount, pageSize };
  }

  const total = (await db.incompleteCheckout.count({ where })) as number;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(wanted, pageCount);
  const rows = (await db.incompleteCheckout.findMany({ where, orderBy: ORDER, skip: (page - 1) * pageSize, take: pageSize, select: RECORD_SELECT })) as RecordRow[];
  return { checkouts: await classifyIncompleteCheckouts(rows, { db, now, hours: input.hours }), total, page, pageCount, pageSize };
}

/**
 * "Select all eligible": the ids of the eligible records for the CURRENT search (every record without a reminder is checked, none is skipped). At most
 * EMAIL_MANUAL_MAX_CARTS ids are returned (the cap of one send, newest first) together with the true number of eligible records. The browser only stores the ids;
 * sending re-derives and re-checks every record. Admin only. Read-only.
 */
export async function adminListEligibleCheckoutIds(adminId: unknown, input: { hours?: unknown; search?: unknown }, opts: { db?: Db; now?: Date; chunk?: number } = {}): Promise<{ ok: true; ids: string[]; eligible: number; limit: number } | CheckoutReminderFailure> {
  const db = opts.db ?? prisma;
  try { await assertAdminActor(db as unknown as Parameters<typeof assertAdminActor>[0], typeof adminId === "string" ? adminId : null); } catch { return fail("forbidden", "You are not authorised to do this."); }
  const now = opts.now ?? new Date();
  const hours = parseAbandonedHours(input.hours);
  const search = typeof input.search === "string" ? input.search.slice(0, 100) : null;
  const where = candidateWhere(hours, now, "eligible", search) as never;
  const chunk = opts.chunk ?? 100;
  const ids: string[] = [];
  let eligible = 0;
  for (let offset = 0; ; offset += chunk) {
    const rows = (await db.incompleteCheckout.findMany({ where, orderBy: ORDER, skip: offset, take: chunk, select: RECORD_SELECT })) as RecordRow[];
    if (rows.length === 0) break;
    for (const r of await classifyIncompleteCheckouts(rows, { db, now, hours })) if (r.state.kind === "eligible") { eligible += 1; if (ids.length < EMAIL_MANUAL_MAX_CARTS) ids.push(r.id); }
    if (rows.length < chunk) break;
  }
  return { ok: true, ids, eligible, limit: EMAIL_MANUAL_MAX_CARTS };
}

// ------------------------------------------------------------------------------------------------------------------------- sending history

export type CheckoutHistoryRow = {
  id: string;
  customerEmail: string;
  checkoutId: string | null;
  status: "PENDING" | "SENT" | "FAILED" | "SKIPPED";
  statusLabel: string;
  /** Plain-language reason for Skipped / Failed, or null. */
  detail: string | null;
  queuedAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
};

const HISTORY_STATUS: Record<string, string[]> = { pending: ["PENDING", "QUEUED"], sent: ["SENT"], failed: ["FAILED"], skipped: ["SKIPPED"] };
const BLOCK_LABEL: Record<string, string> = {
  recipient_ineligible: "Consent, suppression or eligibility changed before sending",
  recently_reminded: CHECKOUT_SKIP_LABEL.recently_reminded,
  checkout_not_found: "The saved checkout was removed before sending",
  checkout_not_open: "The checkout was completed or expired before sending",
  checkout_email_changed: "The e-mail saved on the checkout changed before sending",
  checkout_active_again: "Customer was active on the checkout again before sending",
  checkout_ordered: "Customer placed an order before sending",
  unsubscribe_unavailable: "Unsubscribe link could not be verified",
  unsubscribe_link_missing: "Message lacked the unsubscribe link",
  recipient_missing: "Recipient record missing",
  recovery_not_queued: "Already handled",
  recovery_kind_mismatch: "The e-mail did not match its recovery record",
};
const detailOf = (code: string | null): string | null => (code ? BLOCK_LABEL[code] ?? CHECKOUT_SKIP_LABEL[code as CheckoutSkipReason] ?? `Code: ${code}` : null);

/** Newest-first history of incomplete-checkout reminders (one row per reminder) with the Pending / Sent / Failed / Skipped status. Read-only. */
export async function listCheckoutReminderHistory(input: { status?: unknown; page?: unknown; pageSize?: number } = {}, opts: { db?: Db } = {}) {
  const db = opts.db ?? prisma;
  const pageSize = input.pageSize ?? 15;
  const page = Number.isInteger(input.page) && (input.page as number) > 0 ? (input.page as number) : 1;
  const wanted = typeof input.status === "string" ? HISTORY_STATUS[input.status] : undefined;
  const where = { kind: "INCOMPLETE_CHECKOUT" as const, ...(wanted ? { status: { in: wanted } } : {}) } as never;
  const [total, rows] = await Promise.all([
    db.recoveryEmail.count({ where }),
    db.recoveryEmail.findMany({
      where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize,
      select: { id: true, incompleteCheckoutId: true, status: true, skipReason: true, errorCode: true, queuedAt: true, sentAt: true, createdAt: true, contact: { select: { email: true } } },
    }),
  ]);
  type R = { id: string; incompleteCheckoutId: string | null; status: string; skipReason: string | null; errorCode: string | null; queuedAt: Date | null; sentAt: Date | null; createdAt: Date; contact: { email: string } | null };
  const history: CheckoutHistoryRow[] = (rows as R[]).map((r) => {
    const status = r.status === "SENT" ? "SENT" : r.status === "FAILED" ? "FAILED" : r.status === "SKIPPED" ? "SKIPPED" : "PENDING";
    return {
      id: r.id, customerEmail: r.contact?.email ?? "", checkoutId: r.incompleteCheckoutId, status, statusLabel: CHECKOUT_REMINDER_STATUS_LABEL[status],
      detail: status === "SKIPPED" ? detailOf(r.skipReason) : status === "FAILED" ? detailOf(r.errorCode) : null,
      queuedAt: r.queuedAt, sentAt: r.sentAt, createdAt: r.createdAt,
    };
  });
  return { rows: history, total: total as number, page, pageCount: Math.max(1, Math.ceil((total as number) / pageSize)) };
}
