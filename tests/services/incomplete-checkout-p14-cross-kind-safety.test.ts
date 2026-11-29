/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P14 final cross-kind safety corrections:
 *   1. the 72-hour window counts from `sentAt` (SENT) / `queuedAt` (PENDING, QUEUED), never from `createdAt` when a better timestamp exists, at enqueue, pre-SMTP
 *      and in BOTH admin eligibility classifications;
 *   2. P13 and P14 cannot both send to one contact when their workers run concurrently (per-contact advisory lock + durable pre-SMTP send claim);
 *   3. the P13 admin list shows the "recently reminded" skip reason before the admin tries to send.
 *
 * HONESTY NOTE: these tests run on the in-memory database (tests/setup/fake-db.ts). It serialises transactions and its advisory lock is a no-op, so it proves the
 * LOGIC (claim rows, visibility of the claim to the other worker while SMTP is in flight, window anchors, that the lock statement is issued inside the transaction
 * with the contact's key), NOT PostgreSQL's real lock behaviour. The real-database protocol test is tests/integration/recovery-claim.postgres.test.ts and only runs
 * when TEST_DATABASE_URL is set; without it, it is SKIPPED (not passed).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { discardAfter, freshDb as baseFreshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { adminSendIncompleteCheckoutReminders, classifyIncompleteCheckouts } from "@/server/services/incomplete-checkout-email.service";
import { adminListEligibleCartIds, adminSendAbandonedCartReminders, classifyAbandonedCarts } from "@/server/services/abandoned-cart-email.service";
import { adminRetryEmailJobs } from "@/server/services/admin-email-queue.service";
import { deliverEmailJob } from "@/server/services/email-queue.service";
import { suppressEmail } from "@/server/services/email-suppression.service";
import { claimRecoverySend, hasOtherKindSendInFlight, hasRecentOtherKindRecovery } from "@/server/services/incomplete-checkout-guard.service";
import { abandonedCartEventKey } from "@/lib/email/marketing";
import { CART_SKIP_LABEL, crossKindWindowWhere, isInsideCrossKindWindow, RECOVERY_SEND_CLAIM_STALE_MS, recoveryWindowAnchor } from "@/lib/email/recovery-rules";
import { CHECKOUT_SKIP_LABEL } from "@/lib/email/incomplete-checkout-recovery-rules";

/**
 * The DATABASE clock of the in-memory double. Every fresh database starts with it at NOW (the fixture's fixed moment) and a test can move it; it is deliberately a
 * different thing from the application `now` handed to the services, because the whole point of the clock-skew fix is that only this one decides claim freshness.
 */
let DB_NOW: Date = NOW;
const freshDb = () => { const d = baseFreshDb(); d.databaseClock = () => DB_NOW; return d; };

let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
const A = "admin-1";
const D = () => db as never;
const GOOD_ENV = { EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE };
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LAST = new Date(NOW.getTime() - 2 * DAY);
const CREATED = new Date(LAST.getTime() - HOUR);
const ago = (ms: number) => new Date(NOW.getTime() - ms);
const jobs = () => db.rows("emailJob") as any[];
const recovery = () => db.rows("recoveryEmail") as any[];
const SAVED: Record<string, string | undefined> = {};
/** db.rows() returns COPIES: to change a stored row use db.patch. */
const patchRec = (id: string, data: Record<string, unknown>) => db.patch("recoveryEmail", id, data);
const recOf = (kind: "ABANDONED_CART" | "INCOMPLETE_CHECKOUT") => recovery().find((r: any) => r.kind === kind)!;
const unsubscribeAll = (at: Date) => db.rows("marketingConsent").forEach((c: any) => db.patch("marketingConsent", c.id, { unsubscribedAt: at }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  SAVED.RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED; process.env.RATE_LIMIT_ENABLED = "false";
  DB_NOW = NOW; db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs();
});
afterEach(() => { logs.restore(); if (SAVED.RATE_LIMIT_ENABLED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED.RATE_LIMIT_ENABLED; });

const remind = (checkoutIds: unknown, over: Record<string, unknown> = {}) =>
  adminSendIncompleteCheckoutReminders(A, { checkoutIds, hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: GOOD_ENV, smtpEnv: SMTP_ENV, factory: smtp.factory, ...over }) as Promise<any>;
const remindCart = (cartIds: string[], over: Record<string, unknown> = {}) =>
  adminSendAbandonedCartReminders(A, { cartIds, hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: GOOD_ENV, smtpEnv: SMTP_ENV, factory: smtp.factory, ...over }) as Promise<any>;
const queueOnly = (ids: unknown) => remind(ids, { smtpEnv: {} });
const queueCartOnly = (ids: string[]) => remindCart(ids, { smtpEnv: {} });
const deliver = (jobId: string, now: Date = NOW) => deliverEmailJob(jobId, { db: D(), now, env: SMTP_ENV, factory: smtp.factory } as never);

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
async function customerWithCart(email: string) {
  seedProduct();
  db.insert("user", { id: "u9", email, name: "Cust", role: "CUSTOMER", isActive: true });
  db.insert("cart", { id: "cart9", userId: "u9", guestToken: null });
  db.insert("cartItem", { id: "ci9", cartId: "cart9", productId: "p1", quantity: 1, updatedAt: LAST });
  return optedIn(db, email);
}
/** One contact (pair@example.com) who is BOTH a customer with an abandoned cart and the e-mail on a saved checkout. */
async function pair() { const { contact } = await customerWithCart("pair@example.com"); checkout("c1", { email: "pair@example.com" }); return contact; }
const otherRow = (contactId: string, over: Record<string, unknown>) =>
  db.insert("recoveryEmail", { id: `x${db.rows("recoveryEmail").length + 1}`, kind: "ABANDONED_CART", eventKey: `ac:zz${db.rows("recoveryEmail").length}:1`, step: 1, contactId, ...over });

// ======================================================================================================================= 1. the 72-hour window (pure rules)
test("window anchor: SENT counts from sentAt, PENDING/QUEUED from queuedAt, with safe fallbacks; createdAt is only a fallback", () => {
  const created = ago(80 * HOUR), queued = ago(70 * HOUR), sent = ago(1 * HOUR);
  assert.equal(recoveryWindowAnchor({ status: "SENT", sentAt: sent, queuedAt: queued, createdAt: created }), sent);
  assert.equal(recoveryWindowAnchor({ status: "SENT", sentAt: null, queuedAt: queued, createdAt: created }), queued, "SENT without sentAt falls back to queuedAt");
  assert.equal(recoveryWindowAnchor({ status: "SENT", sentAt: null, queuedAt: null, createdAt: created }), created, "...then to createdAt");
  assert.equal(recoveryWindowAnchor({ status: "QUEUED", sentAt: sent, queuedAt: queued, createdAt: created }), queued, "QUEUED never uses sentAt");
  assert.equal(recoveryWindowAnchor({ status: "PENDING", queuedAt: null, createdAt: created }), created, "PENDING without queuedAt falls back to createdAt");
});

test("window membership: queued > 72h ago but SENT inside the window blocks; sent > 72h ago does not, whatever createdAt says; SKIPPED/FAILED never block", () => {
  const old = ago(80 * HOUR), recent = ago(1 * HOUR);
  assert.equal(isInsideCrossKindWindow({ status: "SENT", queuedAt: old, sentAt: recent, createdAt: old }, NOW), true, "the reported bug: queued 80h ago, sent 1h ago");
  assert.equal(isInsideCrossKindWindow({ status: "SENT", queuedAt: recent, sentAt: old, createdAt: recent }, NOW), false, "sent 80h ago: outside, even though the row was created/queued recently");
  assert.equal(isInsideCrossKindWindow({ status: "QUEUED", queuedAt: recent, createdAt: old }, NOW), true);
  assert.equal(isInsideCrossKindWindow({ status: "QUEUED", queuedAt: old, createdAt: recent }, NOW), false, "queued 80h ago: outside, even though createdAt is recent");
  assert.equal(isInsideCrossKindWindow({ status: "PENDING", queuedAt: null, createdAt: recent }, NOW), true);
  assert.equal(isInsideCrossKindWindow({ status: "SKIPPED", queuedAt: recent, createdAt: recent }, NOW), false);
  assert.equal(isInsideCrossKindWindow({ status: "FAILED", queuedAt: recent, createdAt: recent }, NOW), false);
  assert.equal(isInsideCrossKindWindow({ status: "QUEUED", queuedAt: recent, createdAt: recent }, NOW, { sentOnly: true }), false, "pre-SMTP (sentOnly): a merely queued row does not block");
  assert.equal(isInsideCrossKindWindow({ status: "SENT", sentAt: ago(72 * HOUR), createdAt: old }, NOW), true, "exactly 72h is still inside (same boundary as before)");
  assert.equal(isInsideCrossKindWindow({ status: "SENT", sentAt: ago(72 * HOUR + 1), createdAt: old }, NOW), false);
});

test("the database query (crossKindWindowWhere) agrees with the pure rule for every anchor combination", async () => {
  const { contact } = await customerWithCart("pair@example.com");
  const old = ago(80 * HOUR), recent = ago(1 * HOUR);
  const cases: Record<string, unknown>[] = [
    { status: "SENT", sentAt: recent, queuedAt: old, createdAt: old }, { status: "SENT", sentAt: old, queuedAt: recent, createdAt: recent },
    { status: "SENT", sentAt: null, queuedAt: recent, createdAt: old }, { status: "SENT", sentAt: null, queuedAt: old, createdAt: recent },
    { status: "SENT", sentAt: null, queuedAt: null, createdAt: recent }, { status: "SENT", sentAt: null, queuedAt: null, createdAt: old },
    { status: "QUEUED", queuedAt: recent, createdAt: old }, { status: "QUEUED", queuedAt: old, createdAt: recent }, { status: "QUEUED", queuedAt: null, createdAt: recent },
    { status: "PENDING", queuedAt: old, createdAt: recent }, { status: "PENDING", queuedAt: null, createdAt: old },
    { status: "SKIPPED", skipReason: "x", queuedAt: recent, createdAt: recent }, { status: "FAILED", queuedAt: recent, createdAt: recent },
  ];
  for (const sentOnly of [false, true]) for (const [i, c] of cases.entries()) {
    db.tables.recoveryEmail = [];
    otherRow(contact.id, { ...c, eventKey: `ac:case${i}:1` });
    const expected = isInsideCrossKindWindow(c as never, NOW, { sentOnly });
    const actual = await hasRecentOtherKindRecovery(D(), { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: NOW, sentOnly });
    assert.equal(actual, expected, `case ${i} ${JSON.stringify(c)} sentOnly=${sentOnly}`);
  }
  assert.ok(crossKindWindowWhere(ago(72 * HOUR), true).OR.length === 3);
});

// ======================================================================================================================= 1. window at enqueue / pre-SMTP / admin
test("enqueue: a P13 reminder QUEUED 80h ago but SENT 1h ago blocks a P14 reminder; the same for P14 -> P13", async () => {
  const contact = await pair();
  otherRow(contact.id, { kind: "ABANDONED_CART", status: "SENT", createdAt: ago(80 * HOUR), queuedAt: ago(80 * HOUR), sentAt: ago(1 * HOUR) });
  const res = await remind(["c1"]);
  assert.equal(res.queued, 0); assert.equal(res.skipped[0].reason, "recently_reminded"); assert.equal(jobs().length, 0);

  db.tables.recoveryEmail = [];
  otherRow(contact.id, { kind: "INCOMPLETE_CHECKOUT", eventKey: "ic:zz", status: "SENT", createdAt: ago(80 * HOUR), queuedAt: ago(80 * HOUR), sentAt: ago(1 * HOUR) });
  const cart = await remindCart(["cart9"]);
  assert.equal(cart.queued, 0); assert.equal(cart.skipped[0].reason, "recently_reminded");
});

test("enqueue: SENT more than 72h ago does not block even if the row was created/queued recently; QUEUED > 72h ago does not block, QUEUED < 72h does", async () => {
  const contact = await pair();
  otherRow(contact.id, { status: "SENT", createdAt: ago(1 * HOUR), queuedAt: ago(1 * HOUR), sentAt: ago(80 * HOUR) });
  assert.equal((await queueOnly(["c1"])).queued, 1, "sent 80h ago: outside the window");

  for (const [queuedAt, createdAt, blocks] of [[ago(80 * HOUR), ago(1 * HOUR), false], [ago(1 * HOUR), ago(80 * HOUR), true]] as const) {
    db.tables.recoveryEmail = []; db.tables.emailJob = [];
    otherRow(contact.id, { status: "QUEUED", queuedAt, createdAt });
    const res = await queueOnly(["c1"]);
    assert.equal(res.queued, blocks ? 0 : 1, `queuedAt ${queuedAt.toISOString()} createdAt ${createdAt.toISOString()}`);
  }
});

test("pre-SMTP: a P13 reminder queued 80h ago but SENT 1h ago stops the P14 e-mail at the worker; one sent 80h ago (created recently) does not", async () => {
  for (const sentRecently of [true, false]) {
    db = freshDb(); smtp = makeSmtp(); seedAdmins(db);
    const { contact } = await optedIn(db, "c1@example.com");
    checkout("c1");
    await queueOnly(["c1"]);
    otherRow(contact.id, sentRecently
      ? { status: "SENT", createdAt: ago(80 * HOUR), queuedAt: ago(80 * HOUR), sentAt: ago(1 * HOUR) }
      : { status: "SENT", createdAt: ago(1 * HOUR), queuedAt: ago(1 * HOUR), sentAt: ago(80 * HOUR) });
    await deliver(jobs()[0].id);
    if (sentRecently) { assert.equal(smtp.mails.length, 0); assert.equal(recOf("INCOMPLETE_CHECKOUT").skipReason, "recently_reminded"); }
    else { assert.equal(smtp.mails.length, 1, "sent 80h ago: outside the window, the reminder goes out"); assert.equal(recOf("INCOMPLETE_CHECKOUT").status, "SENT"); }
  }
});

test("admin classification (P14 list): the same anchors decide Eligible / Not eligible", async () => {
  const contact = await pair();
  const classify = async () => ((await classifyIncompleteCheckouts(db.rows("incompleteCheckout") as any, { db: D(), now: NOW, hours: 24 }))[0].state as any);
  otherRow(contact.id, { status: "SENT", createdAt: ago(80 * HOUR), queuedAt: ago(80 * HOUR), sentAt: ago(1 * HOUR) });
  assert.equal((await classify()).reason, "recently_reminded");
  db.tables.recoveryEmail = [];
  otherRow(contact.id, { status: "SENT", createdAt: ago(1 * HOUR), queuedAt: ago(1 * HOUR), sentAt: ago(80 * HOUR) });
  assert.equal((await classify()).kind, "eligible");
});

// ======================================================================================================================= 3. P13 admin display
const classifyCarts = (over: Record<string, unknown> = {}) => classifyAbandonedCarts([{ id: "cart9", lastActivity: LAST }], { db: D(), now: NOW, ...over });

test("P13 admin list: a contact with a recent P14 reminder is Not eligible with the recently-reminded reason BEFORE any send is attempted", async () => {
  const contact = await pair();
  assert.equal((await classifyCarts())[0].state.kind, "eligible", "baseline: nothing sent yet");
  otherRow(contact.id, { kind: "INCOMPLETE_CHECKOUT", eventKey: "ic:zz", status: "SENT", createdAt: ago(80 * HOUR), queuedAt: ago(80 * HOUR), sentAt: ago(1 * HOUR) });
  const [row] = await classifyCarts();
  assert.equal(row.state.kind, "not_eligible");
  assert.equal((row.state as any).reason, "recently_reminded");
  assert.equal(row.state.label, CART_SKIP_LABEL.recently_reminded);
  assert.equal(CART_SKIP_LABEL.recently_reminded, CHECKOUT_SKIP_LABEL.recently_reminded, "one wording on both lists");
  assert.equal(smtp.mails.length, 0); assert.equal(jobs().length, 0, "classification sends and queues nothing");
});

test("P13 admin list: a QUEUED P14 reminder also counts; one outside the window, a SKIPPED or a FAILED one does not", async () => {
  const contact = await pair();
  const kindOf = async () => (await classifyCarts())[0].state as any;
  otherRow(contact.id, { kind: "INCOMPLETE_CHECKOUT", eventKey: "ic:q", status: "QUEUED", queuedAt: ago(2 * HOUR), createdAt: ago(2 * HOUR) });
  assert.equal((await kindOf()).reason, "recently_reminded");
  for (const row of [
    { status: "QUEUED", queuedAt: ago(80 * HOUR), createdAt: ago(1 * HOUR) }, { status: "SENT", sentAt: ago(80 * HOUR), queuedAt: ago(1 * HOUR), createdAt: ago(1 * HOUR) },
    { status: "SKIPPED", skipReason: "no_consent", queuedAt: ago(1 * HOUR), createdAt: ago(1 * HOUR) }, { status: "FAILED", queuedAt: ago(1 * HOUR), createdAt: ago(1 * HOUR) },
  ]) {
    db.tables.recoveryEmail = [];
    otherRow(contact.id, { kind: "INCOMPLETE_CHECKOUT", eventKey: "ic:q", ...row });
    assert.equal((await kindOf()).kind, "eligible", JSON.stringify(row));
  }
});

test("P13 admin list: consent / suppression reasons still win over the recent-reminder reason, and 'Select all eligible' leaves the contact out", async () => {
  const contact = await pair();
  otherRow(contact.id, { kind: "INCOMPLETE_CHECKOUT", eventKey: "ic:zz", status: "SENT", sentAt: ago(1 * HOUR), queuedAt: ago(2 * HOUR), createdAt: ago(2 * HOUR) });
  const source = { page: async () => ({ total: 0, rows: [] }), scan: async function* () { yield [{ id: "cart9", lastActivity: LAST }]; } };
  const listed = await adminListEligibleCartIds(A, { hours: 24 }, { db: D(), now: NOW, source } as never);
  assert.ok(listed.ok); assert.deepEqual((listed as any).ids, []); assert.equal((listed as any).eligible, 0);
  unsubscribeAll(new Date(NOW.getTime() - 1_000));
  assert.equal(((await classifyCarts())[0].state as any).reason, "no_consent");
});

test("P13 send-time behaviour is unchanged: the click itself still skips a recently reminded contact with the same reason", async () => {
  const contact = await pair();
  otherRow(contact.id, { kind: "INCOMPLETE_CHECKOUT", eventKey: "ic:zz", status: "SENT", sentAt: ago(1 * HOUR), queuedAt: ago(80 * HOUR), createdAt: ago(80 * HOUR) });
  const res = await remindCart(["cart9"]);
  assert.equal(res.queued, 0); assert.equal(res.skipped[0].reason, "recently_reminded"); assert.equal(smtp.mails.length, 0);
});

// ======================================================================================================================= 2. concurrency (in-memory database; see the note at the top)
function spyAdvisoryLocks() {
  const calls: string[] = []; const original = (db as any).$executeRaw.bind(db);
  (db as any).$executeRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => { if (strings.join("?").includes("pg_advisory_xact_lock")) calls.push(String(values[0])); return original(strings, ...values); };
  return calls;
}

test("concurrent ENQUEUE: a P13 and a P14 click for the same contact at the same moment queue exactly ONE reminder, under the contact's advisory lock", async () => {
  const contact = await pair();
  const locks = spyAdvisoryLocks();
  const [p13, p14] = await Promise.all([queueCartOnly(["cart9"]), queueOnly(["c1"])]);
  assert.equal(p13.queued + p14.queued, 1, "exactly one of the two clicks queued a reminder");
  const loser = p13.queued ? p14 : p13;
  assert.equal(loser.skipped[0].reason, "recently_reminded");
  assert.equal(jobs().length, 1); assert.equal(recovery().length, 1);
  assert.ok(locks.length >= 2 && locks.every((k) => k === `recovery-contact:${contact.id}`), `both transactions took the contact's lock: ${JSON.stringify(locks)}`);
});

/** Two reminders for one contact, BOTH QUEUED with a job each (how it arises after an admin retry of a FAILED job): P14 first, then P13 queued while the P14 row was FAILED. */
async function bothQueued() {
  const contact = await pair();
  await queueOnly(["c1"]);
  const p14Id = recovery()[0].id; patchRec(p14Id, { status: "FAILED" }); // the P14 job failed once...
  await queueCartOnly(["cart9"]); // ...so the P13 click was allowed to queue
  patchRec(p14Id, { status: "QUEUED", errorCode: null }); // ...and the admin retried the P14 job: now both are QUEUED
  const rows = recovery();
  assert.equal(rows.length, 2); assert.ok(rows.every((r: any) => r.status === "QUEUED"));
  const job = (kind: string) => jobs().find((j: any) => j.kind === kind)!;
  return { contact, job13: job("abandoned-cart"), job14: job("incomplete-checkout") };
}
const slowSmtp = (ms = 25) => { smtp.behaviour = async (m: any) => { await sleep(ms); return { messageId: "<id@gmail.com>", accepted: [m.to], rejected: [] }; }; };

test("concurrent PRE-SMTP: two QUEUED reminders (P13 + P14) processed at the same time send exactly ONE e-mail, whichever worker gets there first", async () => {
  for (const order of ["p13-first", "p14-first"] as const) {
    db = freshDb(); smtp = makeSmtp(); seedAdmins(db); slowSmtp();
    const { job13, job14 } = await bothQueued();
    const locks = spyAdvisoryLocks();
    const runs = order === "p13-first" ? [deliver(job13.id), deliver(job14.id)] : [deliver(job14.id), deliver(job13.id)];
    await Promise.all(runs);
    assert.equal(smtp.mails.length, 1, `${order}: exactly one e-mail left`);
    const sent = recovery().filter((r: any) => r.status === "SENT"), skipped = recovery().filter((r: any) => r.status === "SKIPPED");
    assert.equal(sent.length, 1); assert.equal(skipped.length, 1); assert.equal(skipped[0].skipReason, "recently_reminded");
    assert.equal(jobs().filter((j: any) => j.status === "SENT").length, 1);
    assert.equal(jobs().filter((j: any) => j.status === "FAILED" && j.errorCode === "recently_reminded").length, 1, "the loser job is closed without SMTP");
    assert.ok(recovery().every((r: any) => r.sendClaimedAt == null), "claims are cleared once settled");
    assert.ok(locks.length >= 2 && locks.every((k) => k.startsWith("recovery-contact:")), "the gate's cross-kind step ran under the contact's advisory lock");
  }
});

test("concurrent PRE-SMTP: the worker that is mid-SMTP is visible to the other kind through its send claim (not only through a later SENT)", async () => {
  const { contact, job13, job14 } = await bothQueued();
  let release!: () => void; const hold = new Promise<void>((r) => { release = r; });
  smtp.behaviour = async (m: any) => { await hold; return { messageId: "<id@gmail.com>", accepted: [m.to], rejected: [] }; };
  const first = deliver(job13.id);
  try {
    for (let i = 0; i < 200 && !recovery().some((r: any) => r.kind === "ABANDONED_CART" && r.sendClaimedAt); i += 1) await sleep(2);
    const p13 = recovery().find((r: any) => r.kind === "ABANDONED_CART");
    assert.ok(p13.sendClaimedAt instanceof Date, "the P13 row carries the claim while SMTP is in flight"); assert.equal(p13.status, "QUEUED");
    assert.equal(await hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT" }), true);
    assert.equal(await hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "ABANDONED_CART" }), false, "a claim blocks only the OTHER kind");
    assert.equal(await deliver(job14.id), "skipped"); assert.equal(smtp.mails.length, 1, "only the first mail is in flight; the P14 worker did not send");
  } finally { release(); } // never leave the held SMTP call hanging, even when an assertion above fails
  assert.equal(await first, "sent");
  assert.equal(smtp.mails.length, 1);
  assert.equal(recOf("ABANDONED_CART").status, "SENT"); assert.equal(recOf("ABANDONED_CART").sendClaimedAt, null);
});

test("send claim lifecycle: a stale claim (crashed worker) does not block; a transient SMTP failure releases the claim; two merely QUEUED rows still never block each other", async () => {
  const { contact, job13, job14 } = await bothQueued();
  const p13Id = recOf("ABANDONED_CART").id;
  patchRec(p13Id, { sendClaimedAt: ago(RECOVERY_SEND_CLAIM_STALE_MS + 1_000) });
  assert.equal(await hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT" }), false, "stale claim ignored");
  patchRec(p13Id, { sendClaimedAt: ago(RECOVERY_SEND_CLAIM_STALE_MS - 1_000) });
  assert.equal(await hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT" }), true, "fresh claim honoured");
  patchRec(p13Id, { sendClaimedAt: null });
  assert.equal(await hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "INCOMPLETE_CHECKOUT" }), false, "no claim = merely queued = no block");

  // A transient SMTP failure puts the job back to PENDING: its claim is released so the other kind is not held back.
  smtp.behaviour = async () => { throw Object.assign(new Error("try later"), { code: "ETIMEDOUT" }); };
  const out = await deliver(job13.id);
  assert.ok(["retry_scheduled", "deferred"].includes(String(out)), `unexpected outcome ${String(out)}`);
  assert.equal(recovery().find((r: any) => r.kind === "ABANDONED_CART").sendClaimedAt, null, "claim released after the failed attempt");
  smtp.behaviour = async (m: any) => ({ messageId: "<id@gmail.com>", accepted: [m.to], rejected: [] });
  assert.equal(await deliver(job14.id), "sent", "the P14 e-mail may go out: nothing of the other kind was sent or is in flight");
});

test("claimRecoverySend: in-flight and sent-inside-window both refuse; sent outside the window does not; a row that is no longer QUEUED is not claimed", async () => {
  const { contact } = await bothQueued();
  const p14 = recOf("INCOMPLETE_CHECKOUT").id, p13 = recOf("ABANDONED_CART").id;
  assert.equal(await claimRecoverySend(D(), { id: p14, contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: NOW }), "claimed");
  assert.ok(recovery().find((r: any) => r.id === p14).sendClaimedAt instanceof Date, "the claim is stored on the row");
  assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: NOW }), "other_kind_sending");
  assert.equal(recovery().find((r: any) => r.id === p13).sendClaimedAt ?? null, null, "a refused claim leaves no mark");

  patchRec(p14, { status: "SENT", sentAt: ago(1 * HOUR), sendClaimedAt: null, queuedAt: ago(80 * HOUR) }); // queued long ago, sent inside the window
  assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: NOW }), "other_kind_recent");

  patchRec(p14, { sentAt: ago(80 * HOUR), queuedAt: ago(1 * HOUR) }); // sent outside the window
  assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: NOW }), "claimed");

  patchRec(p13, { status: "SKIPPED", skipReason: "no_consent", sendClaimedAt: null });
  assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: NOW }), "not_queued");
});

