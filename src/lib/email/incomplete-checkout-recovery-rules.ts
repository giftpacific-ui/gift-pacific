/**
 * Incomplete-checkout reminder rules (P14). PURE: no database, no network, no secrets. Decides whether a saved checkout may be reminded, which orders count as
 * "the customer completed it anyway", and builds the ONE personalised message that becomes an EmailJob. Nothing here sends or queues.
 *
 * These e-mails are sent ONLY when an admin clicks "Send reminders" (src/server/services/incomplete-checkout-email.service). Nothing detects incomplete checkouts
 * in the background and nothing sends them on a timer.
 *
 * Consent: the only permission to e-mail is an explicit MARKETING consent on the contact (getMarketingEligibility). IncompleteCheckout.consentAt means "save my
 * progress" and is never read here. A checkout e-mail address that is not already a consented contact is simply "not eligible"; no contact is ever created from it.
 */
import { incompleteCheckoutEventKey, normalizeContactEmail } from "@/lib/email/marketing";
import { emailDedupeKey, validateEmailJobInput, type EmailJobInput } from "@/lib/email/queue-policy";
import { isUnsubscribeRoutePath } from "@/lib/email/unsubscribe-path";
import type { UnsubscribeUrl } from "@/lib/email/unsubscribe";
import { firstNameOf } from "@/lib/email/campaign-dispatch-rules";
import { renderEmailTemplate, type TemplateContent } from "@/lib/email/template-rules";
import { ABANDONED_CART_MAX_AGE_DAYS } from "@/lib/email/recovery-rules";
import { normalizeBdPhone, normalizeEmailForRisk } from "@/lib/fraud/identity";

/** The EmailJob `kind` of every incomplete-checkout reminder. Like "campaign" and "abandoned-cart", a job of this kind is gated against its RecoveryEmail row before SMTP. */
export const INCOMPLETE_CHECKOUT_JOB_KIND = "incomplete-checkout";
/** One reminder per incomplete-checkout record (event key "ic:<id>", step 1). */
export const INCOMPLETE_CHECKOUT_STEP = 1;
/** Same stale limit as abandoned carts: a checkout idle longer than this is a leftover, not a recoverable one. */
export const INCOMPLETE_CHECKOUT_MAX_AGE_DAYS = ABANDONED_CART_MAX_AGE_DAYS;

/** Why a record was not queued in an admin "Send reminders" click. A fixed vocabulary (also stored as RecoveryEmail.skipReason where a row exists). */
export type CheckoutSkipReason =
  | "not_found"
  | "not_open"
  | "no_email"
  | "invalid_email"
  | "not_idle"
  | "active_again"
  | "ordered"
  | "already_reminded"
  | "recently_reminded"
  | "no_contact"
  | "suppressed"
  | "inactive"
  | "no_consent"
  | "unverifiable"
  | "nothing_available"
  | "unsubscribe_unavailable"
  | "invalid_message"
  | "template_unavailable"
  | "not_queued";

export const CHECKOUT_SKIP_LABEL: Record<CheckoutSkipReason, string> = {
  not_found: "Checkout no longer exists",
  not_open: "Checkout is no longer open (completed, expired or removed)",
  no_email: "No e-mail address was saved (phone only)",
  invalid_email: "Invalid address",
  not_idle: "Checkout is not idle for the chosen period (or is too old)",
  active_again: "Customer was active on this checkout again",
  ordered: "Customer placed an order after starting this checkout",
  already_reminded: "A reminder was already queued or sent for this checkout",
  recently_reminded: "This customer was recently sent another recovery e-mail (cart or checkout)",
  no_contact: "Not an e-mail marketing contact",
  suppressed: "Suppressed (unsubscribed, bounced, complained or blocked by an admin)",
  inactive: "Contact is inactive",
  no_consent: "No valid marketing consent",
  unverifiable: "Eligibility could not be verified",
  nothing_available: "None of the items is available any more",
  unsubscribe_unavailable: "Unsubscribe link could not be created",
  invalid_message: "The reminder could not be built",
  template_unavailable: "The chosen e-mail template is not available",
  not_queued: "The reminder could not be queued",
};

export type CheckoutFacts = {
  status: unknown;
  orderId: string | null;
  email: string | null;
  lastActivityAt: Date | null;
  /** An order matched this checkout (see orderMatchWhere). */
  orderedSince: boolean;
};

