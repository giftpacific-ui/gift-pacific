import "server-only";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db/prisma";
import { siteConfig } from "@/config/site";
import { isRecordId } from "@/lib/email/template-rules";
import { abandonedCartEventKey, normalizeContactEmail } from "@/lib/email/marketing";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe";
import { EMAIL_MANUAL_MAX_CARTS, EMAIL_MANUAL_MAX_JOBS } from "@/lib/email/queue-policy";
import { ABANDONED_CART_STEP, assessCartForReminder, buildAbandonedCartMessage, CART_SKIP_LABEL, type CartSkipReason } from "@/lib/email/recovery-rules";
import { parseAbandonedHours, findAbandonedCandidates, scanAbandonedCandidates, type AbandonedFilters, type ReminderSqlFilter } from "@/server/services/abandoned-cart.service";
import { getEmailTemplate } from "@/server/services/email-template.service";
import { createRecoveryUrl } from "@/lib/email/recovery-link";
import { getMarketingEligibility } from "@/server/services/email-marketing-eligibility.service";
import { ensureContactUnsubscribeLink } from "@/server/services/email-unsubscribe.service";
import { enqueueEmails } from "@/server/services/email-queue.service";
import { describeManualRun, runEmailQueueNow, type ManualRunReport } from "@/server/services/email-manual-run.service";
import { assertAdminActor, recordAudit } from "@/server/services/advance.service";
import { logServerInfo, logServerWarning } from "@/lib/logger";
import { hasRecentOtherKindRecovery, lockContactForRecovery } from "@/server/services/incomplete-checkout-guard.service";

type Db = typeof prisma;
type Tx = Prisma.TransactionClient;
type EligibilityDb = NonNullable<Parameters<typeof getMarketingEligibility>[1]>["db"];
type Env = Record<string, string | undefined>;

/**
 * Abandoned-cart reminder e-mails (admin-triggered ONLY). The admin selects carts on /admin/abandoned-carts and clicks "Send reminders"; that one request:
 *   1. re-checks the admin and RE-DERIVES every selected cart from the database (still abandoned for the chosen period, a customer cart, no order since). The
 *      browser sends only cart ids and the period; never an address, a message or an eligibility verdict;
 *   2. re-checks marketing eligibility NOW with the existing getMarketingEligibility (active contact + valid marketing consent + no suppression): a customer
 *      without consent is skipped, never mailed. Guest carts have no address and are skipped;
 *   3. in ONE transaction per cart: writes the RecoveryEmail row (unique [eventKey, step]: one reminder per abandonment, also under concurrent clicks) and puts the
 *      personalised message, with the contact's own unsubscribe link, on the EXISTING EmailJob queue (kind "abandoned-cart", unique dedupe key);
 *   4. runs ONE bounded, awaited batch of the EXISTING queue worker for exactly these jobs (email-manual-run.service). The worker gates every reminder again right
 *      before SMTP (email-recovery-delivery.service) and marks it SENT only after the SMTP server accepted it.
 * Whatever did not fit in the batch stays PENDING and is sent by a later explicit click (Retry on the send queue page). Nothing finds, queues or sends abandoned-cart
 * e-mail in the background, and the page does not need to stay open once the request has returned.
 */

export type ReminderOutcome = {
  queued: number;
  skipped: { cartId: string; reason: CartSkipReason; label: string }[];
  delivery: (ManualRunReport & { waiting: number }) | null;
};
export type ReminderFailure = { ok: false; code: string; message: string };
export type ReminderResult = ({ ok: true; message: string } & ReminderOutcome) | ReminderFailure;

const fail = (code: string, message: string): ReminderFailure => ({ ok: false, code, message });
const REMINDER_TEMPLATE_CATEGORIES: readonly string[] = ["RECOVERY", "MARKETING"];
const TX_OPTIONS = { timeout: 15_000, maxWait: 5_000 };
const errName = (e: unknown) => (e instanceof Error ? e.name : "unknown");