test("existing protections hold under the new gate: consent withdrawn / unsubscribe still stops BOTH sends first, and nothing is claimed for a recipient who may not be mailed", async () => {
  const { job13, job14 } = await bothQueued();
  unsubscribeAll(new Date(NOW.getTime() - 1_000));
  assert.equal(await deliver(job14.id), "skipped"); assert.equal(await deliver(job13.id), "skipped");
  assert.equal(smtp.mails.length, 0);
  assert.ok(recovery().every((r: any) => r.status === "SKIPPED" && r.skipReason === "no_consent"), "the consent verdict is still the reason (not the cross-kind guard)");
  assert.ok(recovery().every((r: any) => r.sendClaimedAt == null));
});

test("a suppressed address is still refused for both kinds (suppression is checked before any claim, so nothing is claimed)", async () => {
  const { job13, job14 } = await bothQueued();
  await suppressEmail("pair@example.com", { reason: "ADMIN" }, { db: D() });
  assert.equal(await deliver(job14.id), "skipped"); assert.equal(await deliver(job13.id), "skipped");
  assert.equal(smtp.mails.length, 0);
  assert.ok(recovery().every((r: any) => r.status === "SKIPPED" && r.skipReason === "suppressed" && r.sendClaimedAt == null), JSON.stringify(recovery().map((r: any) => [r.status, r.skipReason])));
});

