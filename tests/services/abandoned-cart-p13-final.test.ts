/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P13 final fixes: (1) the recovery link really reconnects the right customer to their cart, safely; (2) the admin cart list paginates every matching cart.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { adminListEligibleCartIds, adminSendAbandonedCartReminders, listAdminAbandonedCarts, type CandidateSource } from "@/server/services/abandoned-cart-email.service";
import { resolveCartRecovery } from "@/server/services/cart-recovery.service";
import { RECOVERY_LINK_PREFIX, createRecoveryUrl } from "@/lib/email/recovery-link";
import { readUnsubscribeConfig } from "@/lib/email/unsubscribe-config";
import { abandonedCartEventKey } from "@/lib/email/marketing";

let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
const D = () => db as never;
const ENV = { EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE };
const DAY = 86_400_000;
const LAST = new Date(NOW.getTime() - 2 * DAY);
const SAVED: Record<string, string | undefined> = {};

beforeEach(() => {
  SAVED.RATE_LIMIT_ENABLED = process.env.RATE_LIMIT_ENABLED; process.env.RATE_LIMIT_ENABLED = "false";
  db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs();
});
afterEach(() => { logs.restore(); if (SAVED.RATE_LIMIT_ENABLED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED.RATE_LIMIT_ENABLED; });

function product(id = "p1", status = "ACTIVE") {
  if (!db.rows("product").some((p: any) => p.id === id)) db.insert("product", { id, name: `Item ${id}`, slug: `item-${id}`, type: "STANDARD", status, price: 1800, stock: 5 });
}
function cart(id: string, userId: string | null, over: { last?: Date; productId?: string; status?: string } = {}) {
  const pid = over.productId ?? "p1"; product(pid, over.status ?? "ACTIVE");
  db.insert("cart", { id, userId, guestToken: userId ? null : `g-${id}` });
  db.insert("cartItem", { id: `ci-${id}`, cartId: id, productId: pid, quantity: 2, updatedAt: over.last ?? LAST });
}
async function customer(id: string, email: string, consent = true) {
  db.insert("user", { id, email, name: `Cust ${id}`, role: "CUSTOMER", isActive: true });
  if (consent) await optedIn(db, email);
}
async function sentLink(cartId: string): Promise<string> {
  const res: any = await adminSendAbandonedCartReminders("admin-1", { cartIds: [cartId], hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: ENV, smtpEnv: SMTP_ENV, factory: smtp.factory });
  assert.equal(res.queued, 1, JSON.stringify(res));
  const m = smtp.mails.at(-1).text.match(/\/cart\/recover\/([A-Za-z0-9_.-]+)/);
  assert.ok(m);
  return m![1];
}
const recover = (token: unknown, userId: string | null, over: Record<string, unknown> = {}) => resolveCartRecovery(token, userId ? { userId } : null, { db: D(), now: NOW, env: ENV, ...over }) as Promise<any>;
const snapshot = () => JSON.stringify([db.rows("cart"), db.rows("cartItem")]);

// ------------------------------------------------------------------------------------------------------------------------------ 1. recovery

test("recovery: the cart's owner is reconnected to the SAME persisted cart; nothing is copied, replaced or modified", async () => {
  await customer("c1", "a@example.com"); cart("k1", "c1");
  const token = await sentLink("k1");
  const before = snapshot();
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "restored" });
  assert.equal(snapshot(), before);
  assert.equal(db.rows("cart").length, 1);
});

test("recovery: nobody is signed in or shown anything without a session; the visitor is sent to log in, then back to the link", async () => {
  await customer("c1", "a@example.com"); cart("k1", "c1");
  const token = await sentLink("k1");
  const before = snapshot();
  assert.deepEqual(await recover(token, null), { kind: "login" });
  assert.equal(snapshot(), before);
});