export async function adminSendAbandonedCartReminders(
  adminId: unknown,
  input: { cartIds?: unknown; hours?: unknown; templateId?: unknown },
  opts: { db?: Db; now?: Date; unsubscribeEnv?: Env; smtpEnv?: Env; factory?: Parameters<typeof runEmailQueueNow>[0]["factory"]; startedAt?: number } = {},
): Promise<ReminderResult> {
  const startedAt = opts.startedAt ?? Date.now();
  const db = opts.db ?? prisma;
  let actor: string;
  try { actor = await assertAdminActor(db as unknown as Parameters<typeof assertAdminActor>[0], typeof adminId === "string" ? adminId : null); } catch { return fail("forbidden", "You are not authorised to do this."); }
  const now = opts.now ?? new Date();
  const env = opts.unsubscribeEnv ?? process.env;

  const raw = Array.isArray(input?.cartIds) ? input.cartIds : [];
  const cartIds = [...new Set(raw.filter((x): x is string => isRecordId(x)))];
  if (cartIds.length === 0) return fail("invalid_selection", "Select at least one cart.");
  if (raw.length !== cartIds.length && raw.some((x) => !isRecordId(x))) return fail("invalid_selection", "The selection contains an invalid cart.");
  if (cartIds.length > EMAIL_MANUAL_MAX_CARTS) return fail("too_many", `Select at most ${EMAIL_MANUAL_MAX_CARTS} carts per click.`);
  const hours = parseAbandonedHours(input.hours);

  // Nothing is queued without a working unsubscribe link: both the dedicated secret and the public https base URL must be usable.
  const unsubscribe = readUnsubscribeConfig(env);
  if (!unsubscribe.ok) return fail("unsubscribe_link_unavailable", "Unsubscribe links cannot be created (EMAIL_UNSUBSCRIBE_SECRET or NEXT_PUBLIC_APP_URL is not set correctly). Nothing was queued.");

  // Optional: an EXISTING active e-mail template (RECOVERY or MARKETING). Nothing is queued with a template that is gone, archived or invalid.
  let template: { subject: string; textBody: string; htmlBody: string | null } | null = null;
  if (input.templateId !== undefined && input.templateId !== null && input.templateId !== "") {
    const t = await getEmailTemplate(input.templateId, { db });
    if (!t.ok || !t.template.isActive || !REMINDER_TEMPLATE_CATEGORIES.includes(t.template.category)) return fail("template_unavailable", "The chosen e-mail template is not available. Nothing was queued.");
    template = { subject: t.template.subject, textBody: t.template.textBody, htmlBody: t.template.htmlBody };
  }

  const skipped: ReminderOutcome["skipped"] = [];
  const jobIds: string[] = [];
  const skip = (cartId: string, reason: CartSkipReason) => skipped.push({ cartId, reason, label: CART_SKIP_LABEL[reason] });

  for (const cartId of cartIds) {
    try {
      const cart = await db.cart.findUnique({ where: { id: cartId }, select: { id: true, userId: true } });
      if (!cart) { skip(cartId, "not_found"); continue; }
      const items = await db.cartItem.findMany({ where: { cartId }, include: { product: { select: { name: true, status: true } }, variant: { select: { name: true } } } });
      const last = (items as { updatedAt: Date }[]).reduce<Date | null>((m, i) => (m === null || i.updatedAt > m ? i.updatedAt : m), null);
      const user = cart.userId ? await db.user.findUnique({ where: { id: cart.userId }, select: { id: true, email: true, name: true } }) : null;
      const orderedSince = user && last ? (await db.order.count({ where: { userId: user.id, createdAt: { gte: last } } })) > 0 : false;
      const verdict = assessCartForReminder(cartId, { lastActivity: last, hasUser: Boolean(user), orderedSince }, hours, now);
      if (!verdict.ok) { skip(cartId, verdict.reason); continue; }
      if (!user) { skip(cartId, "guest_cart"); continue; }

      const normalized = normalizeContactEmail(user.email);
      if (!normalized.ok) { skip(cartId, "invalid_email"); continue; }
      const eligible = await getMarketingEligibility(normalized.email, { db: db as unknown as EligibilityDb, now });
      if (!eligible.eligible || !eligible.consentId) { skip(cartId, eligible.eligible ? "unverifiable" : (eligible.reason as CartSkipReason)); continue; }

      const listed = (items as { quantity: number; product: { name: string; status: string }; variant: { name: string } | null }[])
        .filter((i) => i.product.status === "ACTIVE").map((i) => ({ name: i.product.name, variant: i.variant?.name ?? null, quantity: i.quantity }));
      if (listed.length === 0) { skip(cartId, "nothing_available"); continue; }

      const res = await queueReminder(db, { cartId, eventKey: verdict.eventKey, email: normalized.email, name: user.name ?? null, consentId: eligible.consentId, items: listed, config: unsubscribe, env, now, template });
      if (res.ok) jobIds.push(res.jobId); else skip(cartId, res.reason);
    } catch (error) {
      // One cart's failure never stops the others; the cart simply was not queued and can be selected again.
      logServerWarning("abandoned_cart.queue_failed", `Could not queue a reminder (${errName(error)})`, { cartId });
      skip(cartId, "not_queued");
    }
  }

  let delivery: ReminderOutcome["delivery"] = null;
  if (jobIds.length) {
    const report = await runEmailQueueNow({ startedAt, jobIds: jobIds.slice(0, EMAIL_MANUAL_MAX_JOBS * 2), db, env: opts.smtpEnv, factory: opts.factory, now, maxJobs: EMAIL_MANUAL_MAX_JOBS });
    let waiting = jobIds.length;
    try { waiting = await db.emailJob.count({ where: { id: { in: jobIds }, status: "PENDING" } }); } catch { /* informational */ }
    delivery = { ...report, waiting };
  }
  await recordAudit(db as unknown as Parameters<typeof recordAudit>[0], { actorId: actor, action: "abandoned_cart.send_reminders", entityType: "RecoveryEmail", entityId: null, detail: { selected: cartIds.length, queued: jobIds.length, skipped: skipped.length, sent: delivery?.sent ?? 0, hours } }).catch(() => undefined);
  logServerInfo("abandoned_cart.reminders", "Abandoned-cart reminders handled by an admin click", { selected: cartIds.length, queued: jobIds.length, skipped: skipped.length, sent: delivery?.sent ?? 0 });

  const head = jobIds.length ? `${jobIds.length} reminder(s) queued.` : "No reminder was queued.";
  const skippedText = skipped.length ? ` ${skipped.length} cart(s) skipped.` : "";
  const run = delivery ? ` ${describeManualRun(delivery, delivery.waiting)}` : "";
  return { ok: true, queued: jobIds.length, skipped, delivery, message: `${head}${skippedText}${run}` };
}