test("retry of a FAILED reminder: the claim is cleared by the release and the gate runs again (blocked when the other kind was sent meanwhile, allowed otherwise)", async () => {
  for (const otherSent of [true, false]) {
    db = freshDb(); smtp = makeSmtp(); seedAdmins(db);
    const contact = await pair();
    smtp.behaviour = async () => { throw Object.assign(new Error("boom"), { code: "ECONNRESET" }); };
    await remind(["c1"]);
    smtp.mails.length = 0; smtp.behaviour = async (m: any) => ({ messageId: "<id@gmail.com>", accepted: [m.to], rejected: [] });
    db.patch("emailJob", jobs()[0].id, { status: "FAILED", errorCode: "smtp_unavailable" });
    patchRec(recovery()[0].id, { status: "FAILED", errorCode: "smtp_unavailable", sendClaimedAt: ago(1_000) }); // a leftover claim must not survive the retry
    if (otherSent) otherRow(contact.id, { kind: "ABANDONED_CART", status: "SENT", sentAt: ago(1 * HOUR), queuedAt: ago(80 * HOUR), createdAt: ago(80 * HOUR) });
    const r = (await adminRetryEmailJobs(A, { jobIds: [jobs()[0].id] }, { db: D(), now: NOW, smtpEnv: SMTP_ENV, factory: smtp.factory })) as any;
    assert.equal(r.ok, true);
    const rec = recOf("INCOMPLETE_CHECKOUT");
    if (otherSent) { assert.equal(smtp.mails.length, 0); assert.equal(rec.status, "SKIPPED"); assert.equal(rec.skipReason, "recently_reminded"); }
    else { assert.equal(smtp.mails.length, 1); assert.equal(rec.status, "SENT"); }
    assert.equal(rec.sendClaimedAt ?? null, null);
  }
});