test("recovery: another customer, a guest cart, a missing cart and unknown abandonments are all just 'invalid' (no cart access, no hint)", async () => {
  await customer("c1", "a@example.com"); await customer("c2", "b@example.com"); cart("k1", "c1");
  const token = await sentLink("k1");
  assert.deepEqual(await recover(token, "c2"), { kind: "invalid" });
  db.patch("cart", "k1", { userId: null, guestToken: "g1" }); // owner removed: a guest cart is never recoverable through a link
  assert.deepEqual(await recover(token, "c1"), { kind: "invalid" });
  db.patch("cart", "k1", { userId: "c1", guestToken: null });
  // a validly signed link for an abandonment that was never e-mailed
  const cfg: any = readUnsubscribeConfig(ENV);
  const forged = createRecoveryUrl(cfg, abandonedCartEventKey("k1", new Date(LAST.getTime() - 1000))!, NOW)!.split(RECOVERY_LINK_PREFIX)[1];
  assert.deepEqual(await recover(forged, "c1"), { kind: "invalid" });
  db.remove("cartItem", () => true); db.remove("cart", () => true);
  assert.deepEqual(await recover(token, "c1"), { kind: "invalid" });
});

test("recovery: tampered, expired, wrong-secret, malformed tokens and a reminder that was never delivered are refused", async () => {
  await customer("c1", "a@example.com"); cart("k1", "c1");
  const token = await sentLink("k1");
  const [body, sig] = token.split(".");
  assert.deepEqual(await recover(`${body}.${sig.slice(0, -1)}A`, "c1"), { kind: "invalid" });
  assert.deepEqual(await recover(`${Buffer.from("ac:k1:1|99999999999").toString("base64url")}.${sig}`, "c1"), { kind: "invalid" });
  assert.deepEqual(await recover(token, "c1", { now: new Date(NOW.getTime() + 31 * DAY) }), { kind: "invalid" });
  assert.deepEqual(await recover(token, "c1", { env: { ...ENV, EMAIL_UNSUBSCRIBE_SECRET: "another-secret-another-secret-another-secret-1" } }), { kind: "invalid" });
  assert.deepEqual(await recover(token, "c1", { env: {} }), { kind: "invalid" });
  for (const bad of ["", "x", "//evil.com", undefined, 5]) assert.deepEqual(await recover(bad, "c1"), { kind: "invalid" });
  db.patch("recoveryEmail", (db.rows("recoveryEmail") as any[])[0].id, { status: "SKIPPED" }); // blocked before sending: the customer never received it
  assert.deepEqual(await recover(token, "c1"), { kind: "invalid" });
});

test("recovery: a cart used again since the reminder is never replaced by the old one; ordered, emptied and partly unavailable carts are reported", async () => {
  await customer("c1", "a@example.com"); cart("k1", "c1");
  const token = await sentLink("k1");

  db.insert("order", { id: "o1", userId: "c1", orderNumber: "GP-1", createdAt: new Date(NOW.getTime() - 1000) });
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "ordered" });
  db.remove("order", () => true);

  db.patch("product", "p1", { status: "ARCHIVED" });
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "partial" });
  db.patch("product", "p1", { status: "ACTIVE" });

  db.insert("cartItem", { id: "ci-new", cartId: "k1", productId: "p1", quantity: 1, updatedAt: new Date(NOW.getTime() - 60_000) });
  const before = snapshot();
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "changed" });
  assert.equal(snapshot(), before); // the customer's current cart is untouched

  db.remove("cartItem", () => true);
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "empty" });
});