/** One cart, one transaction: recovery row + job together. Returns the job id, or why the cart was not queued. Never queues the same abandonment twice. */
async function queueReminder(
  db: Db,
  a: { cartId: string; eventKey: string; email: string; name: string | null; consentId: string; items: { name: string; variant: string | null; quantity: number }[]; config: Extract<ReturnType<typeof readUnsubscribeConfig>, { ok: true }>; env: Env; now: Date; template: { subject: string; textBody: string; htmlBody: string | null } | null },
): Promise<{ ok: true; jobId: string } | { ok: false; reason: CartSkipReason }> {
  class Skip extends Error { constructor(readonly reason: CartSkipReason) { super(reason); } }
  try {
    const jobId = await db.$transaction(async (tx: Tx) => {
      const existing = await tx.recoveryEmail.findFirst({ where: { eventKey: a.eventKey, step: ABANDONED_CART_STEP }, select: { id: true } });
      if (existing) throw new Skip("already_reminded");
      const contact = await tx.emailContact.findUnique({ where: { email: a.email }, select: { id: true, email: true, name: true, unsubscribeTokenHash: true } });
      if (!contact) throw new Skip("no_contact");
      // P14: one recovery e-mail per customer: not when an incomplete-checkout reminder was recently queued or sent to this contact. The check runs under the
      // contact's database advisory lock, so a P14 click on another server cannot queue its reminder between this check and this row's insert.
      await lockContactForRecovery(tx as unknown as Db, contact.id);
      if (await hasRecentOtherKindRecovery(tx as unknown as Db, { contactId: contact.id, kind: "ABANDONED_CART", now: a.now })) throw new Skip("recently_reminded");
      const link = await ensureContactUnsubscribeLink(tx as never, contact, a.config, a.env);
      if (!link.ok) throw new Skip("unsubscribe_unavailable");
      // The link in the e-mail is a signed, expiring recovery link (see lib/email/recovery-link): it only leads to /cart and grants no access.
      const recoveryUrl = createRecoveryUrl(a.config, a.eventKey, a.now);
      if (!recoveryUrl) throw new Skip("invalid_message");
      const message = buildAbandonedCartMessage({ eventKey: a.eventKey, contact: { email: contact.email, name: a.name ?? contact.name ?? null }, items: a.items, storeName: siteConfig.name, cartUrl: recoveryUrl, unsubscribeUrl: link.url, template: a.template });
      if (!message.ok) throw new Skip("invalid_message");
      const queued = await enqueueEmails([message.input], { db: tx as unknown as Db, now: a.now, priority: "bulk" });
      if (!queued.ok || queued.invalid.length > 0) throw new Error("enqueue_failed");
      if (queued.queued !== 1) throw new Skip("already_reminded"); // a job with this key exists already: never link or resend it from here
      const job = await tx.emailJob.findUnique({ where: { dedupeKey: message.dedupeKey }, select: { id: true } });
      if (!job) throw new Error("job_missing");
      await tx.recoveryEmail.create({ data: { kind: "ABANDONED_CART", eventKey: a.eventKey, step: ABANDONED_CART_STEP, contactId: contact.id, cartId: a.cartId, status: "QUEUED", emailJobId: job.id, consentId: a.consentId, queuedAt: a.now } });
      return job.id;
    }, TX_OPTIONS);
    return { ok: true, jobId };
  } catch (error) {
    if (error instanceof Skip) return { ok: false, reason: error.reason };
    if ((error as { code?: string })?.code === "P2002") return { ok: false, reason: "already_reminded" }; // a concurrent click won the unique [eventKey, step]
    throw error;
  }
}

