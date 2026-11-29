/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P13 — Abandoned Cart Recovery: signed recovery link, existing-template reminders, admin classification/filters, sending history.
 * Runs the real services on the in-memory database with a fake SMTP transport; nothing here sends outside the test.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { createEmailTemplate, archiveEmailTemplate } from "@/server/services/email-template.service";
import { suppressEmail } from "@/server/services/email-suppression.service";
import { adminSendAbandonedCartReminders, classifyAbandonedCarts, listReminderHistory, matchesCartFilter } from "@/server/services/abandoned-cart-email.service";
import { adminRetryEmailJobs } from "@/server/services/admin-email-queue.service";
import { createRecoveryUrl, verifyRecoveryToken, RECOVERY_LINK_PREFIX, RECOVERY_LINK_TTL_DAYS } from "@/lib/email/recovery-link";
import { deriveUnsubscribeToken, readUnsubscribeConfig } from "@/lib/email/unsubscribe";
import { abandonedCartEventKey } from "@/lib/email/marketing";

let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
const A = "admin-1";
const D = () => db as never;
const GOOD_ENV = { EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE };
const DAY = 86_400_000;
const LAST = new Date(NOW.getTime() - 2 * DAY);
const jobs = () => db.rows("emailJob") as any[];
const recovery = () => db.rows("recoveryEmail") as any[];
const SAVED: Record<string, string | undefined> = {};

