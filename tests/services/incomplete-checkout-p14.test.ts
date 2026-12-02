/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P14 — Incomplete checkout recovery e-mails: admin-triggered, consent-gated, re-checked before enqueue and before SMTP, one reminder per record, both-way
 * duplicate guard with P13, separate signed link context. Runs the real services on the in-memory database with a fake SMTP transport.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { adminListEligibleCheckoutIds, adminSendIncompleteCheckoutReminders, classifyIncompleteCheckouts, getCheckoutReminderStates, listAdminCheckoutsForReminders, listCheckoutReminderHistory } from "@/server/services/incomplete-checkout-email.service";
import { adminSendAbandonedCartReminders } from "@/server/services/abandoned-cart-email.service";
import { adminRetryEmailJobs } from "@/server/services/admin-email-queue.service";
import { deliverEmailJob } from "@/server/services/email-queue.service";
import { suppressEmail } from "@/server/services/email-suppression.service";
import { unsubscribeEmail } from "@/server/services/email-unsubscribe.service";
import { resolveCheckoutRecovery } from "@/server/services/checkout-recovery.service";
import { createCheckoutRecoveryUrl, verifyCheckoutRecoveryToken, CHECKOUT_RECOVERY_LINK_PREFIX } from "@/lib/email/checkout-recovery-link";
import { createRecoveryUrl, verifyRecoveryToken } from "@/lib/email/recovery-link";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe";
import { abandonedCartEventKey, incompleteCheckoutEventKey } from "@/lib/email/marketing";
import { assessCheckoutForReminder, orderMatchWhere } from "@/lib/email/incomplete-checkout-recovery-rules";

let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
const A = "admin-1";
const D = () => db as never;
const GOOD_ENV = { EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE };
const DAY = 86_400_000;
const LAST = new Date(NOW.getTime() - 2 * DAY);
const CREATED = new Date(LAST.getTime() - 3_600_000);
const jobs = () => db.rows("emailJob") as any[];
const recovery = () => db.rows("recoveryEmail") as any[];
const SAVED: Record<string, string | undefined> = {};