// -------------------------------------------------------------------------------------------------------------------------- display state

export type ReminderState = { status: "QUEUED" | "SENT" | "FAILED" | "SKIPPED" | "PENDING"; label: string };
/** The four statuses an admin sees. A reminder that is queued (or chosen) and not yet sent is "Pending". */
export const REMINDER_STATUS_LABEL: Record<ReminderState["status"], string> = { PENDING: "Pending", QUEUED: "Pending", SENT: "Sent", FAILED: "Failed", SKIPPED: "Skipped" };
const STATE_LABEL = REMINDER_STATUS_LABEL;

/** For the admin list: the reminder state of each cart's CURRENT abandonment (same last activity = same event). Read-only; sends and queues nothing. */
export async function getReminderStates(carts: readonly { id: string; lastActivity: Date }[], opts: { db?: Db } = {}): Promise<Map<string, ReminderState>> {
  const db = opts.db ?? prisma;
  const out = new Map<string, ReminderState>();
  const keys = new Map<string, string>();
  for (const c of carts) { const k = abandonedCartEventKey(c.id, c.lastActivity); if (k) keys.set(k, c.id); }
  if (!keys.size) return out;
  const rows = await db.recoveryEmail.findMany({ where: { eventKey: { in: [...keys.keys()] }, step: ABANDONED_CART_STEP }, select: { eventKey: true, status: true } });
  for (const r of rows) { const id = keys.get(r.eventKey); if (id) out.set(id, { status: r.status as ReminderState["status"], label: STATE_LABEL[r.status as ReminderState["status"]] ?? "Reminder recorded" }); }
  return out;
}

// -------------------------------------------------------------------------------------------------------------------------- admin list (filters, search, details)

export const CART_LIST_FILTERS = ["all", "eligible", "not_eligible", "guest", "pending", "sent", "failed", "skipped"] as const;
export type CartListFilter = (typeof CART_LIST_FILTERS)[number];
export const parseCartListFilter = (v: unknown): CartListFilter => ((CART_LIST_FILTERS as readonly string[]).includes(v as string) ? (v as CartListFilter) : "all");

export type AdminCartState =
  | { kind: "eligible"; label: string }
  | { kind: "not_eligible"; label: string; reason: CartSkipReason }
  | { kind: "guest"; label: string }
  | { kind: "reminded"; label: string; status: ReminderState["status"] };

export type AdminCartRow = {
  id: string;
  customer: { name: string; email: string; phone: string | null } | null;
  lastActivity: Date;
  itemCount: number;
  /** Approximate: current product/variant prices x quantity of the items still on sale. */
  estimatedValue: number;
  items: { name: string; variant: string | null; quantity: number; unavailable: boolean }[];
  state: AdminCartState;
};