// ======================================================================================================================= 4. clock skew: the DATABASE clock is the only clock
// The Local PC and Vercel can disagree by minutes. The 5-minute in-flight claim window must therefore be decided by the database clock alone: `now` handed to a
// service (the application clock) may be anything, and an active database claim must still look active, a dead one still look dead.
const SKEWS = [-60 * 60_000, -10 * 60_000, -6 * 60_000, 0, 6 * 60_000, 10 * 60_000, 60 * 60_000];
const MIN = 60_000;
const at = (skew: number) => new Date(NOW.getTime() + skew);
const rawSpy = () => {
  const calls: { sql: string; values: unknown[] }[] = [];
  for (const m of ["$queryRaw", "$executeRaw"] as const) {
    const original = (db as any)[m].bind(db);
    (db as any)[m] = async (strings: TemplateStringsArray, ...values: unknown[]) => { calls.push({ sql: strings.join("?"), values }); return original(strings, ...values); };
  }
  return calls;
};

test("clock skew: sendClaimedAt is written with the DATABASE clock, whatever the application clock says", async () => {
  for (const skew of SKEWS) {
    db = freshDb(); seedAdmins(db);
    const { contact } = await bothQueued();
    const p14 = recOf("INCOMPLETE_CHECKOUT").id;
    DB_NOW = new Date(NOW.getTime() + 7_000);
    assert.equal(await claimRecoverySend(D(), { id: p14, contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: at(skew) }), "claimed", `skew ${skew}`);
    const stamped = recovery().find((r: any) => r.id === p14).sendClaimedAt as Date;
    assert.ok(stamped instanceof Date);
    assert.equal(stamped.getTime(), DB_NOW.getTime(), `skew ${skew}: the claim carries the database time, not the worker's clock (${at(skew).toISOString()})`);
  }
});