test("recovery: a completed checkout (order placed AND cart emptied) is 'ordered', not 'empty'; a hand-emptied cart with no order is 'empty'", async () => {
  await customer("c1", "a@example.com"); cart("k1", "c1");
  const token = await sentLink("k1");
  db.insert("order", { id: "o-co", userId: "c1", orderNumber: "GP-7", createdAt: new Date(NOW.getTime() - 1000) });
  db.remove("cartItem", () => true); // checkout emptied the cart
  const before = snapshot();
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "ordered" });
  assert.equal(snapshot(), before);
  // the owner check still comes first: another customer learns nothing, and an order of the OWNER never counts for somebody else
  await customer("c2", "b@example.com");
  assert.deepEqual(await recover(token, "c2"), { kind: "invalid" });
  // an order placed BEFORE the abandonment does not count: the emptied cart is just empty
  db.remove("order", () => true);
  db.insert("order", { id: "o-old", userId: "c1", orderNumber: "GP-1", createdAt: new Date(LAST.getTime() - 1000) });
  assert.deepEqual(await recover(token, "c1"), { kind: "cart", outcome: "empty" });
  // expiry is still enforced before anything else
  assert.deepEqual(await recover(token, "c1", { now: new Date(NOW.getTime() + 31 * DAY) }), { kind: "invalid" });
});