const SELECT_CHUNK = 8;

/**
 * Read-only. For each candidate cart: its customer, items and value, and its CURRENT reminder state: already reminded (Pending / Sent / Failed / Skipped for
 * this very abandonment), guest (no address), not eligible (with the reason: consent, suppression, ...) or eligible. Eligibility uses the existing
 * getMarketingEligibility; the send action checks everything again. Sends and queues nothing.
 */
export async function classifyAbandonedCarts(candidates: readonly { id: string; lastActivity: Date }[], opts: { db?: Db; now?: Date; skipEligibility?: boolean } = {}): Promise<AdminCartRow[]> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  if (candidates.length === 0) return [];
  const details = await db.cart.findMany({
    where: { id: { in: candidates.map((c) => c.id) } },
    select: {
      id: true,
      user: { select: { name: true, email: true, phone: true } },
      items: { select: { quantity: true, product: { select: { name: true, status: true, price: true } }, variant: { select: { name: true, price: true } } } },
    },
  });
  type D = { id: string; user: { name: string; email: string; phone: string | null } | null; items: { quantity: number; product: { name: string; status: string; price: unknown }; variant: { name: string; price: unknown } | null }[] };
  const byId = new Map((details as D[]).map((d) => [d.id, d]));
  const reminders = await getReminderStates(candidates, { db });

  const rows: AdminCartRow[] = [];
  for (const c of candidates) {
    const d = byId.get(c.id);
    if (!d) continue;
    const active = d.items.filter((i) => i.product.status === "ACTIVE");
    const value = active.reduce((sum, i) => sum + Number(i.variant?.price ?? i.product.price ?? 0) * i.quantity, 0);
    rows.push({
      id: d.id,
      customer: d.user ? { name: d.user.name, email: d.user.email, phone: d.user.phone ?? null } : null,
      lastActivity: c.lastActivity,
      itemCount: d.items.reduce((n, i) => n + i.quantity, 0),
      estimatedValue: Math.round(value * 100) / 100,
      items: d.items.map((i) => ({ name: i.product.name, variant: i.variant?.name ?? null, quantity: i.quantity, unavailable: i.product.status !== "ACTIVE" })),
      state: { kind: "eligible", label: "Eligible" },
    });
  }

  const setState = (row: AdminCartRow, state: AdminCartState) => { row.state = state; };
  const toCheck: AdminCartRow[] = [];
  for (const row of rows) {
    const reminder = reminders.get(row.id);
    if (reminder) setState(row, { kind: "reminded", label: reminder.label, status: reminder.status === "QUEUED" ? "PENDING" : reminder.status });
    else if (!row.customer) setState(row, { kind: "guest", label: CART_SKIP_LABEL.guest_cart });
    else if (!row.items.some((i) => !i.unavailable)) setState(row, { kind: "not_eligible", reason: "nothing_available", label: CART_SKIP_LABEL.nothing_available });
    else if (!opts.skipEligibility) toCheck.push(row);
  }
  for (let i = 0; i < toCheck.length; i += SELECT_CHUNK) {
    await Promise.all(toCheck.slice(i, i + SELECT_CHUNK).map(async (row) => {
      const notEligible = (reason: CartSkipReason) => setState(row, { kind: "not_eligible", reason, label: CART_SKIP_LABEL[reason] ?? "Not eligible" });
      const verdict = await getMarketingEligibility(row.customer!.email, { db: db as unknown as EligibilityDb, now });
      if (!verdict.eligible || !verdict.consentId) { notEligible((verdict.eligible ? "unverifiable" : verdict.reason) as CartSkipReason); return; }
      // P14: a contact who was recently sent (or has queued) an incomplete-checkout reminder is shown as "not eligible" with that reason BEFORE the admin tries to send.
      // Same shared check as the send-time one (72-hour window from sentAt / queuedAt); the send action still checks again.
      const email = normalizeContactEmail(row.customer!.email);
      const contact = email.ok ? await db.emailContact.findUnique({ where: { email: email.email }, select: { id: true } }) : null;
      if (!contact) { notEligible("unverifiable"); return; }
      if (await hasRecentOtherKindRecovery(db, { contactId: contact.id, kind: "ABANDONED_CART", now })) notEligible("recently_reminded");
    }));
  }
  return rows;
}