test("clock skew: an ACTIVE database claim is never seen as expired, for any pair of application clocks (claiming worker x checking worker)", async () => {
  const { contact } = await bothQueued();
  const p13 = recOf("ABANDONED_CART").id, p14 = recOf("INCOMPLETE_CHECKOUT").id;
  for (const claimerSkew of SKEWS) {
    for (const checkerSkew of SKEWS) {
      patchRec(p13, { sendClaimedAt: null }); patchRec(p14, { sendClaimedAt: null });
      DB_NOW = NOW;
      assert.equal(await claimRecoverySend(D(), { id: p14, contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: at(claimerSkew) }), "claimed");
      DB_NOW = new Date(NOW.getTime() + 4 * MIN); // the claim is 4 minutes old on the database clock: active
      const label = `claimer clock ${claimerSkew / MIN}min, checker clock ${checkerSkew / MIN}min`;
      assert.equal(await hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "ABANDONED_CART", now: at(checkerSkew) } as never), true, label);
      assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: at(checkerSkew) }), "other_kind_sending", label);
      assert.equal(recovery().find((r: any) => r.id === p13).sendClaimedAt ?? null, null, `${label}: the refused worker left no claim`);
    }
  }
});

test("clock skew: a claim EXPIRES only when the database clock says so (5 minutes), for any application clock", async () => {
  const { contact } = await bothQueued();
  const p13 = recOf("ABANDONED_CART").id, p14 = recOf("INCOMPLETE_CHECKOUT").id;
  for (const skew of SKEWS) {
    patchRec(p13, { sendClaimedAt: null }); patchRec(p14, { sendClaimedAt: null });
    DB_NOW = NOW;
    assert.equal(await claimRecoverySend(D(), { id: p14, contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: NOW }), "claimed");
    const probe = () => hasOtherKindSendInFlight(D(), { contactId: contact.id, kind: "ABANDONED_CART", now: at(skew) } as never);
    DB_NOW = new Date(NOW.getTime() + RECOVERY_SEND_CLAIM_STALE_MS - 1_000);
    assert.equal(await probe(), true, `skew ${skew / MIN}min: 1s inside the window on the database clock`);
    DB_NOW = new Date(NOW.getTime() + RECOVERY_SEND_CLAIM_STALE_MS);
    assert.equal(await probe(), true, `skew ${skew / MIN}min: exactly at the boundary is still fresh (same >= rule as before)`);
    DB_NOW = new Date(NOW.getTime() + RECOVERY_SEND_CLAIM_STALE_MS + 1_000);
    assert.equal(await probe(), false, `skew ${skew / MIN}min: 1s past the window on the database clock`);
    assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: at(skew) }), "claimed", `skew ${skew / MIN}min: the dead claim no longer blocks`);
  }
});