export type CheckoutAssessment =
  | { ok: true; eventKey: string; email: string; lastActivityAt: Date }
  | { ok: false; reason: "not_open" | "no_email" | "invalid_email" | "not_idle" | "ordered" };

/**
 * THE rule for "may this saved checkout be reminded now?": it is still ACTIVE and unlinked to an order, it has a valid e-mail, its last activity is older than the
 * chosen idle period but not older than the stale limit, and no order matches it. Consent and suppression are NOT decided here (getMarketingEligibility does).
 */
export function assessCheckoutForReminder(id: string, facts: CheckoutFacts, hours: number, now: Date): CheckoutAssessment {
  if (facts.status !== "ACTIVE" || facts.orderId) return { ok: false, reason: "not_open" };
  if (facts.orderedSince) return { ok: false, reason: "ordered" };
  if (!facts.email) return { ok: false, reason: "no_email" };
  const email = normalizeContactEmail(facts.email);
  if (!email.ok) return { ok: false, reason: "invalid_email" };
  const last = facts.lastActivityAt;
  if (!(last instanceof Date) || Number.isNaN(last.getTime())) return { ok: false, reason: "not_idle" };
  const cutoff = now.getTime() - hours * 3_600_000;
  const oldest = now.getTime() - INCOMPLETE_CHECKOUT_MAX_AGE_DAYS * 86_400_000;
  if (!(last.getTime() < cutoff) || !(last.getTime() >= oldest)) return { ok: false, reason: "not_idle" };
  const eventKey = incompleteCheckoutEventKey(id);
  return eventKey ? { ok: true, eventKey, email: email.email, lastActivityAt: last } : { ok: false, reason: "not_open" };
}

/**
 * Which orders mean "this customer completed the purchase anyway". ALL FOUR signals count (any one is enough), for an order created at/after the checkout was
 * first saved: the signed-in user, the normalised e-mail and phone (the same normalisation the order stores: orderIdentity), and the checkout attempt key.
 * Returns null when the record carries no signal at all (nothing to match). Conservative on purpose: a shared phone or address skips a reminder rather than risk
 * mailing someone who already bought.
 */
export function orderMatchWhere(rec: { userId: string | null; email: string | null; phoneNorm: string | null; phone?: string | null; checkoutKey: string | null; createdAt: Date }): Record<string, unknown> | null {
  const or: Record<string, unknown>[] = [];
  if (rec.userId) or.push({ userId: rec.userId });
  const emailNorm = normalizeEmailForRisk(rec.email);
  if (emailNorm) or.push({ emailNorm });
  const phoneNorm = rec.phoneNorm || normalizeBdPhone(rec.phone ?? null);
  if (phoneNorm) or.push({ phoneNorm });
  if (rec.checkoutKey) or.push({ checkoutKey: rec.checkoutKey });
  if (or.length === 0) return null;
  // The checkout key matches regardless of time (it IS this attempt); the other three need the order to be no older than the checkout.
  const timed = or.filter((c) => !("checkoutKey" in c));
  const clauses: Record<string, unknown>[] = [];
  if (timed.length) clauses.push({ createdAt: { gte: rec.createdAt }, OR: timed });
  if (rec.checkoutKey) clauses.push({ checkoutKey: rec.checkoutKey });
  return clauses.length === 1 ? clauses[0] : { OR: clauses };
}

// ---------------------------------------------------------------------------------------------------------------------------------- message

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const oneLine = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();

export type CheckoutReminderItem = { name: string; variant: string | null; quantity: number };
export type CheckoutReminderMessage = { ok: true; input: EmailJobInput; dedupeKey: string } | { ok: false; message: string };

/**
 * The reminder: plain text and simple HTML, both with the contact's own unsubscribe URL (the worker re-proves that before SMTP). It names ONLY the items and the
 * store: never the address, phone, order total or the name typed into the checkout form (that text came from whoever filled the form, not from the consented
 * contact). Product names are escaped in the HTML; control characters never reach the subject or text. `eventKey` + the step identify the logical e-mail.
 */