export const matchesCartFilter = (row: AdminCartRow, filter: CartListFilter): boolean => {
  const s = row.state;
  switch (filter) {
    case "all": return true;
    case "eligible": return s.kind === "eligible";
    case "not_eligible": return s.kind === "not_eligible";
    case "guest": return s.kind === "guest";
    case "pending": return s.kind === "reminded" && s.status === "PENDING";
    case "sent": return s.kind === "reminded" && s.status === "SENT";
    case "failed": return s.kind === "reminded" && s.status === "FAILED";
    case "skipped": return s.kind === "reminded" && s.status === "SKIPPED";
  }
};

export type AdminCartListInput = { hours: number; filter?: CartListFilter; search?: string | null; page?: number; pageSize?: number };

/** Candidate source seams (the database in production; replaceable in tests). */
export type CandidateSource = {
  page: (hours: number, filters: AbandonedFilters, paging: { limit: number; offset: number }) => Promise<{ total: number; rows: { id: string; lastActivity: Date }[] }>;
  scan: (hours: number, filters: AbandonedFilters) => AsyncIterable<{ id: string; lastActivity: Date }[]>;
};
const dbSource: CandidateSource = { page: findAbandonedCandidates, scan: scanAbandonedCandidates };

const SQL_REMINDER: Partial<Record<CartListFilter, ReminderSqlFilter>> = { pending: "pending", sent: "sent", failed: "failed", skipped: "skipped" };

/**
 * One page of the admin list, with the TOTAL number of matching carts and the real page count: no cart is ever hidden.
 *  - all / guests / pending / sent / failed / skipped: filtered and paged in the database (the reminder state of the current abandonment is part of the query);
 *  - eligible / not eligible: need a consent verdict per cart, so every matching cart without a reminder is read in chunks and classified with the existing
 *    eligibility check, then the result is paged. Search (customer name / e-mail) applies to every view.
 * A page number beyond the last page shows the last page.
 */
export async function listAdminAbandonedCarts(input: AdminCartListInput, opts: { db?: Db; now?: Date; source?: CandidateSource } = {}) {
  const filter = input.filter ?? "all";
  const pageSize = input.pageSize ?? 20;
  const wanted = Number.isInteger(input.page) && (input.page as number) > 0 ? (input.page as number) : 1;
  const source = opts.source ?? dbSource;
  const base: AbandonedFilters = { search: input.search ?? null, audience: filter === "guest" ? "guest" : "all", reminder: SQL_REMINDER[filter] ?? null };

  if (filter === "eligible" || filter === "not_eligible") {
    const matching: AdminCartRow[] = [];
    for await (const chunk of source.scan(input.hours, { ...base, audience: "customer", reminder: "none" })) {
      const rows = await classifyAbandonedCarts(chunk, opts);
      for (const r of rows) if (matchesCartFilter(r, filter)) matching.push(r);
    }
    const pageCount = Math.max(1, Math.ceil(matching.length / pageSize));
    const page = Math.min(wanted, pageCount);
    return { carts: matching.slice((page - 1) * pageSize, page * pageSize), total: matching.length, page, pageCount, pageSize };
  }

  let { total, rows } = await source.page(input.hours, base, { limit: pageSize, offset: (wanted - 1) * pageSize });
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(wanted, pageCount);
  if (page !== wanted) ({ rows } = await source.page(input.hours, base, { limit: pageSize, offset: (page - 1) * pageSize }));
  return { carts: await classifyAbandonedCarts(rows, opts), total, page, pageCount, pageSize };
}

/**
 * "Select all eligible": the ids of the eligible carts for the CURRENT search (every abandoned customer cart without a reminder is checked, none is skipped). At most
 * EMAIL_MANUAL_MAX_CARTS ids are returned (the cap of one send, newest first) together with the true number of eligible carts. The browser only stores the ids;
 * sending re-derives and re-checks every cart. Admin only. Read-only.
 */