test("clock skew: the application time never reaches the SQL of the claim (no Date or epoch value is bound; the statements read clock_timestamp())", async () => {
  const { contact } = await bothQueued();
  const p14 = recOf("INCOMPLETE_CHECKOUT").id, p13 = recOf("ABANDONED_CART").id;
  const skewed = at(10 * MIN);
  const calls = rawSpy();
  assert.equal(await claimRecoverySend(D(), { id: p14, contactId: contact.id, kind: "INCOMPLETE_CHECKOUT", now: skewed }), "claimed");
  assert.equal(await claimRecoverySend(D(), { id: p13, contactId: contact.id, kind: "ABANDONED_CART", now: skewed }), "other_kind_sending");
  const claimSql = calls.filter((c) => c.sql.includes("sendClaimedAt"));
  assert.ok(claimSql.length >= 3, `in-flight checks and the claim write went through raw SQL: ${claimSql.length}`);
  for (const c of claimSql) {
    assert.ok(c.sql.includes("clock_timestamp()"), `reads the database clock: ${c.sql}`);
    assert.ok(c.values.every((v) => !(v instanceof Date) && v !== skewed.getTime()), `no application time is bound: ${JSON.stringify(c.values)}`);
  }
  const inFlight = claimSql.find((c) => c.sql.includes("SELECT"))!;
  assert.deepEqual(inFlight.values, [contact.id, "ABANDONED_CART", RECOVERY_SEND_CLAIM_STALE_MS], "only the contact, the other kind (the P14 claimer looks for P13) and the window LENGTH are bound");
});