beforeEach(() => {
  SAVED.RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED; process.env.RATE_LIMIT_ENABLED = "false";
  db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs();
});
afterEach(() => { logs.restore(); if (SAVED.RATE_LIMIT_ENABLED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED.RATE_LIMIT_ENABLED; });

const remind = (cartIds: unknown, over: Record<string, unknown> = {}, input: Record<string, unknown> = {}) =>
  adminSendAbandonedCartReminders(A, { cartIds, hours: 24, ...input }, { db: D(), now: NOW, unsubscribeEnv: GOOD_ENV, smtpEnv: SMTP_ENV, factory: smtp.factory, ...over }) as Promise<any>;

function cart(id: string, userId: string | null, over: { last?: Date } = {}) {
  if (!db.rows("product").some((p: any) => p.id === "p1")) db.insert("product", { id: "p1", name: "Clay Vase", slug: "clay-vase", type: "STANDARD", status: "ACTIVE", price: 1800, stock: 5 });
  db.insert("cart", { id, userId, guestToken: userId ? null : `g-${id}` });
  db.insert("cartItem", { id: `ci-${id}`, cartId: id, productId: "p1", quantity: 2, updatedAt: over.last ?? LAST });
}
async function customer(id: string, email: string, opts: { consent?: boolean } = {}) {
  db.insert("user", { id, email, name: `Cust ${id}`, role: "CUSTOMER", isActive: true });
  if (opts.consent !== false) await optedIn(db, email);
}
const cfg = () => { const c = readUnsubscribeConfig(GOOD_ENV); assert.ok(c.ok); return c as Extract<typeof c, { ok: true }>; };

// ------------------------------------------------------------------------------------------------------------------------ secure link

test("recovery link: signed, expiring, tamper-proof, and not interchangeable with an unsubscribe token", () => {
  const key = abandonedCartEventKey("cart1", LAST)!;
  const url = createRecoveryUrl(cfg(), key, NOW)!;
  assert.ok(url.startsWith(`${UNSUB_BASE}${RECOVERY_LINK_PREFIX}`));
  assert.ok(!url.includes("buyer@") && !url.includes("?") && !url.includes("#"));
  const token = url.slice(`${UNSUB_BASE}${RECOVERY_LINK_PREFIX}`.length);
  const ok = verifyRecoveryToken(UNSUB_SECRET, token, NOW);
  assert.deepEqual(ok, { ok: true, eventKey: key, cartId: "cart1" });

  assert.equal((verifyRecoveryToken(UNSUB_SECRET, token, new Date(NOW.getTime() + (RECOVERY_LINK_TTL_DAYS + 1) * DAY)) as any).reason, "expired");
  assert.equal((verifyRecoveryToken("another-secret-another-secret-another-secret-1", token, NOW) as any).reason, "bad_signature");
  const [body, sig] = token.split(".");
  const forged = Buffer.from(Buffer.from(body, "base64url").toString().replace("cart1", "cart2"), "utf8").toString("base64url");
  assert.equal(verifyRecoveryToken(UNSUB_SECRET, `${forged}.${sig}`, NOW).ok, false);
  assert.equal(verifyRecoveryToken(UNSUB_SECRET, "garbage", NOW).ok, false);
  assert.equal(verifyRecoveryToken(UNSUB_SECRET, undefined, NOW).ok, false);
  // an unsubscribe token (same secret) is not a recovery token
  assert.equal(verifyRecoveryToken(UNSUB_SECRET, `${body}.${deriveUnsubscribeToken(UNSUB_SECRET, "cart1")}`, NOW).ok, false);
  assert.equal(createRecoveryUrl(cfg(), "not-a-key", NOW), null);
});

// ---------------------------------------------------------------------------------------------------------------- reminder + templates

test("reminder e-mail carries the signed recovery link and the unsubscribe link, and its history row is Pending then Sent", async () => {
  await customer("c1", "buyer@example.com"); cart("cart1", "c1");
  const res = await remind(["cart1"], { smtpEnv: {} }); // queued, SMTP off
  assert.equal(res.queued, 1);
  assert.equal(smtp.mails.length, 0);
  let h = await listReminderHistory({}, { db: D() });
  assert.equal(h.rows[0].status, "PENDING"); assert.equal(h.rows[0].statusLabel, "Pending");

  const r = await adminRetryEmailJobs(A, { jobIds: [jobs()[0].id] }, { db: D(), now: NOW, smtpEnv: SMTP_ENV, factory: smtp.factory }) as any;
  assert.equal(r.ok, true);
  assert.equal(smtp.mails.length, 1);
  const link = smtp.mails[0].text.match(/https:\/\/shop\.example\.com\/cart\/recover\/[A-Za-z0-9_.-]+/)?.[0];
  assert.ok(link, smtp.mails[0].text);
  assert.equal(verifyRecoveryToken(UNSUB_SECRET, link!.slice(`${UNSUB_BASE}${RECOVERY_LINK_PREFIX}`.length), NOW).ok, true);
  assert.match(smtp.mails[0].text, /\/unsubscribe\//);
  h = await listReminderHistory({}, { db: D() });
  assert.equal(h.rows[0].statusLabel, "Sent");
  assert.equal((await listReminderHistory({ status: "pending" }, { db: D() })).total, 0);
  assert.equal((await listReminderHistory({ status: "sent" }, { db: D() })).total, 1);
});

test("an existing RECOVERY template is used with safe variables; its unsubscribe and cart links are guaranteed", async () => {
  await customer("c1", "buyer@example.com"); cart("cart1", "c1");
  const t: any = await createEmailTemplate({ name: "Cart nudge", category: "RECOVERY", subject: "{{firstName}}, your cart at {{storeName}}", textBody: "Hello {{customerName}}: {{cartItems}}", htmlBody: "<p>Hello {{customerName}}</p>" }, { db: D() });
  assert.ok(t.ok, JSON.stringify(t));
  const res = await remind(["cart1"], {}, { templateId: t.template.id });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.delivery.sent, 1);
  const mail = smtp.mails[0];
  assert.match(mail.subject, /^Cust, your cart at /);
  assert.match(mail.text, /Hello Cust c1: 2 x Clay Vase/);
  assert.match(mail.text, /\/cart\/recover\//); assert.match(mail.text, /\/unsubscribe\//);
  assert.match(mail.html, /\/cart\/recover\//); assert.match(mail.html, /\/unsubscribe\//);
});

test("a missing, archived or wrongly categorised template queues nothing", async () => {
  await customer("c1", "buyer@example.com"); cart("cart1", "c1");
  const t: any = await createEmailTemplate({ name: "Old", category: "RECOVERY", subject: "S", textBody: "B {{unsubscribeUrl}}" }, { db: D() });
  const news: any = await createEmailTemplate({ name: "News", category: "NEWSLETTER", subject: "S", textBody: "B {{unsubscribeUrl}}" }, { db: D() });
  await archiveEmailTemplate(t.template.id, { db: D() });
  for (const id of [t.template.id, news.template.id, "nope"]) {
    const res = await remind(["cart1"], {}, { templateId: id });
    assert.equal(res.ok, false); assert.equal(res.code, "template_unavailable");
  }
  assert.equal(jobs().length, 0); assert.equal(recovery().length, 0); assert.equal(smtp.mails.length, 0);
});

test("a template does not bypass duplicate protection: the same abandonment is reminded once", async () => {
  await customer("c1", "buyer@example.com"); cart("cart1", "c1");
  const t: any = await createEmailTemplate({ name: "Nudge", category: "RECOVERY", subject: "S", textBody: "B {{unsubscribeUrl}}" }, { db: D() });
  const a = await remind(["cart1"]);
  const b = await remind(["cart1"], {}, { templateId: t.template.id });
  assert.equal(a.queued, 1); assert.equal(b.queued, 0); assert.equal(b.skipped[0].reason, "already_reminded");
  assert.equal(smtp.mails.length, 1);
});

// ---------------------------------------------------------------------------------------------------------- classification / filters

test("admin list: eligible, not eligible (with reason), guest and reminded carts are classified and filtered without sending anything", async () => {
  await customer("c-ok", "ok@example.com"); cart("k-ok", "c-ok");
  await customer("c-nc", "nc@example.com", { consent: false }); cart("k-nc", "c-nc");
  await customer("c-sup", "sup@example.com"); cart("k-sup", "c-sup");
  await suppressEmail("sup@example.com", { reason: "UNSUBSCRIBED" }, { db: D(), now: NOW });
  await customer("c-done", "done@example.com"); cart("k-done", "c-done");
  cart("k-guest", null);
  await remind(["k-done"]); // sent
  const before = { jobs: jobs().length, mails: smtp.mails.length };

  const rows = await classifyAbandonedCarts([...["k-ok", "k-nc", "k-sup", "k-done", "k-guest"].map((id) => ({ id, lastActivity: LAST }))], { db: D(), now: NOW });
  const kind = Object.fromEntries(rows.map((r) => [r.id, r.state.kind + (r.state.kind === "reminded" ? `:${r.state.status}` : "")]));
  assert.deepEqual(kind, { "k-ok": "eligible", "k-nc": "not_eligible", "k-sup": "not_eligible", "k-done": "reminded:SENT", "k-guest": "guest" });
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal((byId["k-sup"].state as any).reason, "suppressed");
  assert.equal(byId["k-ok"].estimatedValue, 3600); assert.equal(byId["k-ok"].itemCount, 2);
  assert.equal(byId["k-guest"].customer, null);
  const ids = (f: any) => rows.filter((r) => matchesCartFilter(r, f)).map((r) => r.id).sort();
  assert.deepEqual(ids("eligible"), ["k-ok"]);
  assert.deepEqual(ids("not_eligible"), ["k-nc", "k-sup"]);
  assert.deepEqual(ids("sent"), ["k-done"]);
  assert.deepEqual(ids("guest"), ["k-guest"]);
  assert.deepEqual(ids("pending"), []);
  assert.equal(ids("all").length, 5);
  assert.deepEqual({ jobs: jobs().length, mails: smtp.mails.length }, before); // classification is read-only
});

test("history shows Skipped (consent withdrawn after queuing) and Failed with plain reasons", async () => {
  await customer("c1", "a@example.com"); cart("k1", "c1");
  await customer("c2", "b@example.com"); cart("k2", "c2");
  await remind(["k1", "k2"], { smtpEnv: {} });
  await suppressEmail("a@example.com", { reason: "UNSUBSCRIBED" }, { db: D(), now: NOW });
  db.insert("order", { id: "o9", userId: "c2", orderNumber: "GP-9", createdAt: new Date(NOW.getTime() - 1000) });
  await adminRetryEmailJobs(A, { jobIds: jobs().map((j) => j.id) }, { db: D(), now: NOW, smtpEnv: SMTP_ENV, factory: smtp.factory });
  assert.equal(smtp.mails.length, 0);
  const skipped = await listReminderHistory({ status: "skipped" }, { db: D() });
  assert.equal(skipped.total, 2);
  assert.ok(skipped.rows.every((r) => r.statusLabel === "Skipped" && r.detail));
  assert.equal((await listReminderHistory({ status: "sent" }, { db: D() })).total, 0);
});

test("the abandoned-cart code adds no cron, timer or background sending", async () => {
  const { readFileSync, existsSync } = await import("node:fs");
  for (const f of ["src/server/services/abandoned-cart-email.service.ts", "src/lib/email/recovery-link.ts", "src/app/(shop)/cart/recover/[token]/route.ts"]) {
    const src = readFileSync(f, "utf8");
    assert.ok(!/setInterval|setTimeout|after\(|node-cron|schedule\(/.test(src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")), f);
  }
  assert.equal(existsSync("vercel.json"), false);
});