export async function adminListEligibleCartIds(adminId: unknown, input: { hours?: unknown; search?: unknown }, opts: { db?: Db; now?: Date; source?: CandidateSource } = {}): Promise<{ ok: true; ids: string[]; eligible: number; limit: number } | ReminderFailure> {
  const db = opts.db ?? prisma;
  try { await assertAdminActor(db as unknown as Parameters<typeof assertAdminActor>[0], typeof adminId === "string" ? adminId : null); } catch { return fail("forbidden", "You are not authorised to do this."); }
  const search = typeof input.search === "string" ? input.search.slice(0, 100) : null;
  const ids: string[] = [];
  let eligible = 0;
  for await (const chunk of (opts.source ?? dbSource).scan(parseAbandonedHours(input.hours), { search, audience: "customer", reminder: "none" })) {
    for (const r of await classifyAbandonedCarts(chunk, opts)) if (r.state.kind === "eligible") { eligible += 1; if (ids.length < EMAIL_MANUAL_MAX_CARTS) ids.push(r.id); }
  }
  return { ok: true, ids, eligible, limit: EMAIL_MANUAL_MAX_CARTS };
}

// -------------------------------------------------------------------------------------------------------------------------- sending history

export type HistoryRow = {
  id: string;
  customerEmail: string;
  customerName: string | null;
  cartId: string | null;
  status: "PENDING" | "SENT" | "FAILED" | "SKIPPED";
  statusLabel: string;
  /** Plain-language reason for Skipped / Failed, or null. */
  detail: string | null;
  queuedAt: Date | null;
  sentAt: Date | null;
  createdAt: Date;
};

const HISTORY_STATUS: Record<string, ("PENDING" | "QUEUED" | "SENT" | "FAILED" | "SKIPPED")[]> = { pending: ["PENDING", "QUEUED"], sent: ["SENT"], failed: ["FAILED"], skipped: ["SKIPPED"] };
const BLOCK_LABEL: Record<string, string> = {
  recipient_ineligible: "Consent, suppression or eligibility changed before sending",
  cart_no_longer_abandoned: "Customer was active again or ordered before sending",
  unsubscribe_unavailable: "Unsubscribe link could not be verified",
  unsubscribe_link_missing: "Message lacked the unsubscribe link",
  recipient_missing: "Recipient record missing",
  recovery_not_queued: "Already handled",
};
const detailOf = (code: string | null): string | null => (code ? CART_SKIP_LABEL[code as CartSkipReason] ?? BLOCK_LABEL[code] ?? `Code: ${code}` : null);

/** Newest-first history of abandoned-cart reminders (one row per reminder, i.e. per abandonment) with the Pending / Sent / Failed / Skipped status. Read-only. */
export async function listReminderHistory(input: { status?: unknown; page?: unknown; pageSize?: number } = {}, opts: { db?: Db } = {}) {
  const db = opts.db ?? prisma;
  const pageSize = input.pageSize ?? 15;
  const page = Number.isInteger(input.page) && (input.page as number) > 0 ? (input.page as number) : 1;
  const wanted = typeof input.status === "string" ? HISTORY_STATUS[input.status] : undefined;
  const where = { kind: "ABANDONED_CART" as const, ...(wanted ? { status: { in: wanted } } : {}) };
  const [total, rows] = await Promise.all([
    db.recoveryEmail.count({ where }),
    db.recoveryEmail.findMany({
      where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize,
      select: { id: true, cartId: true, status: true, skipReason: true, errorCode: true, queuedAt: true, sentAt: true, createdAt: true, contact: { select: { email: true, name: true } } },
    }),
  ]);
  type R = { id: string; cartId: string | null; status: string; skipReason: string | null; errorCode: string | null; queuedAt: Date | null; sentAt: Date | null; createdAt: Date; contact: { email: string; name: string | null } | null };
  const history: HistoryRow[] = (rows as R[]).map((r) => {
    const status = r.status === "SENT" ? "SENT" : r.status === "FAILED" ? "FAILED" : r.status === "SKIPPED" ? "SKIPPED" : "PENDING";
    return {
      id: r.id, customerEmail: r.contact?.email ?? "", customerName: r.contact?.name ?? null, cartId: r.cartId, status, statusLabel: REMINDER_STATUS_LABEL[status],
      detail: status === "SKIPPED" ? detailOf(r.skipReason) : status === "FAILED" ? detailOf(r.errorCode) : null,
      queuedAt: r.queuedAt, sentAt: r.sentAt, createdAt: r.createdAt,
    };
  });
  return { rows: history, total, page, pageCount: Math.max(1, Math.ceil(total / pageSize)) };
}