test("clock skew, end to end: a worker whose clock is 10 minutes AHEAD of (or the claiming worker 10 minutes ahead of) the other still cannot send the other kind while SMTP is in flight", async () => {
  // Clocks at or after the moment the jobs were queued: a worker whose clock is earlier than that cannot even pick the job up (the queue honours its own schedule).
  // Clocks BEHIND are covered at claim level by the all-pairs test above.
  for (const [firstClock, secondClock] of [[NOW, at(10 * MIN)], [at(10 * MIN), NOW], [NOW, at(60 * MIN)], [at(60 * MIN), NOW]] as const) {
    db = freshDb(); smtp = makeSmtp(); seedAdmins(db);
    const { job13, job14 } = await bothQueued();
    let release!: () => void; const hold = new Promise<void>((r) => { release = r; });
    smtp.behaviour = async (m: any) => { await hold; return { messageId: "<id@gmail.com>", accepted: [m.to], rejected: [] }; };
    const first = deliver(job13.id, firstClock);
    const label = `first worker clock ${(firstClock.getTime() - NOW.getTime()) / MIN}min, second ${(secondClock.getTime() - NOW.getTime()) / MIN}min`;
    try {
      for (let i = 0; i < 200 && !recovery().some((r: any) => r.kind === "ABANDONED_CART" && r.sendClaimedAt); i += 1) await sleep(2);
      assert.ok(recOf("ABANDONED_CART").sendClaimedAt instanceof Date, `${label}: the first worker holds the claim`);
      assert.equal(await deliver(job14.id, secondClock), "skipped", label);
      assert.equal(smtp.mails.length, 1, `${label}: the second worker did not send`);
    } finally { release(); }
    assert.equal(await first, "sent", label);
    assert.equal(smtp.mails.length, 1, label);
    assert.equal(recOf("INCOMPLETE_CHECKOUT").skipReason, "recently_reminded", label);
  }
});