test("recovery route: no request-derived redirect target, no automatic login, no cart writes", () => {
  const route = readFileSync("src/app/(shop)/cart/recover/[token]/route.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  // P15: the ONLY request read is the strict utm allowlist helper (exact constants, h<8 hex> content); everything else stays forbidden.
  const ALLOWED_UTM_READ = /readRecoveryUtm\(new URL\(req\.url\)\.searchParams, "ABANDONED_CART"\)/;
  assert.ok(ALLOWED_UTM_READ.test(route) && (route.match(/req\.url/g) ?? []).length === 1, "exactly one read of the request: the allowlisted utm set");
  assert.ok(!/req\.url|searchParams\.get|headers\.get|cookies\(\)\.set|createSession|establishSession/.test(route.replace(ALLOWED_UTM_READ, "")));
  assert.ok((route.match(/for \(const \[k, v\] of utm\)/g) ?? []).length === 1 && (route.match(/new URLSearchParams\(utm\)/g) ?? []).length === 1, "only the allowlisted pairs are added: to /cart, and inside the post-login redirect path (never as a separate /login query)");
  assert.ok(/config\.origin/.test(route));
  const service = readFileSync("src/server/services/cart-recovery.service.ts", "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  assert.ok(!/\.(create|update|updateMany|delete|deleteMany|upsert)\(/.test(service));
  const notice = readFileSync("src/features/cart/recovery-notice.tsx", "utf8");
  assert.ok(!/dangerouslySetInnerHTML|router\.|location/.test(notice));
});

// ----------------------------------------------------------------------------------------------------------------------------- 2. pagination

/** Candidate source over the in-memory carts (what the SQL does, minus the SQL): newest first, paged, with a total. */
function source(ids: { id: string; lastActivity: Date }[]): CandidateSource & { scans: number } {
  const s = {
    scans: 0,
    page: async (_h: number, _f: unknown, paging: { limit: number; offset: number }) => ({ total: ids.length, rows: ids.slice(paging.offset, paging.offset + paging.limit) }),
    async *scan() { s.scans += 1; for (let i = 0; i < ids.length; i += 100) yield ids.slice(i, i + 100); },
  };
  return s as never;
}
async function manyCarts(n: number, consentEvery: number) {
  const ids: { id: string; lastActivity: Date }[] = [];
  for (let i = 0; i < n; i++) {
    const last = new Date(LAST.getTime() - i * 1000);
    await customer(`u${i}`, `u${i}@example.com`, i % consentEvery === 0);
    cart(`k${i}`, `u${i}`, { last });
    ids.push({ id: `k${i}`, lastActivity: last });
  }
  return ids;
}

test("pagination: every matching cart is reachable (no 300 limit); total, page and page count are exact; pages never overlap", async () => {
  const ids = await manyCarts(345, 1);
  const src = source(ids);
  const seen = new Set<string>();
  let pages = 0;
  for (let page = 1; ; page++) {
    const r = await listAdminAbandonedCarts({ hours: 24, filter: "all", page, pageSize: 20 }, { db: D(), now: NOW, source: src });
    assert.equal(r.total, 345); assert.equal(r.pageCount, 18); assert.equal(r.page, page);
    for (const c of r.carts) { assert.ok(!seen.has(c.id)); seen.add(c.id); }
    pages += 1;
    if (page === r.pageCount) { assert.equal(r.carts.length, 5); break; }
    assert.equal(r.carts.length, 20);
  }
  assert.equal(pages, 18); assert.equal(seen.size, 345);
  const beyond = await listAdminAbandonedCarts({ hours: 24, filter: "all", page: 999, pageSize: 20 }, { db: D(), now: NOW, source: src });
  assert.equal(beyond.page, 18); assert.equal(beyond.carts.length, 5);
  const bad = await listAdminAbandonedCarts({ hours: 24, filter: "all", page: Number.NaN, pageSize: 20 }, { db: D(), now: NOW, source: src });
  assert.equal(bad.page, 1);
});

test("pagination: the Eligible / Not eligible views classify EVERY cart (beyond 300) and page the true total", async () => {
  const ids = await manyCarts(330, 10); // every 10th customer has consent: 33 eligible, 297 not
  const src = source(ids);
  const el = await listAdminAbandonedCarts({ hours: 24, filter: "eligible", page: 2, pageSize: 20 }, { db: D(), now: NOW, source: src });
  assert.equal(el.total, 33); assert.equal(el.pageCount, 2); assert.equal(el.carts.length, 13);
  const last = ids[329].id; // the OLDEST cart (index 329) has no consent: it must be reachable under Not eligible
  const ne1 = await listAdminAbandonedCarts({ hours: 24, filter: "not_eligible", page: 1, pageSize: 20 }, { db: D(), now: NOW, source: src });
  assert.equal(ne1.total, 297); assert.equal(ne1.pageCount, 15);
  const ne15 = await listAdminAbandonedCarts({ hours: 24, filter: "not_eligible", page: 15, pageSize: 20 }, { db: D(), now: NOW, source: src });
  assert.equal(ne15.carts.length, 17); assert.ok(ne15.carts.some((c) => c.id === last));
  assert.ok(ne15.carts.every((c) => c.state.kind === "not_eligible"));
});

test("pagination: 'Select all eligible' checks every cart, returns at most the per-click cap and reports the true eligible count; admin only; nothing is sent", async () => {
  const ids = await manyCarts(330, 10);
  const src = source(ids);
  const res: any = await adminListEligibleCartIds("admin-1", { hours: 24 }, { db: D(), now: NOW, source: src });
  assert.equal(res.ok, true); assert.equal(res.eligible, 33); assert.equal(res.ids.length, 25); assert.equal(res.limit, 25);
  assert.deepEqual(res.ids.slice(0, 3), ["k0", "k10", "k20"]);
  assert.equal(((await adminListEligibleCartIds("u0", { hours: 24 }, { db: D(), now: NOW, source: src })) as any).code, "forbidden");
  assert.equal(db.rows("emailJob").length, 0); assert.equal(smtp.mails.length, 0);
});

test("pagination: the page shows the total, the current page and keeps search, filters and the selection", () => {
  const page = readFileSync("src/app/admin/(dashboard)/abandoned-carts/page.tsx", "utf8");
  assert.ok(/matching cart/.test(page) && /Page \{page\} of \{pageCount\}/.test(page));
  assert.ok(/First/.test(page) && /Last/.test(page));
  assert.ok(!/truncated|newest 300|scanned/.test(page));
  assert.ok(/page: sp\.page/.test(page) && /q, filter/.test(page)); // links keep search + filters
  assert.ok(/key=\{`\$\{hours\}\|\$\{filter\}\|\$\{q\}`\}/.test(page)); // selection survives paging, resets when the view changes
  const svc = readFileSync("src/server/services/abandoned-cart-email.service.ts", "utf8") + readFileSync("src/server/services/abandoned-cart.service.ts", "utf8");
  assert.ok(!/ABANDONED_SCAN_LIMIT|= 300/.test(svc));
});