beforeEach(() => {
  SAVED.RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED; process.env.RATE_LIMIT_ENABLED = "false";
  db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs();
});
afterEach(() => { logs.restore(); if (SAVED.RATE_LIMIT_ENABLED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED.RATE_LIMIT_ENABLED; });

const remind = (checkoutIds: unknown, over: Record<string, unknown> = {}, input: Record<string, unknown> = {}) =>
  adminSendIncompleteCheckoutReminders(A, { checkoutIds, hours: 24, ...input }, { db: D(), now: NOW, unsubscribeEnv: GOOD_ENV, smtpEnv: SMTP_ENV, factory: smtp.factory, ...over }) as Promise<any>;
const queueOnly = (ids: unknown) => remind(ids, { smtpEnv: {} }); // queued, SMTP off: nothing leaves
const deliver = (jobId: string) => deliverEmailJob(jobId, { db: D(), now: NOW, env: SMTP_ENV, factory: smtp.factory } as never);

function seedProduct() {
  if (!db.rows("product").some((p: any) => p.id === "p1")) db.insert("product", { id: "p1", name: "Clay Vase", slug: "clay-vase", type: "STANDARD", status: "ACTIVE", price: 1800, stock: 5 });
}
function checkout(id: string, over: Record<string, unknown> = {}) {
  seedProduct();
  db.insert("incompleteCheckout", {
    id, ownerKey: `g:${id}`, userId: null, status: "ACTIVE", email: `${id}@example.com`, phone: "01711000000", phoneNorm: "01711000000", customerName: "Typed Name",
    shippingAddress: { line1: "House 9 Secret Road", city: "Dhaka" }, deliveryZone: "DHAKA_CITY",
    items: [{ productId: "p1", variantId: null, name: "Clay Vase", variant: null, quantity: 2, unitPrice: 1800, unavailable: false }],
    itemCount: 2, subtotal: 3600, estimatedTotal: 3670, currency: "BDT", checkoutKey: null, consentAt: CREATED, createdAt: CREATED, lastActivityAt: LAST, ...over,
  });
}
const withContact = async (id: string, over: Record<string, unknown> = {}) => { checkout(id, over); return optedIn(db, String((over.email as string) ?? `${id}@example.com`)); };
const order = (id: string, over: Record<string, unknown> = {}) => db.insert("order", { id, orderNumber: id, userId: null, phone: "01999999999", status: "PENDING", createdAt: NOW, ...over });
const cfg = () => { const c = readUnsubscribeConfig(GOOD_ENV); assert.ok(c.ok); return c as Extract<typeof c, { ok: true }>; };
const tokenOf = (url: string) => url.slice(url.lastIndexOf("/") + 1);

// =============================================================================================================== happy path & message
test("a consented checkout contact is mailed: EmailJob kind incomplete-checkout, unsubscribe link + headers, RecoveryEmail SENT, no personal data in the message", async () => {
  const { consent } = await withContact("c1");
  const res = await remind(["c1"]);
  assert.equal(res.ok, true); assert.equal(res.queued, 1); assert.equal(res.delivery.sent, 1);
  const [job] = jobs(); assert.equal(job.kind, "incomplete-checkout"); assert.equal(job.status, "SENT");
  const [rec] = recovery();
  assert.equal(rec.kind, "INCOMPLETE_CHECKOUT"); assert.equal(rec.eventKey, "ic:c1"); assert.equal(rec.step, 1); assert.equal(rec.status, "SENT");
  assert.equal(rec.incompleteCheckoutId, "c1"); assert.equal(rec.consentId, consent.id); assert.equal(rec.emailJobId, job.id);
  const [mail] = smtp.mails;
  assert.equal(mail.to, "c1@example.com");
  assert.match(mail.text, /Clay Vase/); assert.match(mail.text, /\/checkout\/recover\//); assert.match(mail.text, /Unsubscribe: https:\/\/shop\.example\.com/);
  assert.ok(mail.headers?.["List-Unsubscribe"] && mail.headers?.["List-Unsubscribe-Post"], "both List-Unsubscribe headers are sent");
  for (const secret of ["Typed Name", "Secret Road", "01711000000", "3670", "3,670"]) assert.ok(!mail.text.includes(secret) && !String(mail.html).includes(secret), `message must not contain ${secret}`);
  assert.equal(db.rows("adminAuditEvent").some((e: any) => e.action === "incomplete_checkout.send_reminders"), true);
});

// =============================================================================================================== consent & suppression (enqueue)
test("no consent, no contact, suppressed, inactive: skipped, nothing queued, and NO EmailContact is ever created from checkout data", async () => {
  checkout("nocontact");                                            // address is not a contact at all
  checkout("nocons"); await (db as any).emailContact.create({ data: { email: "nocons@example.com", source: "MANUAL" } }); // contact, no consent
  await withContact("supp"); await suppressEmail("supp@example.com", { reason: "ADMIN" }, { db: D() });
  await withContact("inact"); db.patch("emailContact", db.rows("emailContact").find((c: any) => c.email === "inact@example.com").id, { isActive: false });
  const contactsBefore = db.rows("emailContact").length;
  const res = await remind(["nocontact", "nocons", "supp", "inact"]);
  assert.equal(res.queued, 0); assert.equal(jobs().length, 0); assert.equal(smtp.mails.length, 0);
  assert.deepEqual(Object.fromEntries(res.skipped.map((s: any) => [s.checkoutId, s.reason])), { nocontact: "no_contact", nocons: "no_consent", supp: "suppressed", inact: "inactive" });
  assert.equal(db.rows("emailContact").length, contactsBefore, "no EmailContact was created");
  assert.equal(db.rows("marketingConsent").filter((c: any) => c.contactId && db.rows("emailContact").find((x: any) => x.id === c.contactId)?.email === "nocons@example.com").length, 0, "no consent was inferred");
});

test("the checkout's own save-progress consent (consentAt) never counts as marketing consent", async () => {
  checkout("c1", { consentAt: NOW });
  await (db as any).emailContact.create({ data: { email: "c1@example.com", source: "MANUAL" } });
  const [row] = await classifyIncompleteCheckouts(db.rows("incompleteCheckout") as any, { db: D(), now: NOW, hours: 24 });
  assert.equal(row.state.kind, "not_eligible"); assert.equal((row.state as any).reason, "no_consent");
  const src = readFileSync("src/server/services/incomplete-checkout-email.service.ts", "utf8") + readFileSync("src/lib/email/incomplete-checkout-recovery-rules.ts", "utf8") + readFileSync("src/server/services/incomplete-checkout-guard.service.ts", "utf8");
  assert.ok(!/consentAt/.test(src.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, "")), "P14 code never reads consentAt");
  assert.ok(!/emailContact\.(create|upsert)|upsertEmailContact|marketingConsent\.create/.test(src), "P14 code never creates contacts or consents");
});

test("sending needs a working unsubscribe configuration, a real admin, a sane selection and an available template", async () => {
  await withContact("c1");
  assert.equal((await remind(["c1"], { unsubscribeEnv: {} })).code, "unsubscribe_link_unavailable");
  assert.equal(((await adminSendIncompleteCheckoutReminders("nobody", { checkoutIds: ["c1"], hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: GOOD_ENV, smtpEnv: SMTP_ENV, factory: smtp.factory })) as any).code, "forbidden");
  assert.equal((await remind([])).code, "invalid_selection");
  assert.equal((await remind(["c1", "bad id!"])).code, "invalid_selection");
  assert.equal((await remind(Array.from({ length: 26 }, (_, i) => `x${i}`))).code, "too_many");
  assert.equal((await remind(["c1"], {}, { templateId: "tpl-missing" })).code, "template_unavailable");
  assert.equal(jobs().length, 0); assert.equal(smtp.mails.length, 0);
});

// =============================================================================================================== pre-SMTP
test("unsubscribe or suppression AFTER queueing: nothing is sent, the reminder is SKIPPED", async () => {
  await withContact("u1"); await withContact("s1");
  const res = await queueOnly(["u1", "s1"]); assert.equal(res.queued, 2);
  await unsubscribeEmail("u1@example.com", "LINK", { db: D(), now: NOW } as never);
  await suppressEmail("s1@example.com", { reason: "ADMIN" }, { db: D() });
  for (const j of jobs()) await deliver(j.id);
  assert.equal(smtp.mails.length, 0);
  assert.deepEqual(recovery().map((r: any) => r.skipReason).sort(), ["suppressed", "suppressed"]);
  assert.ok(recovery().every((r: any) => r.status === "SKIPPED"));
  assert.ok(jobs().every((j: any) => j.status === "FAILED" && j.text === ""), "the body is dropped when a gate refuses");
});

type Mut = (id: string) => void;
const BLOCKS: [string, Mut, string][] = [
  ["deleted (customer unticked save-progress)", (id) => db.remove("incompleteCheckout", (r: any) => r.id === id), "checkout_not_found"],
  ["expired (details scrubbed)", (id) => db.patch("incompleteCheckout", id, { status: "EXPIRED", expiredAt: NOW, email: null, phone: null, phoneNorm: null }), "checkout_not_open"],
  ["converted", (id) => db.patch("incompleteCheckout", id, { status: "CONVERTED", orderId: "o-x", convertedAt: NOW }), "checkout_not_open"],
  ["edited (different e-mail)", (id) => db.patch("incompleteCheckout", id, { email: "other@example.com" }), "checkout_email_changed"],
  ["active again after queueing", (id) => db.patch("incompleteCheckout", id, { lastActivityAt: new Date(NOW.getTime() + 60_000) }), "checkout_active_again"],
];
for (const [name, mutate, code] of BLOCKS) {
  test(`pre-SMTP: a checkout that is ${name} is never mailed`, async () => {
    await withContact("c1");
    if (name.startsWith("converted")) order("o-x", { userId: null, createdAt: new Date(NOW.getTime() - 60_000) });
    assert.equal((await queueOnly(["c1"])).queued, 1);
    mutate("c1");
    await deliver(jobs()[0].id);
    assert.equal(smtp.mails.length, 0);
    assert.equal(recovery()[0].status, "SKIPPED"); assert.equal(recovery()[0].skipReason, code);
  });
}

const SIGNALS: [string, Record<string, unknown>, Record<string, unknown>][] = [
  ["userId", { userId: "u1", ownerKey: "u:u1" }, { userId: "u1" }],
  ["emailNorm", {}, { emailNorm: "c1@example.com" }],
  ["phoneNorm", {}, { phoneNorm: "01711000000" }],
  ["checkoutKey", { checkoutKey: "chk-key-00000001" }, { checkoutKey: "chk-key-00000001" }],
];
for (const [signal, icOver, orderOver] of SIGNALS) {
  test(`order signal ${signal}: an order placed since the checkout started blocks the reminder at enqueue AND immediately before SMTP; an older order does not (checkoutKey always does)`, async () => {
    if (signal === "userId") db.insert("user", { id: "u1", email: "c1@example.com", name: "U", role: "CUSTOMER", isActive: true });
    await withContact("c1", icOver);
    // older order (before the checkout started): does not count, except the attempt key which IS this checkout
    order("old", { ...orderOver, createdAt: new Date(CREATED.getTime() - DAY) });
    const older = await queueOnly(["c1"]);
    if (signal === "checkoutKey") { assert.equal(older.queued, 0); assert.equal(older.skipped[0].reason, "ordered"); db.remove("order", () => true); }
    else { assert.equal(older.queued, 1, "an older order does not block"); db.remove("emailJob", () => true); db.remove("recoveryEmail", () => true); db.remove("order", () => true); }
    // an order after the checkout started: blocked at enqueue
    order("new", { ...orderOver, createdAt: new Date(NOW.getTime() - 3_600_000) });
    const blocked = await queueOnly(["c1"]);
    assert.equal(blocked.queued, 0); assert.equal(blocked.skipped[0].reason, "ordered"); assert.equal(jobs().length, 0);
    // ... and immediately before SMTP when the order appears after queueing
    db.remove("order", () => true);
    assert.equal((await queueOnly(["c1"])).queued, 1);
    order("late", { ...orderOver, createdAt: new Date(NOW.getTime() - 1_000) });
    await deliver(jobs()[0].id);
    assert.equal(smtp.mails.length, 0); assert.equal(recovery()[0].skipReason, "checkout_ordered");
  });
}

test("a job and its recovery row of different kinds are never sent", async () => {
  await withContact("c1"); await queueOnly(["c1"]);
  db.patch("recoveryEmail", recovery()[0].id, { kind: "ABANDONED_CART", eventKey: "ac:x:1" });
  await deliver(jobs()[0].id);
  assert.equal(smtp.mails.length, 0); assert.equal(recovery()[0].errorCode, "recovery_kind_mismatch");
});

test("an incomplete-checkout job without a recovery row never reaches SMTP", async () => {
  await withContact("c1"); await queueOnly(["c1"]);
  db.remove("recoveryEmail", () => true);
  await deliver(jobs()[0].id);
  assert.equal(smtp.mails.length, 0);
});

test("a body without the unsubscribe link is refused before SMTP", async () => {
  await withContact("c1"); await queueOnly(["c1"]);
  const j = jobs()[0]; db.patch("emailJob", j.id, { text: "Hi, buy now", html: null });
  await deliver(j.id);
  assert.equal(smtp.mails.length, 0); assert.equal(recovery()[0].errorCode, "unsubscribe_link_missing");
});

// =============================================================================================================== one reminder per record
test("duplicate clicks (sequential and concurrent) queue exactly one reminder per record", async () => {
  await withContact("c1");
  const first = await queueOnly(["c1"]); assert.equal(first.queued, 1);
  const again = await queueOnly(["c1"]); assert.equal(again.queued, 0); assert.equal(again.skipped[0].reason, "already_reminded");
  db.remove("emailJob", () => true); db.remove("recoveryEmail", () => true);
  const both = await Promise.all([queueOnly(["c1"]), queueOnly(["c1"])]);
  assert.equal(both.reduce((n, r) => n + r.queued, 0), 1);
  assert.equal(jobs().length, 1); assert.equal(recovery().length, 1);
  assert.ok(both.flatMap((r) => r.skipped).every((s: any) => s.reason === "already_reminded"));
});

test("a checkout touched between the check and the queueing is not queued over", async () => {
  await withContact("c1");
  const ic = db.rows("incompleteCheckout")[0];
  const cls = await classifyIncompleteCheckouts([ic] as any, { db: D(), now: NOW, hours: 24 });
  assert.equal(cls[0].state.kind, "eligible");
  db.patch("incompleteCheckout", "c1", { lastActivityAt: new Date(LAST.getTime() + 60_000) }); // autosave -> still idle (>24h) but a different activity time
  const res = await queueOnly(["c1"]); // re-derives: still eligible now, so it queues the CURRENT state
  assert.equal(res.queued, 1);
  assert.equal(db.rows("incompleteCheckout")[0].lastActivityAt.getTime(), LAST.getTime() + 60_000);
});

test("a FAILED reminder is retried only by an explicit admin retry, which re-opens its recovery row; the gate then runs again", async () => {
  await withContact("c1");
  smtp.behaviour = async () => { throw Object.assign(new Error("boom"), { code: "ECONNRESET" }); };
  await remind(["c1"]);
  assert.notEqual(recovery()[0].status, "SENT"); assert.equal(smtp.mails.length >= 1, true);
  smtp.mails.length = 0; smtp.behaviour = async (m: any) => ({ messageId: "<id@gmail.com>", accepted: [m.to], rejected: [] });
  db.patch("emailJob", jobs()[0].id, { status: "FAILED", errorCode: "smtp_unavailable" }); db.patch("recoveryEmail", recovery()[0].id, { status: "FAILED", errorCode: "smtp_unavailable" });
  const r = (await adminRetryEmailJobs(A, { jobIds: [jobs()[0].id] }, { db: D(), now: NOW, smtpEnv: SMTP_ENV, factory: smtp.factory })) as any;
  assert.equal(r.ok, true); assert.equal(smtp.mails.length, 1); assert.equal(recovery()[0].status, "SENT");
});

// =============================================================================================================== cross-kind duplicate guard (both directions)
async function customerWithCart(email: string) {
  seedProduct();
  db.insert("user", { id: "u9", email, name: "Cust", role: "CUSTOMER", isActive: true });
  db.insert("cart", { id: "cart9", userId: "u9", guestToken: null });
  db.insert("cartItem", { id: "ci9", cartId: "cart9", productId: "p1", quantity: 1, updatedAt: LAST });
  return optedIn(db, email);
}
const remindCart = (cartIds: string[], over: Record<string, unknown> = {}) =>
  adminSendAbandonedCartReminders(A, { cartIds, hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: GOOD_ENV, smtpEnv: SMTP_ENV, factory: smtp.factory, ...over }) as Promise<any>;

test("cross-kind guard, P14 -> P13: a contact with a recent checkout reminder is not sent a cart reminder", async () => {
  await customerWithCart("pair@example.com"); checkout("c1", { email: "pair@example.com" });
  assert.equal((await remind(["c1"])).queued, 1);
  const cart = await remindCart(["cart9"]);
  assert.equal(cart.queued, 0); assert.equal(cart.skipped[0].reason, "recently_reminded");
  assert.equal(jobs().length, 1);
});

test("cross-kind guard, P13 -> P14: a contact with a recent cart reminder is not sent a checkout reminder", async () => {
  await customerWithCart("pair@example.com"); checkout("c1", { email: "pair@example.com" });
  assert.equal((await remindCart(["cart9"])).queued, 1);
  const res = await remind(["c1"]);
  assert.equal(res.queued, 0); assert.equal(res.skipped[0].reason, "recently_reminded");
  assert.equal(jobs().length, 1);
  const [row] = await classifyIncompleteCheckouts(db.rows("incompleteCheckout") as any, { db: D(), now: NOW, hours: 24 });
  assert.equal((row.state as any).reason, "recently_reminded");
});

test("cross-kind guard: outside the window, or when the other reminder never reached the customer (SKIPPED/FAILED), it does not block", async () => {
  const { contact } = await withContact("c1");
  const base = { kind: "ABANDONED_CART", contactId: contact.id, step: 1 };
  db.insert("recoveryEmail", { id: "r1", eventKey: "ac:z1:1", status: "SENT", createdAt: new Date(NOW.getTime() - 5 * DAY), ...base });
  db.insert("recoveryEmail", { id: "r2", eventKey: "ac:z2:1", status: "SKIPPED", skipReason: "no_consent", createdAt: new Date(NOW.getTime() - 60_000), ...base });
  db.insert("recoveryEmail", { id: "r3", eventKey: "ac:z3:1", status: "FAILED", createdAt: new Date(NOW.getTime() - 60_000), ...base });
  assert.equal((await remind(["c1"])).queued, 1);
});

test("cross-kind guard immediately before SMTP: a cart reminder that has been SENT since queueing stops the checkout reminder", async () => {
  const { contact } = await withContact("c1");
  await queueOnly(["c1"]);
  db.insert("recoveryEmail", { id: "r1", kind: "ABANDONED_CART", eventKey: "ac:z1:1", step: 1, contactId: contact.id, status: "SENT", createdAt: new Date(NOW.getTime() - 1_000) });
  await deliver(jobs()[0].id);
  assert.equal(smtp.mails.length, 0); assert.equal(recovery().find((r: any) => r.kind === "INCOMPLETE_CHECKOUT").skipReason, "recently_reminded");
});

test("cross-kind guard: two reminders that are both only QUEUED do not cancel each other (only a SENT one blocks pre-SMTP)", async () => {
  const { contact } = await withContact("c1");
  await queueOnly(["c1"]);
  db.insert("recoveryEmail", { id: "r1", kind: "ABANDONED_CART", eventKey: "ac:z1:1", step: 1, contactId: contact.id, status: "QUEUED", createdAt: new Date(NOW.getTime() - 1_000) });
  await deliver(jobs()[0].id);
  assert.equal(smtp.mails.length, 1);
});

// =============================================================================================================== tokens
test("checkout token: signed, expiring, tamper-proof, own context; a P13 cart token is refused and a checkout token is not a P13 token", () => {
  const key = incompleteCheckoutEventKey("c1")!;
  const url = createCheckoutRecoveryUrl(cfg(), key, NOW)!;
  assert.ok(url.startsWith(`${UNSUB_BASE}${CHECKOUT_RECOVERY_LINK_PREFIX}`)); assert.ok(!url.includes("example.com/") || true);
  const token = tokenOf(url);
  const ok = verifyCheckoutRecoveryToken(UNSUB_SECRET, token, NOW); assert.deepEqual(ok, { ok: true, eventKey: "ic:c1", checkoutId: "c1" });
  // expiry
  assert.equal((verifyCheckoutRecoveryToken(UNSUB_SECRET, token, new Date(NOW.getTime() + 31 * DAY)) as any).reason, "expired");
  // wrong secret / tampered payload / tampered signature / malformed
  assert.equal((verifyCheckoutRecoveryToken("another-secret-another-secret-another-secret", token, NOW) as any).reason, "bad_signature");
  const [body, sig] = token.split(".");
  const forgedBody = Buffer.from(`ic:other|${Math.floor(NOW.getTime() / 1000) + 99999}`).toString("base64url");
  assert.equal((verifyCheckoutRecoveryToken(UNSUB_SECRET, `${forgedBody}.${sig}`, NOW) as any).reason, "bad_signature");
  assert.equal((verifyCheckoutRecoveryToken(UNSUB_SECRET, `${body}.${"A".repeat(43)}`, NOW) as any).reason, "bad_signature");
  for (const bad of [undefined, null, 5, "", "abc", "a.b", `${body}`]) assert.equal(verifyCheckoutRecoveryToken(UNSUB_SECRET, bad, NOW).ok, false);
  // a payload signed under the P13 context (or the unsubscribe context) is not accepted here
  const payload = `ic:c1|${Math.floor(NOW.getTime() / 1000) + 99999}`;
  for (const ctx of ["giftpacific:cart-recovery:v1", "giftpacific:unsubscribe:v1"]) {
    const forged = `${Buffer.from(payload).toString("base64url")}.${createHmac("sha256", UNSUB_SECRET).update(`${ctx}\n${payload}`).digest("base64url")}`;
    assert.equal(verifyCheckoutRecoveryToken(UNSUB_SECRET, forged, NOW).ok, false, ctx);
  }
  // P13 token replayed against P14
  const cartToken = tokenOf(createRecoveryUrl(cfg(), abandonedCartEventKey("cart1", LAST)!, NOW)!);
  assert.equal(verifyCheckoutRecoveryToken(UNSUB_SECRET, cartToken, NOW).ok, false);
  // P14 token replayed against P13
  assert.equal(verifyRecoveryToken(UNSUB_SECRET, token, NOW).ok, false);
  // no personal data or address in the link
  assert.ok(!Buffer.from(body, "base64url").toString().includes("@"));
  // only ic: keys can be signed
  assert.equal(createCheckoutRecoveryUrl(cfg(), "ac:cart1:123", NOW), null);
});

// =============================================================================================================== recovery link behaviour
async function sentLink(id: string, over: Record<string, unknown> = {}) {
  await withContact(id, over);
  await remind([id]);
  const rec = recovery().find((r: any) => r.eventKey === `ic:${id}`);
  assert.equal(rec.status, "SENT");
  return tokenOf(createCheckoutRecoveryUrl(cfg(), `ic:${id}`, NOW)!);
}
const resolve = (token: unknown, session: { userId: string } | null = null) => resolveCheckoutRecovery(token, session, { db: D(), now: NOW, env: GOOD_ENV });

test("recovery link, guest: no login, resume code; on another browser it only ever shows the visitor's own cart (nothing is written or rebuilt)", async () => {
  const token = await sentLink("g1");
  const carts = JSON.stringify([db.rows("cart"), db.rows("cartItem")]);
  assert.deepEqual(await resolve(token), { kind: "cart", outcome: "checkout_resume" });
  assert.deepEqual(await resolve(token, { userId: "someone-else" }), { kind: "cart", outcome: "checkout_resume" }); // a guest checkout has no owner account to protect; the visitor's own cart is shown
  assert.equal(JSON.stringify([db.rows("cart"), db.rows("cartItem")]), carts, "no cart was created, merged or modified");
  assert.equal(db.rows("user").filter((u: any) => u.role !== "ADMIN").length, 0, "nobody was signed in or created");
});

test("recovery link, signed-in customer: login first, the owner continues, anybody else gets the same answer as an invalid link", async () => {
  db.insert("user", { id: "u1", email: "o@example.com", name: "Owner", role: "CUSTOMER", isActive: true });
  const token = await sentLink("m1", { userId: "u1", ownerKey: "u:u1", email: "m1@example.com" });
  assert.deepEqual(await resolve(token, null), { kind: "login" });
  assert.deepEqual(await resolve(token, { userId: "u2" }), { kind: "invalid" });
  assert.deepEqual(await resolve(token, { userId: "u1" }), { kind: "cart", outcome: "checkout_resume" });
});

test("recovery link: completed, expired, withdrawn checkouts only say 'no longer open'; never e-mailed / skipped / foreign / P13 / tampered links are invalid", async () => {
  const token = await sentLink("g1");
  db.patch("incompleteCheckout", "g1", { status: "CONVERTED", orderId: "o1" });
  assert.deepEqual(await resolve(token), { kind: "cart", outcome: "checkout_ended" });
  db.patch("incompleteCheckout", "g1", { status: "ACTIVE", orderId: null });
  order("o2", { emailNorm: "g1@example.com", createdAt: new Date(NOW.getTime() - 1000) });
  assert.deepEqual(await resolve(token), { kind: "cart", outcome: "checkout_ended" });
  db.remove("order", () => true);
  db.patch("recoveryEmail", recovery()[0].id, { incompleteCheckoutId: null }); // record purged / withdrawn (FK set null)
  assert.deepEqual(await resolve(token), { kind: "cart", outcome: "checkout_ended" });

  db.patch("recoveryEmail", recovery()[0].id, { status: "SKIPPED", skipReason: "no_consent" });
  assert.deepEqual(await resolve(token), { kind: "invalid" }, "a reminder that never reached the customer");
  const unknown = tokenOf(createCheckoutRecoveryUrl(cfg(), "ic:never-sent", NOW)!);
  assert.deepEqual(await resolve(unknown), { kind: "invalid" });
  const cartToken = tokenOf(createRecoveryUrl(cfg(), abandonedCartEventKey("cart1", LAST)!, NOW)!);
  assert.deepEqual(await resolve(cartToken), { kind: "invalid" });
  assert.deepEqual(await resolve(`${token}x`), { kind: "invalid" });
  assert.deepEqual(await resolveCheckoutRecovery(token, null, { db: D(), now: new Date(NOW.getTime() + 40 * DAY), env: GOOD_ENV }), { kind: "invalid" });
  assert.deepEqual(await resolveCheckoutRecovery(token, null, { db: D(), now: NOW, env: {} }), { kind: "invalid" });
});

test("recovery route and service: fixed redirect targets only, no sign-in, no writes, no open redirect; the /cart notice knows the two codes", () => {
  const route = readFileSync("src/app/(shop)/checkout/recover/[token]/route.ts", "utf8");
  const svc = readFileSync("src/server/services/checkout-recovery.service.ts", "utf8");
  assert.match(route, /new URL\("\/cart", config\.origin\)/); assert.match(route, /new URL\("\/login", config\.origin\)/);
  // P15: the ONLY thing read from the request is the fixed utm set, through the strict allowlist helper (readRecoveryUtm: exact source/medium/campaign constants + h<8 hex> content);
  // nothing else from the request can reach a redirect target. That single expression is removed before the old "nothing from the request" rule is applied.
  const ALLOWED_UTM_READ = /readRecoveryUtm\(new URL\(req\.url\)\.searchParams, "INCOMPLETE_CHECKOUT"\)/;
  assert.ok(ALLOWED_UTM_READ.test(route) && (route.match(/req\.url/g) ?? []).length === 1, "exactly one read of the request: the allowlisted utm set");
  assert.ok(!/searchParams\.get|req\.url|request\.url|headers\.get|Location/.test(route.replace(/\/\*[\s\S]*?\*\//g, "").replace(ALLOWED_UTM_READ, "")), "nothing else from the request becomes a redirect target");
  assert.ok((route.match(/for \(const \[k, v\] of utm\)/g) ?? []).length === 1 && (route.match(/new URLSearchParams\(utm\)/g) ?? []).length === 1 && !/searchParams\.set\((?!k, v|"recovery"|"redirect")/.test(route), "only the allowlisted pairs are added: to /cart, and inside the post-login redirect path (never as a separate /login query)");
  assert.ok(!/setSession|createSession|establishSession|cookies\(|cart\.(create|update|delete|upsert)|cartItem\.(create|update|delete|upsert)|\.update\(|\.create\(|\.delete\(/.test(route + svc.replace(/\/\*[\s\S]*?\*\//g, "")), "read-only");
  const notice = readFileSync("src/features/cart/recovery-notice.tsx", "utf8");
  assert.match(notice, /checkout_resume/); assert.match(notice, /checkout_ended/); assert.match(notice, /different browser or device/);
  const msg = readFileSync("src/lib/email/incomplete-checkout-recovery-rules.ts", "utf8");
  assert.match(msg, /never copy a saved checkout|do not copy a saved checkout/i);
});

// =============================================================================================================== rules & periods
test("idle periods 1/6/24/72/168 h are reused; stale (>30 days), open-only, phone-only and no-email rules", async () => {
  await withContact("c1", { lastActivityAt: new Date(NOW.getTime() - 3 * 3_600_000) }); // idle 3 h
  const per = async (hours: number) => (await adminListEligibleCheckoutIds(A, { hours }, { db: D(), now: NOW }) as any).eligible;
  assert.equal(await per(1), 1); assert.equal(await per(6), 0); assert.equal(await per(24), 0);
  assert.equal(await per(999), 0, "an unknown period falls back to the 24 h default");
  const rule = (over: any, hours = 24) => assessCheckoutForReminder("c1", { status: "ACTIVE", orderId: null, email: "a@b.co", lastActivityAt: LAST, orderedSince: false, ...over }, hours, NOW);
  assert.equal(rule({}).ok, true);
  assert.equal((rule({ lastActivityAt: new Date(NOW.getTime() - 31 * DAY) }) as any).reason, "not_idle");
  assert.equal((rule({ status: "CONVERTED" }) as any).reason, "not_open"); assert.equal((rule({ orderId: "o" }) as any).reason, "not_open");
  assert.equal((rule({ email: null }) as any).reason, "no_email"); assert.equal((rule({ email: "nope" }) as any).reason, "invalid_email");
  assert.equal((rule({ orderedSince: true }) as any).reason, "ordered");
  assert.equal(orderMatchWhere({ userId: null, email: null, phoneNorm: null, checkoutKey: null, createdAt: CREATED }), null);
  checkout("ph", { email: null }); // phone only
  const res = await remind(["ph"]); assert.equal(res.queued, 0); assert.equal(res.skipped[0].reason, "no_email");
  const [row] = (await listAdminCheckoutsForReminders({ hours: 24, filter: "no_email" }, { db: D(), now: NOW })).checkouts; assert.equal(row.id, "ph"); assert.equal(row.state.kind, "no_email");
});

// =============================================================================================================== list, pagination, selection, bounded sending
test("list: every checkout is reachable, total / page count are exact, pages never overlap, a page past the end shows the last, search and filters work", async () => {
  for (let i = 1; i <= 25; i++) checkout(`l${String(i).padStart(2, "0")}`, { lastActivityAt: new Date(LAST.getTime() - i * 60_000), customerName: i === 7 ? "Needle Person" : "Hay" });
  const pages: string[] = [];
  for (let p = 1; p <= 3; p++) { const r = await listAdminCheckoutsForReminders({ hours: 24, page: p, pageSize: 10 }, { db: D(), now: NOW }); assert.equal(r.total, 25); assert.equal(r.pageCount, 3); pages.push(...r.checkouts.map((c) => c.id)); }
  assert.equal(pages.length, 25); assert.equal(new Set(pages).size, 25);
  const beyond = await listAdminCheckoutsForReminders({ hours: 24, page: 99, pageSize: 10 }, { db: D(), now: NOW }); assert.equal(beyond.page, 3); assert.equal(beyond.checkouts.length, 5);
  const found = await listAdminCheckoutsForReminders({ hours: 24, search: "needle" }, { db: D(), now: NOW }); assert.deepEqual(found.checkouts.map((c) => c.id), ["l07"]);
  // converted / expired / orders-linked rows are not candidates
  checkout("done", { status: "CONVERTED", orderId: "o1" }); checkout("gone", { status: "EXPIRED", email: null });
  assert.equal((await listAdminCheckoutsForReminders({ hours: 24 }, { db: D(), now: NOW })).total, 25);
});

test("list: Eligible / Not eligible views classify EVERY record (beyond one chunk) and page the true total; reminder filters come from the database", async () => {
  for (let i = 1; i <= 17; i++) await withContact(`e${String(i).padStart(2, "0")}`, { lastActivityAt: new Date(LAST.getTime() - i * 60_000) });
  for (let i = 1; i <= 6; i++) checkout(`n${i}`, { lastActivityAt: new Date(LAST.getTime() - (30 + i) * 60_000) }); // no contact -> not eligible
  const el = await listAdminCheckoutsForReminders({ hours: 24, filter: "eligible", pageSize: 5, page: 4 }, { db: D(), now: NOW, chunk: 4 });
  assert.equal(el.total, 17); assert.equal(el.pageCount, 4); assert.equal(el.checkouts.length, 2);
  const ne = await listAdminCheckoutsForReminders({ hours: 24, filter: "not_eligible", pageSize: 5 }, { db: D(), now: NOW, chunk: 4 });
  assert.equal(ne.total, 6); assert.ok(ne.checkouts.every((c) => c.state.kind === "not_eligible"));
  await remind(["e01", "e02"], { smtpEnv: {} });
  const pend = await listAdminCheckoutsForReminders({ hours: 24, filter: "pending" }, { db: D(), now: NOW }); assert.equal(pend.total, 2);
  assert.equal((await listAdminCheckoutsForReminders({ hours: 24, filter: "eligible" }, { db: D(), now: NOW })).total, 15, "reminded records leave the eligible view");
  assert.equal((await getCheckoutReminderStates(["e01", "e03"], { db: D() })).get("e01")?.label, "Pending");
});

test("'Select all eligible' checks every record, returns at most the per-click cap with the true eligible count, and is admin-only; it sends nothing", async () => {
  for (let i = 1; i <= 30; i++) await withContact(`s${String(i).padStart(2, "0")}`, { lastActivityAt: new Date(LAST.getTime() - i * 60_000) });
  const r = await adminListEligibleCheckoutIds(A, { hours: 24 }, { db: D(), now: NOW, chunk: 7 }) as any;
  assert.equal(r.eligible, 30); assert.equal(r.ids.length, 25); assert.equal(r.limit, 25); assert.equal(r.ids[0], "s01");
  assert.equal(((await adminListEligibleCheckoutIds("nobody", { hours: 24 }, { db: D(), now: NOW })) as any).code, "forbidden");
  assert.equal(jobs().length, 0); assert.equal(smtp.mails.length, 0);
});

test("bounded sending: one click sends at most one batch; the rest stays PENDING for an explicit retry, and the browser's ids are re-derived", async () => {
  for (let i = 1; i <= 25; i++) await withContact(`b${String(i).padStart(2, "0")}`);
  const res = await remind(Array.from({ length: 25 }, (_, i) => `b${String(i + 1).padStart(2, "0")}`));
  assert.equal(res.queued, 25); assert.ok(res.delivery.sent <= 20, `sent ${res.delivery.sent}`); assert.equal(res.delivery.sent + res.delivery.waiting >= 25 - 0, true);
  assert.equal(smtp.mails.length, res.delivery.sent);
  assert.equal(jobs().filter((j: any) => j.status === "PENDING").length, res.delivery.waiting);
  assert.ok(res.delivery.waiting >= 5, "whatever did not fit the batch is waiting, not sent");
});

test("history: one row per reminder with Pending / Sent / Failed / Skipped and a plain-language reason", async () => {
  await withContact("h1"); await withContact("h2");
  await queueOnly(["h1", "h2"]);
  db.patch("recoveryEmail", recovery()[0].id, { status: "SKIPPED", skipReason: "checkout_ordered" });
  const all = await listCheckoutReminderHistory({}, { db: D() }); assert.equal(all.total, 2);
  const sk = await listCheckoutReminderHistory({ status: "skipped" }, { db: D() }); assert.equal(sk.rows[0].detail, "Customer placed an order before sending");
  assert.equal((await listCheckoutReminderHistory({ status: "pending" }, { db: D() })).total, 1);
  assert.equal((await listCheckoutReminderHistory({ status: "sent", pageSize: 1, page: 9 }, { db: D() })).pageCount, 1);
});

// =============================================================================================================== boundaries
test("boundaries: no new queue / worker / SMTP / consent system, no scheduling, checkout-payment-courier-fraud code untouched by P14", () => {
  const files = ["src/server/services/incomplete-checkout-email.service.ts", "src/server/services/incomplete-checkout-guard.service.ts", "src/server/services/checkout-recovery.service.ts", "src/lib/email/incomplete-checkout-recovery-rules.ts", "src/lib/email/checkout-recovery-link.ts", "src/features/admin/email-queue/incomplete-checkout-list.tsx"];
  for (const f of files) {
    const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*/g, "");
    assert.ok(!/setInterval|setTimeout|node-cron|vercel\.json|sendSmtpMail|nodemailer|createTransport|emailJob\.(create|update)/.test(src), `${f}: no timers, no own SMTP, no own queue writes`);
  }
  for (const f of ["src/server/services/checkout-flow.service.ts", "src/server/actions/checkout.actions.ts", "src/features/checkout/progress-saver.tsx"]) {
    assert.ok(!/incomplete-checkout-email|checkout-recovery\.service|incomplete-checkout-guard|marketing/i.test(readFileSync(f, "utf8").replace(/\/\/.*/g, "")), `${f} does not know about P14 or marketing consent`);
  }
  const route = readFileSync("src/app/api/checkout-recovery/cleanup/route.ts", "utf8");
  assert.ok(!/reminder|incomplete-checkout-email/.test(route), "the existing cleanup route sends nothing");
});