test("SQL parity: the claim SQL in the PostgreSQL integration test is the production SQL (database clock, same window, same status guard)", () => {
  const norm = (t: string) => t.replace(/\s+/g, " ");
  const prod = norm(readFileSync(path.resolve(process.cwd(), "src/server/services/incomplete-checkout-guard.service.ts"), "utf8"));
  const integrationRaw = readFileSync(path.resolve(process.cwd(), "tests/integration/recovery-claim.postgres.test.ts"), "utf8");
  const start = integrationRaw.indexOf("async function claim(");
  const integration = norm(integrationRaw.slice(start, integrationRaw.indexOf("\ntest(", start)));
  assert.ok(start > 0 && integration.length > 200, "found the claim() steps in the integration test");
  for (const fragment of [
    `r."sendClaimedAt" >= (clock_timestamp() AT TIME ZONE 'UTC') - (`,
    `::double precision * interval '1 millisecond')`,
    `r."status" = 'QUEUED'::"EmailDeliveryStatus"`,
    `SET "sendClaimedAt" = (clock_timestamp() AT TIME ZONE 'UTC')`,
    `"status" = 'QUEUED'::"EmailDeliveryStatus"`,
    `pg_advisory_xact_lock(hashtext(`,
  ]) {
    assert.ok(prod.includes(fragment), `production SQL has: ${fragment}`);
    assert.ok(integration.includes(fragment), `integration SQL has: ${fragment}`);
  }
  assert.ok(!/\bnow\(\)|UTC_NOW/.test(integration), "the integration claim() reads no now() / helper clock: only clock_timestamp(), as production does");
  assert.ok(!/input\.now/.test(prod.slice(prod.indexOf("export async function hasOtherKindSendInFlight"), prod.indexOf("export async function lockContactForRecovery"))), "hasOtherKindSendInFlight never reads an application clock");
});
