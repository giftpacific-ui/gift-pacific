/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P15 follow-up: P13/P14 recovery attribution must survive login. /login is never tracked, so the validated utm allowlist travels INSIDE the post-login redirect path
 * (/cart/recover/<token>?utm_...), through password login (safeRedirectPath) and Google/Facebook OAuth (start -> signed state cookie -> callback), and is read again by the
 * recovery route, which forwards exactly the allowlisted set to /cart. Runs the real routes and services on the in-memory database.
 */
import { test, beforeEach, afterEach, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discardAfter, freshDb, runAs, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { adminSendAbandonedCartReminders } from "@/server/services/abandoned-cart-email.service";
import { adminSendIncompleteCheckoutReminders } from "@/server/services/incomplete-checkout-email.service";
import { GET as cartRecover } from "@/app/(shop)/cart/recover/[token]/route";
import { GET as checkoutRecover } from "@/app/(shop)/checkout/recover/[token]/route";
import { GET as oauthStart } from "@/app/api/auth/oauth/[provider]/start/route";
import { OAUTH_STATE_COOKIE, readOAuthState } from "@/lib/oauth/state";
import { safeRedirectPath } from "@/lib/url-safety";
import { isTrackablePath } from "@/lib/analytics/privacy";
import { RECOVERY_LINK_PREFIX } from "@/lib/email/recovery-link";
import { CHECKOUT_RECOVERY_LINK_PREFIX } from "@/lib/email/checkout-recovery-link";

let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
const D = () => db as never;
const ENV = { EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE };
const DAY = 86_400_000;
const LAST = new Date(NOW.getTime() - 2 * DAY);
const KEYS = ["RATE_LIMIT_ENABLED", "EMAIL_UNSUBSCRIBE_SECRET", "NEXT_PUBLIC_APP_URL", "AUTH_SECRET", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"];
const SAVED: Record<string, string | undefined> = {};
const jar = () => (globalThis as any).__TEST_COOKIES__ as Map<string, { value: string; options: any }>;

before(() => { for (const k of KEYS) SAVED[k] = process.env[k]; });
beforeEach(() => {
  process.env.RATE_LIMIT_ENABLED = "false"; process.env.EMAIL_UNSUBSCRIBE_SECRET = UNSUB_SECRET; process.env.NEXT_PUBLIC_APP_URL = UNSUB_BASE;
  process.env.AUTH_SECRET = "test-secret-test-secret-test-secret-1234"; process.env.GOOGLE_CLIENT_ID = "google-client"; process.env.GOOGLE_CLIENT_SECRET = "google-secret";
  db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs(); jar().clear();
});
afterEach(() => { logs.restore(); for (const k of KEYS) if (SAVED[k] === undefined) delete process.env[k]; else process.env[k] = SAVED[k]; });

const UTM_CART = "utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3d";
const UTM_CHECKOUT = "utm_source=email&utm_medium=email&utm_campaign=incomplete-checkout&utm_content=h0a1b2c3d";
const UTM_KEYS = ["utm_source", "utm_medium", "utm_campaign", "utm_content"];

// ---- fixtures: a real, e-mailed, signed recovery link for a signed-in customer's cart (P13) / saved checkout (P14)
async function p13Token(): Promise<string> {
  db.insert("user", { id: "c1", email: "a@example.com", name: "Cust", role: "CUSTOMER", isActive: true }); await optedIn(db, "a@example.com");
  if (!db.rows("product").length) db.insert("product", { id: "p1", name: "Item", slug: "item", type: "STANDARD", status: "ACTIVE", price: 1800, stock: 5 });
  db.insert("cart", { id: "k1", userId: "c1", guestToken: null });
  db.insert("cartItem", { id: "ci-k1", cartId: "k1", productId: "p1", quantity: 2, updatedAt: LAST });
  const res: any = await adminSendAbandonedCartReminders("admin-1", { cartIds: ["k1"], hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: ENV, smtpEnv: SMTP_ENV, factory: smtp.factory });
  assert.equal(res.queued, 1, JSON.stringify(res));
  return smtp.mails.at(-1).text.match(/\/cart\/recover\/([A-Za-z0-9_.-]+)/)![1];
}
async function p14Token(): Promise<string> {
  db.insert("user", { id: "c1", email: "m1@example.com", name: "Owner", role: "CUSTOMER", isActive: true }); await optedIn(db, "m1@example.com");
  if (!db.rows("product").length) db.insert("product", { id: "p1", name: "Item", slug: "item", type: "STANDARD", status: "ACTIVE", price: 1800, stock: 5 });
  db.insert("incompleteCheckout", {
    id: "m1", ownerKey: "u:c1", userId: "c1", status: "ACTIVE", email: "m1@example.com", phone: "01711000000", phoneNorm: "01711000000", customerName: "Typed",
    shippingAddress: { line1: "House 9", city: "Dhaka" }, deliveryZone: "DHAKA_CITY",
    items: [{ productId: "p1", variantId: null, name: "Item", variant: null, quantity: 2, unitPrice: 1800, unavailable: false }],
    itemCount: 2, subtotal: 3600, estimatedTotal: 3670, currency: "BDT", checkoutKey: null, consentAt: LAST, createdAt: LAST, lastActivityAt: LAST,
  });
  const res: any = await adminSendIncompleteCheckoutReminders("admin-1", { checkoutIds: ["m1"], hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: ENV, smtpEnv: SMTP_ENV, factory: smtp.factory });
  assert.equal(res.queued, 1, JSON.stringify(res));
  return smtp.mails.at(-1).text.match(/\/checkout\/recover\/([A-Za-z0-9_.-]+)/)![1];
}

type Route = (req: Request, ctx: { params: Promise<{ token: string }> }) => Promise<Response>;
const hit = (route: Route, token: string, query: string, as: { sub: string } | null) =>
  runAs(as, () => route(new Request(`${UNSUB_BASE}/x/recover/${token}${query ? `?${query}` : ""}`), { params: Promise.resolve({ token }) })) as Promise<Response>;
const loc = (res: Response) => new URL(res.headers.get("location")!);
const utmOf = (u: URL) => UTM_KEYS.map((k) => [k, u.searchParams.get(k)]);

/** The redirect value the /login URL carries, exactly as the browser (and Next's searchParams) would read it. */
function loginRedirect(res: Response): string {
  const login = loc(res);
  assert.equal(login.pathname, "/login");
  assert.deepEqual([...login.searchParams.keys()], ["redirect"], "the login URL carries ONLY the redirect; no separate utm on /login");
  return login.searchParams.get("redirect")!;
}
/** What the OAuth buttons render (social-login-buttons.tsx) -> what the start route reads. */
const oauthButtonUrl = (redirect: string) => new URL(`/api/auth/oauth/google/start?redirect=${encodeURIComponent(redirect)}`, UNSUB_BASE);
async function oauthRoundTrip(redirect: string) {
  const url = oauthButtonUrl(redirect);
  const startRes: any = await runAs(null, () => oauthStart({ url: url.toString(), nextUrl: url } as any, { params: Promise.resolve({ provider: "google" }) }));
  const cookie = startRes.setCookies.find((c: any) => c.name === OAUTH_STATE_COOKIE).value as string;
  const saved = await readOAuthState(cookie);
  assert.ok(saved);
  const cbUrl = new URL(`${UNSUB_BASE}/api/auth/oauth/google/callback?state=${saved!.state}&error=access_denied`);
  return { saved: saved!, cookie, cbUrl };
}

// ------------------------------------------------------------------------------------------------------------------------------------ tests

test("P13 logged-out: recovery route puts the four valid utm INSIDE the post-login redirect; login -> recovery -> /cart keeps all four", async () => {
  const token = await p13Token();
  const first = await hit(cartRecover, token, UTM_CART, null);
  assert.equal(first.status, 302);
  const redirect = loginRedirect(first);
  assert.equal(redirect, `${RECOVERY_LINK_PREFIX}${token}?${UTM_CART}`, "signed token path unchanged, then exactly the allowlisted utm");
  // password login: the login form sends the customer to safeRedirectPath(searchParams.get("redirect")) -- the whole path, query included
  const afterLogin = safeRedirectPath(redirect, "/account");
  assert.equal(afterLogin, redirect);
  const second = await hit(cartRecover, token, new URL(afterLogin, UNSUB_BASE).search.slice(1), { sub: "c1" });
  const cart = loc(second);
  assert.equal(cart.pathname, "/cart"); assert.equal(cart.searchParams.get("recovery"), "restored");
  assert.deepEqual(utmOf(cart), [["utm_source", "email"], ["utm_medium", "email"], ["utm_campaign", "abandoned-cart"], ["utm_content", "h0a1b2c3d"]]);
});

test("P14 logged-out: same for the incomplete-checkout link (owner must sign in first); all four utm survive to /cart", async () => {
  const token = await p14Token();
  const first = await hit(checkoutRecover, token, UTM_CHECKOUT, null);
  const redirect = loginRedirect(first);
  assert.equal(redirect, `${CHECKOUT_RECOVERY_LINK_PREFIX}${token}?${UTM_CHECKOUT}`);
  const afterLogin = safeRedirectPath(redirect, "/account");
  assert.equal(afterLogin, redirect);
  const second = await hit(checkoutRecover, token, new URL(afterLogin, UNSUB_BASE).search.slice(1), { sub: "c1" });
  const cart = loc(second);
  assert.equal(cart.pathname, "/cart"); assert.equal(cart.searchParams.get("recovery"), "checkout_resume");
  assert.deepEqual(utmOf(cart), [["utm_source", "email"], ["utm_medium", "email"], ["utm_campaign", "incomplete-checkout"], ["utm_content", "h0a1b2c3d"]]);
});

test("OAuth (Google/Facebook): the redirect with its utm survives the button link, the start route's signed state cookie and the callback redirect", async () => {
  for (const [route, prefix, utm, make] of [[cartRecover, RECOVERY_LINK_PREFIX, UTM_CART, p13Token], [checkoutRecover, CHECKOUT_RECOVERY_LINK_PREFIX, UTM_CHECKOUT, p14Token]] as const) {
    db = freshDb(); seedAdmins(db); smtp = makeSmtp(); discardAfter();
    const token = await make();
    const redirect = loginRedirect(await hit(route as Route, token, utm, null));
    assert.equal(redirect, `${prefix}${token}?${utm}`);
    // the button link decodes back to exactly the same redirect, the start route accepts it as a safe same-site path and stores it in the SIGNED state
    assert.equal(oauthButtonUrl(redirect).searchParams.get("redirect"), redirect);
    const { saved } = await oauthRoundTrip(redirect);
    assert.equal(saved.redirectTo, redirect, "signed OAuth state keeps the recovery path and its utm");
    assert.equal(safeRedirectPath(saved.redirectTo, "/account"), redirect);
  }
});

test("OAuth callback: a successful social login redirects to the stored recovery path unchanged (query included); Facebook uses the same code path", async () => {
  const src = readFileSync("src/app/api/auth/oauth/[provider]/callback/route.ts", "utf8");
  assert.match(src, /done\(req, isSafeRelativePath\(saved\.redirectTo\) \? saved\.redirectTo : "\/account"\)/, "callback redirects to the saved path as is");
  const token = await p13Token();
  const redirect = `${RECOVERY_LINK_PREFIX}${token}?${UTM_CART}`;
  const { cookie, saved } = await oauthRoundTrip(redirect);
  // the callback's `done` resolves the saved target against the request URL; query strings are preserved by URL resolution
  const resolved = new URL(saved.redirectTo, `${UNSUB_BASE}/api/auth/oauth/google/callback`);
  assert.equal(resolved.pathname, `${RECOVERY_LINK_PREFIX}${token}`); assert.deepEqual(utmOf(resolved), [["utm_source", "email"], ["utm_medium", "email"], ["utm_campaign", "abandoned-cart"], ["utm_content", "h0a1b2c3d"]]);
  const fb = readFileSync("src/app/api/auth/oauth/[provider]/start/route.ts", "utf8");
  assert.ok(/parseProvider\(/.test(fb) && !/GOOGLE/.test(fb.replace(/\/\/.*$/gm, "")), "one start route for both providers: nothing provider-specific about the redirect");
  assert.ok(cookie.length > 0);
});

test("invalid or extra query parameters are never forwarded: not to /login, not into the redirect path, not to /cart", async () => {
  const token = await p13Token();
  const hostile = `${UTM_CART}&utm_term=x&redirect=https://evil.example.org&recovery=hacked&next=//evil.example.org&utm_id=1`;
  const loginRes = await hit(cartRecover, token, hostile, null);
  const redirect = loginRedirect(loginRes);
  assert.equal(redirect, `${RECOVERY_LINK_PREFIX}${token}?${UTM_CART}`, "only the four allowlisted pairs, in order");
  assert.ok(!/evil|hacked|utm_term|utm_id|next=/.test(loginRes.headers.get("location")!));
  const cart = loc(await hit(cartRecover, token, hostile, { sub: "c1" }));
  assert.deepEqual([...cart.searchParams.keys()].sort(), ["recovery", ...UTM_KEYS].sort());
  // invalid utm values (wrong source, wrong campaign for this reminder type, bad content hash, script) -> NO utm anywhere, the plain redirect still works
  for (const bad of ["utm_source=evil&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3d", UTM_CHECKOUT, "utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3dZ", "utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=<script>", "utm_source=email&utm_medium=email&utm_campaign=abandoned-cart", "redirect=https://evil.example.org"]) {
    const r = loginRedirect(await hit(cartRecover, token, bad, null));
    assert.equal(r, `${RECOVERY_LINK_PREFIX}${token}`, bad);
  }
  const p14 = await p14Token();
  assert.equal(loginRedirect(await hit(checkoutRecover, p14, `${UTM_CART}&x=1`, null)), `${CHECKOUT_RECOVERY_LINK_PREFIX}${p14}`, "a P13 utm set is not valid for a P14 link");
  assert.equal(loginRedirect(await hit(checkoutRecover, p14, `${UTM_CHECKOUT}&redirect=//evil.example.org&x=1`, null)), `${CHECKOUT_RECOVERY_LINK_PREFIX}${p14}?${UTM_CHECKOUT}`);
});

test("existing logged-in recovery flows are unchanged; invalid / foreign tokens still get the plain 404; ownership is still enforced", async () => {
  const token = await p13Token();
  const ok = loc(await hit(cartRecover, token, UTM_CART, { sub: "c1" }));
  assert.equal(ok.pathname, "/cart"); assert.equal(ok.searchParams.get("recovery"), "restored"); assert.equal(utmOf(ok).filter(([, v]) => v).length, 4);
  const noUtm = loc(await hit(cartRecover, token, "", { sub: "c1" }));
  assert.deepEqual([...noUtm.searchParams.keys()], ["recovery"]);
  db.insert("user", { id: "c2", email: "b@example.com", name: "Other", role: "CUSTOMER", isActive: true });
  assert.equal((await hit(cartRecover, token, UTM_CART, { sub: "c2" })).status, 404, "another customer: same answer as an invalid link");
  assert.equal((await hit(cartRecover, `${token}x`, UTM_CART, null)).status, 404);
  const p14 = await p14Token();
  const ok14 = loc(await hit(checkoutRecover, p14, UTM_CHECKOUT, { sub: "c1" }));
  assert.equal(ok14.searchParams.get("recovery"), "checkout_resume"); assert.equal(utmOf(ok14).filter(([, v]) => v).length, 4);
  assert.equal((await hit(checkoutRecover, token, UTM_CHECKOUT, null)).status, 404, "a P13 token is not valid as a P14 link");
});

test("privacy unchanged: /login stays untracked, the login form and OAuth buttons still carry the redirect untouched, and the routes add nothing else", () => {
  for (const p of ["/login", "/login/", "/account", "/register", "/api/auth/oauth/google/start"]) assert.equal(isTrackablePath(p), false, p);
  const form = readFileSync("src/features/auth/login-form.tsx", "utf8");
  assert.match(form, /safeRedirectPath\(searchParams\.get\("redirect"\), "\/account"\)/); assert.match(form, /router\.push\(redirect\)/);
  const buttons = readFileSync("src/features/auth/social-login-buttons.tsx", "utf8");
  assert.match(buttons, /redirect=\$\{encodeURIComponent\(redirectTo\)\}/);
  for (const f of ["src/app/(shop)/cart/recover/[token]/route.ts", "src/app/(shop)/checkout/recover/[token]/route.ts"]) {
    const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.ok(!/login\.searchParams\.set\((?!"redirect")/.test(src), `${f}: nothing but the redirect is set on /login`);
    assert.ok(/new URLSearchParams\(utm\)/.test(src) && (src.match(/req\.url/g) ?? []).length === 1, `${f}: the only request read is readRecoveryUtm`);
  }
});