export function buildIncompleteCheckoutMessage(input: {
  eventKey: string;
  contact: { email: string; name: string | null };
  items: readonly CheckoutReminderItem[];
  storeName: string;
  recoveryUrl: string;
  unsubscribeUrl: UnsubscribeUrl;
  template?: TemplateContent | null;
}): CheckoutReminderMessage {
  const bad = (message: string): CheckoutReminderMessage => ({ ok: false, message });
  let path: string | null = null;
  try { path = new URL(input.unsubscribeUrl).pathname; } catch { path = null; }
  if (!isUnsubscribeRoutePath(path)) return bad("The unsubscribe URL is not an unsubscribe link.");
  if (!input.items.length) return bad("The checkout has no items.");
  const store = oneLine(input.storeName) || "our store";
  const first = firstNameOf(input.contact.name);
  const greeting = first ? `Hi ${oneLine(first)},` : "Hi,";
  const lines = input.items.slice(0, 10).map((i) => `${Math.max(1, Math.floor(i.quantity))} x ${oneLine(i.name)}${i.variant ? ` (${oneLine(i.variant)})` : ""}`);
  const more = input.items.length > 10 ? `…and ${input.items.length - 10} more item(s)` : "";
  const hint = "Tip: open the link on the device where you started, or sign in to your account: your cart is kept there. We do not copy a saved checkout into another browser.";
  let subject = `You didn't finish your checkout at ${store}`.slice(0, 200);
  let templated: { text: string; html: string | null } | null = null;
  if (input.template) {
    const rendered = renderEmailTemplate(input.template, {
      customerName: oneLine(input.contact.name ?? ""), firstName: oneLine(first), email: input.contact.email, storeName: store,
      unsubscribeUrl: input.unsubscribeUrl, cartItems: [...lines, ...(more ? [more] : [])].join("; "), recoveryUrl: input.recoveryUrl,
    });
    if (!rendered.ok) return bad("The e-mail template is not valid.");
    subject = oneLine(rendered.subject).slice(0, 200) || subject;
    // A template can never remove the way back or the unsubscribe link: they are appended when the template left them out.
    let t = rendered.textBody;
    if (!t.includes(input.recoveryUrl)) t += `\n\nPick up where you left off: ${input.recoveryUrl}`;
    if (!t.includes(input.unsubscribeUrl)) t += `\n\nUnsubscribe: ${input.unsubscribeUrl}`;
    let h = rendered.htmlBody;
    if (h !== null) {
      if (!h.includes(esc(input.recoveryUrl))) h += `<p><a href="${esc(input.recoveryUrl)}">Pick up where you left off</a></p>`;
      if (!h.includes(esc(input.unsubscribeUrl))) h += `<p style="font-size:12px;color:#666"><a href="${esc(input.unsubscribeUrl)}">Unsubscribe</a></p>`;
    }
    templated = { text: t, html: h };
  }
  const text = templated ? templated.text : [
    greeting, "", `You started a checkout at ${store} and did not finish it. These items are waiting:`, "", ...lines.map((l) => `  - ${l}`), ...(more ? [`  ${more}`] : []), "",
    `Pick up where you left off: ${input.recoveryUrl}`, "", hint, "",
    `You are receiving this because you agreed to receive marketing e-mail from ${store}.`, `Unsubscribe: ${input.unsubscribeUrl}`,
  ].join("\n");
  const html = templated ? templated.html : [
    `<p>${esc(greeting)}</p>`, `<p>You started a checkout at ${esc(store)} and did not finish it. These items are waiting:</p>`,
    `<ul>${lines.map((l) => `<li>${esc(l)}</li>`).join("")}${more ? `<li>${esc(more)}</li>` : ""}</ul>`,
    `<p><a href="${esc(input.recoveryUrl)}">Pick up where you left off</a></p>`, `<p style="font-size:13px;color:#555">${esc(hint)}</p>`,
    `<p style="font-size:12px;color:#666">You are receiving this because you agreed to receive marketing e-mail from ${esc(store)}. <a href="${esc(input.unsubscribeUrl)}">Unsubscribe</a></p>`,
  ].join("");
  const parts = [INCOMPLETE_CHECKOUT_JOB_KIND, input.eventKey, String(INCOMPLETE_CHECKOUT_STEP)];
  const job: EmailJobInput = { kind: INCOMPLETE_CHECKOUT_JOB_KIND, dedupeParts: parts, to: input.contact.email, subject, text, html };
  const checked = validateEmailJobInput(job);
  if (!checked.ok) return bad(checked.message);
  if (!text.includes(input.unsubscribeUrl) || (html !== null && !html.includes(esc(input.unsubscribeUrl)))) return bad("The message does not contain the unsubscribe URL.");
  const dedupeKey = emailDedupeKey(INCOMPLETE_CHECKOUT_JOB_KIND, parts);
  return dedupeKey ? { ok: true, input: job, dedupeKey } : bad("No de-duplication key.");
}
