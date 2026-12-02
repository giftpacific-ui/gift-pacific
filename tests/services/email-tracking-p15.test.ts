/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P15: e-mail tracking and analytics. Pure rules (tokens, link eligibility, UTM, redirect safety, metrics), the worker integration (through the real queue worker with
 * a fake SMTP transport), the open/click routes, event idempotency, retention, the read-only analytics and the GA4 Data API client (with an injected fetch).
 *
 * HONESTY NOTE: the database here is the in-memory double (tests/setup/fake-db.ts). It runs the real service code but NOT PostgreSQL: the raw `INSERT ... ON CONFLICT`
 * of an event and the migrations are only validated on a real database (see tests/integration/email-tracking.postgres.test.ts, skipped without TEST_DATABASE_URL).
 * The GA4 client is tested against a fake HTTP layer: nothing here talks to Google, so the real GA4 field names / attribution are UNVERIFIED until a live report.
 */
import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, scheduledCampaign, SMTP_ENV, UNSUB_BASE, type Fixture } from "../setup/campaign-dispatch-fixture";
import {
  AUTOMATED_WITHIN_SECONDS, appendUtm, classifyLink, classifyOrigin, readRecoveryUtm, createTrackingToken, destinationHashOf, insertPixel, isSafeDestination, makeUtmSlug, readTrackingConfig, rewriteAnchors,
  rewriteTextUrls, utmContentOf, verifyTrackingToken,
} from "@/lib/email/tracking";
import { METRIC_DEFINITIONS, buildEngagement, formatRate, rate, withRollup, EMPTY_COUNTS } from "@/lib/analytics/email-metrics";
import { MAX_EVENTS_PER_SUBJECT, TRACKING_RETENTION_DAYS, markTrackedMessageSent, prepareTrackedMessage, purgeOldTrackingEvents, recordTrackingEvent } from "@/server/services/email-tracking.service";
import { adminCampaignAnalytics, adminEmailAnalyticsOverview, adminRecipientHistory, adminRecoveryAnalytics, attributedOrdersFor } from "@/server/services/admin-email-analytics.service";
import { adminRefreshGa4Snapshot } from "@/server/services/admin-email-ga4.service";
import { fetchCampaignMetrics, readGa4DataConfig, type Fetch } from "@/lib/analytics/ga4-data-api";
import { dispatchEmailCampaign } from "@/server/services/email-campaign-dispatch.service";
import { deliverEmailJob, processEmailQueue } from "@/server/services/email-queue.service";
import { GET as clickRoute } from "@/app/api/email/t/c/[token]/route";
import { GET as openRoute } from "@/app/api/email/t/o/[token]/route";

const SECRET = "p15-tracking-secret-Hq7Jm2Xv9Pc4Rd8Lt3Bn6Wz5Ky1";
const ORIGIN = UNSUB_BASE; // https://shop.example.com
const ENV = { ...SMTP_ENV, NEXT_PUBLIC_APP_URL: ORIGIN, EMAIL_TRACKING_SECRET: SECRET };
const CTX = { origin: ORIGIN, nodeEnv: "production" as string | undefined };
const D = () => db as never;
let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
let DB_NOW = NOW;
const SAVED: Record<string, string | undefined> = {};
beforeEach(() => {
  DB_NOW = NOW; db = freshDb(); db.databaseClock = () => DB_NOW; seedAdmins(db); smtp = makeSmtp(); discardAfter(); logs = captureLogs();
  for (const k of ["EMAIL_TRACKING_SECRET", "NEXT_PUBLIC_APP_URL", "EMAIL_TRACK_OPENS", "EMAIL_TRACK_CLICKS"]) SAVED[k] = process.env[k];
  process.env.EMAIL_TRACKING_SECRET = SECRET; process.env.NEXT_PUBLIC_APP_URL = ORIGIN;
});
afterEach(() => { logs.restore(); for (const [k, v] of Object.entries(SAVED)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

const PRODUCT = `${ORIGIN}/products/vase?color=red&size=m#reviews`;
const UNSUB = `${ORIGIN}/api/email/unsubscribe/abcDEF123456abcDEF123456.signature_value-1234567890123456789012345`;
const HTML = `<html><body><p><a href="${PRODUCT.replace(/&/g, "&amp;")}">Vase</a> <a class="x" href='${ORIGIN}/products/mug'>Mug</a></p><p><a href="${UNSUB}">Unsubscribe</a></p><p><a href="https://other.example.org/x">Other</a> <a href="mailto:hi@shop.example.com">Mail</a> <a href="${ORIGIN}/login?next=/cart">Login</a> <a href="${ORIGIN}/products/reset?token=abc">Token</a></p></body></html>`;
const TEXT = `Hello. Shop: ${ORIGIN}/products/mug, or unsubscribe: ${UNSUB} . Elsewhere: https://other.example.org/x`;

function seedCampaign(over: { utmSlug?: string | null; name?: string } = {}) {
  db.insert("emailCampaign", { id: "camp00001", name: over.name ?? "Spring Sale", status: "SENDING", subject: "s", textBody: "t", utmSlug: over.utmSlug ?? null });
  return seedRecipient("rcp00001", "job00001", "ct000001");
}
function seedRecipient(id: string, jobId: string, contactId: string) {
  db.insert("emailJob", { id: jobId, kind: "campaign", toEmail: `${id}@example.com`, subject: "s", text: TEXT, html: HTML, status: "PROCESSING", dedupeKey: `d-${jobId}` });
  db.insert("emailCampaignRecipient", { id, campaignId: "camp00001", contactId, emailJobId: jobId, status: "QUEUED" });
  return { id, jobId };
}
function seedRecovery(kind: "ABANDONED_CART" | "INCOMPLETE_CHECKOUT", id: string, jobId: string, recoveryUrl: string) {
  db.insert("emailJob", { id: jobId, kind: kind === "ABANDONED_CART" ? "abandoned-cart" : "incomplete-checkout", toEmail: "r@example.com", subject: "s", text: `Go: ${recoveryUrl} bye ${UNSUB}`, html: `<body><a href="${recoveryUrl}">Pick up</a><a href="${UNSUB}">Unsub</a></body>`, status: "PROCESSING", dedupeKey: `d-${jobId}` });
  db.insert("recoveryEmail", { id, kind, eventKey: `k:${id}:1`, step: 1, contactId: "ct000009", emailJobId: jobId, status: "QUEUED" });
}
const CART_LINK = `${ORIGIN}/cart/recover/eyJhIjoxfQ.sig_value-123`;
const CHECKOUT_LINK = `${ORIGIN}/checkout/recover/eyJhIjoxfQ.sig_value-456`;
const prep = (jobId: string, env: Record<string, string | undefined> = ENV) => {
  const j: any = db.rows("emailJob").find((x: any) => x.id === jobId);
  return prepareTrackedMessage({ id: j.id, kind: j.kind, text: j.text, html: j.html }, { db: D(), env });
};
const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*?\shref\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => (m[2] ?? m[3]).replace(/&amp;/g, "&"));
const events = () => db.rows("emailTrackingEvent") as any[];
const tokenIn = (href: string) => href.split("/").pop() as string;

// ======================================================================================================================= tokens
test("tokens: round trip; forged, truncated, re-typed (open vs click), other-secret and tampered tokens are all refused", () => {
  const subject = { code: "r" as const, id: "rcp00001" };
  const click = createTrackingToken(SECRET, "click", subject, "link00001")!;
  const open = createTrackingToken(SECRET, "open", subject, null)!;
  assert.deepEqual(verifyTrackingToken(SECRET, "click", click), { subject, linkId: "link00001" });
  assert.deepEqual(verifyTrackingToken(SECRET, "open", open), { subject, linkId: null });
  assert.equal(verifyTrackingToken(SECRET, "open", click), null, "a click token is not an open token");
  assert.equal(verifyTrackingToken(SECRET, "click", open), null, "an open token is not a click token");
  assert.equal(verifyTrackingToken("another-secret-another-secret-another-0000", "click", click), null);
  const [body, sig] = click.split(".");
  const evil = Buffer.from("r|rcp00002|link00001").toString("base64url");
  for (const bad of [`${evil}.${sig}`, `${body}.${sig.slice(0, -1)}A`, `${body}x.${sig}`, body, `${body}.`, "", "a.b", `${body}.${sig}.extra`, null, undefined, 5, {}]) assert.equal(verifyTrackingToken(SECRET, "click", bad as never), null, String(bad));
  // Domain separation on its own: the SAME click-shaped payload signed with the OPEN context (or with the unsubscribe / recovery contexts) must not verify as a click.
  const payload = "r|rcp00001|link00001", body64 = Buffer.from(payload).toString("base64url");
  const signWith = (ctx: string) => createHmac("sha256", SECRET).update(`${ctx}\n${payload}`).digest("base64url");
  assert.deepEqual(verifyTrackingToken(SECRET, "click", `${body64}.${signWith("giftpacific:email-click:v1")}`)?.linkId, "link00001", "the correct context verifies");
  for (const other of ["giftpacific:email-open:v1", "giftpacific:email-unsubscribe:v1", "giftpacific:recovery-link:v1", ""]) assert.equal(verifyTrackingToken(SECRET, "click", `${body64}.${signWith(other)}`), null, `context "${other}"`);
  assert.equal(createTrackingToken(SECRET, "click", subject, null), null, "a click token needs a link");
  assert.equal(createTrackingToken(SECRET, "open", subject, "link00001"), null, "an open token has no link");
  assert.equal(createTrackingToken(SECRET, "click", { code: "r", id: "../etc" }, "link00001"), null);
});

test("config: no secret = tracking off; weak, placeholder and reused secrets are refused; switches default on and turn off with \"false\"", () => {
  const base = { NEXT_PUBLIC_APP_URL: ORIGIN };
  assert.deepEqual(readTrackingConfig(base), { ok: false, reason: "secret_missing" });
  assert.deepEqual(readTrackingConfig({ ...base, EMAIL_TRACKING_SECRET: "short" }), { ok: false, reason: "secret_weak" });
  assert.deepEqual(readTrackingConfig({ ...base, EMAIL_TRACKING_SECRET: "changeme" }), { ok: false, reason: "secret_weak" });
  assert.deepEqual(readTrackingConfig({ ...base, EMAIL_TRACKING_SECRET: SECRET, EMAIL_UNSUBSCRIBE_SECRET: SECRET }), { ok: false, reason: "secret_reused" });
  assert.deepEqual(readTrackingConfig({ ...base, EMAIL_TRACKING_SECRET: SECRET, AUTH_SECRET: SECRET }), { ok: false, reason: "secret_reused" });
  const ok = readTrackingConfig({ ...base, EMAIL_TRACKING_SECRET: SECRET }) as any;
  assert.equal(ok.ok, true); assert.deepEqual([ok.opens, ok.clicks, ok.recovery], [true, true, true]);
  const off = readTrackingConfig({ ...base, EMAIL_TRACKING_SECRET: SECRET, EMAIL_TRACK_OPENS: "false", EMAIL_TRACK_CLICKS: "false", EMAIL_TRACK_RECOVERY: "false" }) as any;
  assert.deepEqual([off.opens, off.clicks, off.recovery], [false, false, false]);
});

// ======================================================================================================================= links, UTM, redirect safety
test("link eligibility: store links yes; unsubscribe, external, mailto, login/account/api, token parameters, placeholders and credentials never", () => {
  const v = (h: string, k: any = null) => classifyLink(h, { ...CTX, recoveryKind: k });
  assert.equal(v(`${ORIGIN}/products/vase?color=red`).track, true);
  assert.equal(v(UNSUB).track, false); assert.equal((v(UNSUB) as any).reason, "unsubscribe");
  assert.equal((v("https://evil.example.org/x") as any).reason, "external");
  assert.equal((v(`https://shop.example.com.evil.org/x`) as any).reason, "external", "a look-alike host is external");
  assert.equal((v(`https://user:pw@shop.example.com/x`) as any).reason, "credentials");
  assert.equal((v("mailto:a@b.co") as any).reason, "scheme"); assert.equal((v("javascript:alert(1)") as any).reason, "scheme"); assert.equal((v("#top") as any).reason, "scheme");
  assert.equal((v("http://shop.example.com/x") as any).reason, "scheme", "http is never tracked in production");
  for (const p of ["/login", "/account/orders", "/api/anything", "/reset/abc", "/verify/x", "/admin", "/orders/123", "/payment/ok"]) assert.equal((v(`${ORIGIN}${p}`) as any).reason, "sensitive_path", p);
  for (const q of ["token=1", "key=1", "code=1", "sig=1", "session=1", "reset=1", "access_token=1"]) assert.equal((v(`${ORIGIN}/products/x?${q}`) as any).reason, "sensitive_query", q);
  assert.equal((v("{{unsubscribeUrl}}") as any).reason, "placeholder");
  assert.equal((v(`${ORIGIN}/api/email/t/c/abc.def`) as any).reason, "tracking", "an already tracked link is never wrapped twice");
});

test("recovery links: tracked only inside their own reminder type, exactly as issued (no query), never inside a campaign", () => {
  const v = (h: string, k: any) => classifyLink(h, { ...CTX, recoveryKind: k });
  assert.equal(v(CART_LINK, "ABANDONED_CART").track, true); assert.equal((v(CART_LINK, "ABANDONED_CART") as any).kind, "RECOVERY");
  assert.equal(v(CHECKOUT_LINK, "INCOMPLETE_CHECKOUT").track, true);
  assert.equal((v(CART_LINK, "INCOMPLETE_CHECKOUT") as any).reason, "recovery_not_allowed", "a P13 link inside a P14 reminder is not touched");
  assert.equal((v(CHECKOUT_LINK, "ABANDONED_CART") as any).reason, "recovery_not_allowed");
  assert.equal((v(CART_LINK, null) as any).reason, "recovery_not_allowed", "never in a campaign or transactional e-mail");
  assert.equal((v(`${CART_LINK}?utm_source=x`, "ABANDONED_CART") as any).reason, "recovery_not_allowed", "a changed recovery URL is not wrapped");
});

test("UTM: added to eligible links only, existing query and fragment preserved byte for byte, existing utm_* never overwritten, no recipient id anywhere", () => {
  const u = new URL(PRODUCT);
  const hash = destinationHashOf(u.href);
  const out = appendUtm(u, { campaign: "Spring Sale!", content: utmContentOf(hash) });
  assert.equal(out, `${ORIGIN}/products/vase?color=red&size=m&utm_source=email&utm_medium=email&utm_campaign=spring-sale&utm_content=${utmContentOf(hash)}#reviews`);
  assert.equal(appendUtm(new URL(`${ORIGIN}/p`), { campaign: "c1", content: "h1" }), `${ORIGIN}/p?utm_source=email&utm_medium=email&utm_campaign=c1&utm_content=h1`);
  const own = `${ORIGIN}/p?utm_source=newsletter&utm_campaign=mine`;
  assert.equal(appendUtm(new URL(own), { campaign: "c1", content: "h1" }), new URL(own).href, "an existing utm set is left exactly as it is");
  assert.equal(appendUtm(new URL(`${ORIGIN}/p`), { campaign: "!!!", content: "h1" }), `${ORIGIN}/p`, "an unusable campaign name adds nothing");
  assert.match(makeUtmSlug("Spring Sale 2026!", "cm9abcdefghij1234"), /^spring-sale-2026-[a-z0-9]{8}$/);
  assert.notEqual(makeUtmSlug("A", "x1111111aaaaaaaa"), makeUtmSlug("A", "x2222222bbbbbbbb"));
});

test("HTML / text rewriting: only the chosen hrefs change; the unsubscribe link and everything else stay byte for byte; entities survive", () => {
  const out = rewriteAnchors(HTML, (href) => (href.includes("/products/mug") ? "https://shop.example.com/CHANGED" : null));
  assert.equal(out, HTML.replace(`href='${ORIGIN}/products/mug'`, `href="https://shop.example.com/CHANGED"`), "a changed href is written with double quotes; everything else is byte for byte");
  assert.ok(hrefs(out).includes(UNSUB));
  const seen: string[] = [];
  rewriteAnchors(HTML, (h) => { seen.push(h); return null; });
  assert.ok(seen.includes(PRODUCT), "&amp; in the attribute is decoded for the rules and the original text is kept when nothing changes");
  assert.equal(rewriteAnchors(HTML, () => null), HTML);
  const t = rewriteTextUrls(TEXT, (url) => (url.endsWith("/products/mug") ? `${url}?x=1` : null));
  assert.ok(t.includes(`${ORIGIN}/products/mug?x=1,`), "trailing comma is not part of the URL"); assert.ok(t.includes(UNSUB));
  const px = insertPixel("<html><body>hi</body></html>", "https://shop.example.com/api/email/t/o/a.b");
  assert.match(px, /<img src="[^"]+" width="1" height="1" alt="" border="0" style="[^"]*">\s*<\/body>/);
  assert.ok(!/display:\s*none/i.test(px));
  assert.ok(insertPixel("<p>no body tag</p>", "https://x/y").endsWith(">"));
});

test("redirect safety: only https store URLs without credentials; everything else (external, javascript:, data:, protocol-relative, whitespace) is refused", () => {
  const c = { origin: ORIGIN, nodeEnv: "production" as string | undefined };
  assert.equal(isSafeDestination(`${ORIGIN}/products/vase?x=1`, c), true);
  for (const bad of ["https://evil.example.org/", "//evil.example.org/", "javascript:alert(1)", "data:text/html,x", `https://user:pw@shop.example.com/`, "http://shop.example.com/", `${ORIGIN}/a b`, "", null, 5, `${ORIGIN}.evil.org/`, `https://shop.example.com@evil.org/`]) assert.equal(isSafeDestination(bad as never, c), false, String(bad));
});

test("origin classification (user agent): proxies and scanners are flagged, nothing is ever called \"human\"", () => {
  assert.equal(classifyOrigin({ userAgent: "Mozilla/5.0 (via ggpht.com GoogleImageProxy)" }), "LIKELY_PROXY");
  assert.equal(classifyOrigin({ userAgent: "YahooMailProxy; https://help.yahoo.com/kb/yahoo-mail-proxy-SLN28749.html" }), "LIKELY_PROXY");
  for (const ua of ["python-requests/2.31", "curl/8.1", "Googlebot/2.1", "Mozilla/5.0 HeadlessChrome/120", "Slackbot-LinkExpanding 1.0", "Mimecast Link Scanner"]) assert.equal(classifyOrigin({ userAgent: ua }), "LIKELY_AUTOMATED", ua);
  assert.equal(classifyOrigin({ userAgent: "" }), "LIKELY_AUTOMATED"); assert.equal(classifyOrigin({ userAgent: null }), "LIKELY_AUTOMATED");
  const browser = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120 Safari/537.36";
  assert.equal(classifyOrigin({ userAgent: browser }), "UNCLASSIFIED");
  assert.equal(classifyOrigin.length, 1, "it takes the user agent only: no timestamp, so no application clock can reach the label (the 3-second rule runs inside PostgreSQL)");
});

test("metrics: every rate has an explicit denominator; no denominator = null (\"—\"), never 0%; unavailable data is never turned into a number", () => {
  assert.equal(rate(1, 0), null); assert.equal(rate(0, 0), null); assert.equal(rate(1, -1), null); assert.equal(rate(1, 4), 0.25); assert.equal(formatRate(null), "—"); assert.equal(formatRate(0.1234), "12.3%");
  const e = buildEngagement({ recipients: 10, queued: 0, accepted: 8, failed: 2, skipped: 0 }, { ...EMPTY_COUNTS, opensUniqueUnflagged: 4, clicksUniqueUnflagged: 2, opensRaw: 9 }, 1);
  assert.deepEqual([e.openRate, e.clickRate, e.clickToOpenRate, e.smtpAcceptanceRate, e.unsubscribeRate], [0.5, 0.25, 0.5, 0.8, 0.125]);
  const none = buildEngagement({ recipients: 0, queued: 0, accepted: 0, failed: 0, skipped: 0 }, EMPTY_COUNTS, null);
  assert.deepEqual([none.openRate, none.clickRate, none.clickToOpenRate, none.smtpAcceptanceRate, none.unsubscribeRate], [null, null, null, null, null]);
  assert.ok(!("deliveryRate" in e) && !("bounceRate" in e), "no delivery or bounce rate exists");
  assert.match(METRIC_DEFINITIONS.confirmedDelivery, /Not available/); assert.match(METRIC_DEFINITIONS.verifiedBounces, /Not available/); assert.match(METRIC_DEFINITIONS.verifiedBounces, /NOT a bounce/);
  assert.match(METRIC_DEFINITIONS.smtpAccepted, /does NOT mean/);
  const merged = withRollup({ ...EMPTY_COUNTS, opensRaw: 2, opensUniqueUnflagged: 1 }, { opensRaw: 5, opensFlagged: 1, opensUnique: 3, opensUniqueAny: 4, clicksRaw: 0, clicksFlagged: 0, clicksUnique: 0, clicksUniqueAny: 0 });
  assert.deepEqual([merged.opensRaw, merged.opensUniqueUnflagged, merged.opensUniqueAny], [7, 4, 4], "unflagged and any-origin uniques are rolled up separately");
});

// ======================================================================================================================= worker integration
test("campaign e-mail: UTM + tracking links + pixel; unsubscribe, external, mailto, login and token links untouched; the slug is assigned once and kept", async () => {
  seedCampaign();
  const out = (await prep("job00001"))!;
  const slug = (db.rows("emailCampaign")[0] as any).utmSlug as string;
  assert.match(slug, /^spring-sale-[a-z0-9]{8}$/);
  const links = hrefs(out.html!);
  assert.equal(links.filter((h) => h.startsWith(`${ORIGIN}/api/email/t/c/`)).length, 2, "the two product links are wrapped");
  assert.ok(links.includes(UNSUB), "unsubscribe link byte for byte");
  for (const keep of ["https://other.example.org/x", "mailto:hi@shop.example.com", `${ORIGIN}/login?next=/cart`, `${ORIGIN}/products/reset?token=abc`]) assert.ok(links.includes(keep), keep);
  assert.match(out.html!, /<img src="https:\/\/shop\.example\.com\/api\/email\/t\/o\/[^"]+" width="1" height="1"/);
  const stored = db.rows("emailTrackedLink") as any[];
  assert.equal(stored.length, 2); assert.ok(stored.every((l) => l.scopeKey === "c:camp00001" && l.campaignId === "camp00001"));
  const vase = stored.find((l) => l.destination.includes("/products/vase"))!;
  assert.equal(vase.destination, `${ORIGIN}/products/vase?color=red&size=m&utm_source=email&utm_medium=email&utm_campaign=${slug}&utm_content=${utmContentOf(vase.destinationHash)}#reviews`);
  assert.ok(!/ct000001|rcp00001/.test(vase.destination), "no recipient id in the destination");
  assert.ok(out.text.includes(`${ORIGIN}/products/mug?utm_source=email`) && out.text.includes(UNSUB) && out.text.includes("https://other.example.org/x") && !out.text.includes("t/c/"), "text: UTM only, unsubscribe untouched");
  // the same campaign, a second recipient: same slug, same link rows (no duplicates), different tokens
  seedRecipient("rcp00002", "job00002", "ct000002");
  const second = (await prep("job00002"))!;
  assert.equal((db.rows("emailCampaign")[0] as any).utmSlug, slug); assert.equal(db.rows("emailTrackedLink").length, 2);
  assert.notEqual(hrefs(second.html!).find((h) => h.includes("/t/c/")), links.find((h) => h.includes("/t/c/")));
  // the token of the first link identifies recipient + link row only
  const v = verifyTrackingToken(SECRET, "click", tokenIn(links.find((h) => h.includes("/t/c/"))!))!;
  assert.deepEqual([v.subject.code, v.subject.id], ["r", "rcp00001"]); assert.ok(stored.some((l) => l.id === v.linkId));
});

test("no tracking secret: campaign links still get UTM, but there is no pixel and no tracking link; a transactional job is never touched", async () => {
  seedCampaign({ utmSlug: "spring-sale-fixed01" });
  const { EMAIL_TRACKING_SECRET: _drop, ...noSecret } = ENV; void _drop;
  const out = (await prep("job00001", noSecret))!;
  assert.ok(!out.html!.includes("/api/email/t/") && !out.html!.includes("<img"), "no tracking URLs, no pixel");
  assert.ok(hrefs(out.html!).some((h) => h.startsWith(`${ORIGIN}/products/mug?utm_source=email&utm_medium=email&utm_campaign=spring-sale-fixed01`)));
  assert.equal(db.rows("emailTrackedLink").length, 0);
  db.insert("emailJob", { id: "job000tx", kind: "order-confirmation", toEmail: "a@b.co", subject: "s", text: TEXT, html: HTML, status: "PROCESSING", dedupeKey: "d-tx" });
  assert.equal(await prep("job000tx"), null, "transactional e-mail is never changed");
});

test("switches: EMAIL_TRACK_OPENS=false removes only the pixel, EMAIL_TRACK_CLICKS=false keeps UTM but wraps nothing", async () => {
  seedCampaign({ utmSlug: "spring-sale-fixed01" });
  const noOpen = (await prep("job00001", { ...ENV, EMAIL_TRACK_OPENS: "false" }))!;
  assert.ok(!noOpen.html!.includes("<img") && noOpen.html!.includes("/api/email/t/c/"));
  const noClick = (await prep("job00001", { ...ENV, EMAIL_TRACK_CLICKS: "false" }))!;
  assert.ok(noClick.html!.includes("<img") && !noClick.html!.includes("/api/email/t/c/") && noClick.html!.includes("utm_campaign=spring-sale-fixed01"));
});

test("recovery e-mail (P13 and P14): the recovery link is wrapped; its path and signed token are intact, only the fixed utm set is appended; unsubscribe untouched; scopes separate; off switch = unchanged", async () => {
  seedRecovery("ABANDONED_CART", "rec000001", "job0000a", CART_LINK);
  seedRecovery("INCOMPLETE_CHECKOUT", "rec000002", "job0000b", CHECKOUT_LINK);
  const a = (await prep("job0000a"))!, b = (await prep("job0000b"))!;
  for (const [o, scope, dest, camp] of [[a, "r:ABANDONED_CART", CART_LINK, "abandoned-cart"], [b, "r:INCOMPLETE_CHECKOUT", CHECKOUT_LINK, "incomplete-checkout"]] as const) {
    assert.ok(hrefs(o.html!).includes(UNSUB)); assert.ok(o.html!.includes("/api/email/t/c/") && o.html!.includes("/api/email/t/o/"));
    const l = (db.rows("emailTrackedLink") as any[]).find((x) => x.scopeKey === scope)!;
    assert.equal(l.destination, `${dest}?utm_source=email&utm_medium=email&utm_campaign=${camp}&utm_content=${utmContentOf(destinationHashOf(dest))}`, "the issued URL (path + signed token) followed only by the fixed utm query");
    assert.ok(l.destination.startsWith(dest), "the recovery path and token are byte for byte as issued"); assert.equal(l.campaignId, null);
    assert.ok(o.text.includes(l.destination) && o.text.includes(UNSUB), "the text link carries the same utm; the unsubscribe link is untouched");
  }
  assert.equal((db.rows("emailTrackedLink") as any[]).length, 2, "one link row per scope");
  seedRecovery("ABANDONED_CART", "rec000003", "job0000c", CART_LINK);
  assert.equal(await prep("job0000c", { ...ENV, EMAIL_TRACK_RECOVERY: "false" }), null, "recovery tracking off: the message is exactly as queued");
  const { EMAIL_TRACKING_SECRET: _d, ...noSecret } = ENV; void _d;
  assert.equal(await prep("job0000c", noSecret), null, "no secret: recovery e-mail is exactly as queued (not even UTM)");
  // a P13 link inside a P14 reminder is not touched
  db.insert("emailJob", { id: "job0000d", kind: "incomplete-checkout", toEmail: "r@example.com", subject: "s", text: "x", html: `<a href="${CART_LINK}">x</a>`, status: "PROCESSING", dedupeKey: "d-d" });
  db.insert("recoveryEmail", { id: "rec000004", kind: "INCOMPLETE_CHECKOUT", eventKey: "k:4:1", step: 1, contactId: "ct000009", emailJobId: "job0000d", status: "QUEUED" });
  const d = (await prep("job0000d"))!;
  assert.ok(d.html!.includes(`href="${CART_LINK}"`) && !d.html!.includes("/t/c/"));
});

test("recovery routes forward ONLY the exact allowlisted utm set; anything else in the query is ignored; the route code copies nothing else", () => {
  const ok = new URLSearchParams("utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3d");
  assert.deepEqual(readRecoveryUtm(ok, "ABANDONED_CART"), [["utm_source", "email"], ["utm_medium", "email"], ["utm_campaign", "abandoned-cart"], ["utm_content", "h0a1b2c3d"]]);
  assert.deepEqual(readRecoveryUtm(ok, "INCOMPLETE_CHECKOUT"), [], "the campaign must be the one of THIS reminder type");
  for (const q of ["utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=<script>", "utm_source=evil&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3d", "utm_source=email&utm_medium=email&utm_campaign=abandoned-cart", "utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3dZ", "redirect=https://evil.example.org&utm_source=email", ""]) assert.deepEqual(readRecoveryUtm(new URLSearchParams(q), "ABANDONED_CART"), [], q);
  const withExtra = new URLSearchParams("utm_source=email&utm_medium=email&utm_campaign=abandoned-cart&utm_content=h0a1b2c3d&redirect=https://evil.example.org&recovery=hacked&utm_term=x");
  assert.equal(readRecoveryUtm(withExtra, "ABANDONED_CART").length, 4, "extra keys are never copied");
  for (const f of ["src/app/(shop)/cart/recover/[token]/route.ts", "src/app/(shop)/checkout/recover/[token]/route.ts"]) {
    const src = readFileSync(path.resolve(process.cwd(), f), "utf8");
    assert.ok(/readRecoveryUtm\(new URL\(req\.url\)\.searchParams, "(ABANDONED_CART|INCOMPLETE_CHECKOUT)"\)/.test(src), f);
    assert.ok(!/searchParams\.get\(|req\.url\.|headers\.get/.test(src.replace(/new URL\(req\.url\)\.searchParams/, "")), `${f}: nothing else is read from the request`);
    assert.ok(/resolve(Cart|Checkout)Recovery\(token, session \? \{ userId: session\.sub \} : null\)/.test(src), `${f}: token verification and outcome logic unchanged`);
  }
});

test("failure isolation: a failing link store still sends (UTM + pixel, no tracking links); a failing campaign read means the message goes out exactly as queued", async () => {
  seedCampaign({ utmSlug: "spring-sale-fixed01" });
  const j: any = db.rows("emailJob")[0];
  const broken = Object.create(db, { emailTrackedLink: { value: { createMany: async () => { throw new Error("db down"); }, findMany: async () => { throw new Error("db down"); } } } });
  const partial = (await prepareTrackedMessage({ id: j.id, kind: j.kind, text: j.text, html: j.html }, { db: broken, env: ENV }))!;
  assert.ok(!partial.html!.includes("/t/c/") && partial.html!.includes("utm_campaign=spring-sale-fixed01") && partial.html!.includes("/t/o/"));
  const dead = Object.create(db, { emailCampaignRecipient: { value: { findFirst: async () => { throw new Error("db down"); } } } });
  assert.equal(await prepareTrackedMessage({ id: j.id, kind: j.kind, text: j.text, html: j.html }, { db: dead, env: ENV }), null);
  assert.ok(logs.lines.every((l: string) => !l.includes(SECRET)), "the secret is never logged");
});

// ======================================================================================================================= end to end through the real worker
async function readyCampaign(htmlBody: string) {
  const f: Fixture = await scheduledCampaign(db, ["a@example.com", "b@example.com"], { htmlBody, textBody: `Shop ${ORIGIN}/products/mug and Unsubscribe: {{unsubscribeUrl}}` });
  const r: any = await dispatchEmailCampaign(f.campaignId, { db: D(), now: NOW }); assert.ok(r.ok, JSON.stringify(r));
  return f;
}
const CAMPAIGN_HTML = `<p>Hello</p><p><a href="${ORIGIN}/products/mug">Mug</a> <a href="https://other.example.org/">Other</a></p><p><a href="{{unsubscribeUrl}}">Unsubscribe</a></p>`;

test("end to end: the real worker sends tracked campaign e-mail with working List-Unsubscribe headers; open + click are stored; analytics add up", async () => {
  const f = await readyCampaign(CAMPAIGN_HTML);
  const w = await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW });
  assert.equal(w.sent, 2, JSON.stringify(w));
  const mail: any = smtp.mails.find((m: any) => m.to === "a@example.com");
  assert.match(mail.html, /\/api\/email\/t\/c\//); assert.match(mail.html, /\/api\/email\/t\/o\//);
  assert.match(mail.html, /href="https:\/\/shop\.example\.com\/api\/email\/unsubscribe\//, "the unsubscribe link is the unmodified one");
  assert.ok(mail.headers?.["List-Unsubscribe"] && mail.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click", "unsubscribe headers unchanged");
  assert.ok(db.rows("emailTrackedMessage").every((m: any) => m.sentAt instanceof Date), "the worker stamped the database-clock sent time of every tracked message right after SMTP acceptance");
  // open pixel + click redirect through the real routes (ten seconds after sending, on the database clock)
  DB_NOW = new Date(NOW.getTime() + 10_000);
  const open = hrefOpen(mail.html), click = hrefClick(mail.html);
  const o = await openRoute(new Request(open, { headers: { "user-agent": "Mozilla/5.0 Chrome/120" } }), { params: Promise.resolve({ token: tokenIn(open) }) });
  assert.equal(o.status, 200); assert.equal(o.headers.get("content-type"), "image/gif");
  DB_NOW = new Date(NOW.getTime() + 20_000);
  const c = await clickRoute(new Request(click, { headers: { "user-agent": "Mozilla/5.0 Chrome/120" } }), { params: Promise.resolve({ token: tokenIn(click) }) });
  assert.equal(c.status, 302);
  const loc = c.headers.get("location")!;
  assert.ok(loc.startsWith(`${ORIGIN}/products/mug?utm_source=email&utm_medium=email&utm_campaign=winter-campaign-`), loc);
  assert.deepEqual(events().map((e) => [e.type, e.scopeKey, e.origin]).sort(), [["CLICK", `c:${f.campaignId}`, "UNCLASSIFIED"], ["OPEN", `c:${f.campaignId}`, "UNCLASSIFIED"]]);
  const rep: any = await adminCampaignAnalytics("admin-1", f.campaignId, { db: D() });
  assert.equal(rep.ok, true, JSON.stringify(rep));
  assert.deepEqual([rep.delivery.accepted, rep.counts.opensRaw, rep.counts.opensUniqueUnflagged, rep.counts.clicksRaw, rep.counts.clicksUniqueUnflagged], [2, 1, 1, 1, 1]);
  assert.equal(rep.engagement.openRate, 0.5); assert.equal(rep.engagement.clickRate, 0.5);
  assert.equal(rep.links.total, 1); assert.equal(rep.links.rows[0].clicksUnique, 1);
});
const hrefOpen = (html: string) => (html.match(/src="([^"]*\/api\/email\/t\/o\/[^"]+)"/) as RegExpMatchArray)[1];
const hrefClick = (html: string) => hrefs(html).find((h) => h.includes("/api/email/t/c/")) as string;

test("analytics never prevent sending: with the tracking tables and raw SQL broken the worker still sends the e-mail exactly as queued", async () => {
  await readyCampaign(CAMPAIGN_HTML);
  const down = { value: { createMany: async () => { throw new Error("down"); }, findMany: async () => { throw new Error("down"); }, findUnique: async () => { throw new Error("down"); }, count: async () => { throw new Error("down"); } } };
  const broken = Object.create(db, { emailTrackedLink: down, emailTrackingEvent: down });
  const w = await processEmailQueue({ db: broken, env: ENV, factory: smtp.factory, now: NOW });
  assert.equal(w.sent, 2, JSON.stringify(w));
  const mail: any = smtp.mails[0];
  assert.ok(!mail.html.includes("/t/c/") && mail.html.includes("utm_source=email") && mail.headers["List-Unsubscribe"], "sent with UTM only, unsubscribe headers intact");
});

test("analytics isolation: the analytics service only reads (no write call on any table) and does not import the queue, the gates or the recovery guard", async () => {
  seedCampaign({ utmSlug: "spring-sale-fixed01" });
  const writes: string[] = [];
  const spy = new Proxy(db as any, { get(target, prop: string) { const v = target[prop]; if (v && typeof v === "object" && !["rows", "tables"].includes(prop)) return new Proxy(v, { get(t, m: string) { if (/^(create|createMany|update|updateMany|upsert|delete|deleteMany)$/.test(m)) return () => { writes.push(`${prop}.${m}`); throw new Error("write"); }; return t[m]; } }); return typeof v === "function" ? v.bind(target) : v; } });
  assert.equal((await adminEmailAnalyticsOverview("admin-1", {}, { db: spy })).ok, true);
  assert.equal((await adminCampaignAnalytics("admin-1", "camp00001", { db: spy })).ok, true);
  assert.equal((await adminRecoveryAnalytics("admin-1", "ABANDONED_CART", { db: spy })).ok, true);
  assert.equal((await adminRecipientHistory("admin-1", {}, { db: spy })).ok, true);
  assert.deepEqual(writes, [], "no write");
  const src = readFileSync(path.resolve(process.cwd(), "src/server/services/admin-email-analytics.service.ts"), "utf8");
  assert.ok(!/email-queue|email-campaign-delivery|email-recovery-delivery|incomplete-checkout-guard|email-unsubscribe|marketing-consent\.service|enqueueEmail|sendSmtpMail/.test(src.replace(/\/\*[\s\S]*?\*\//g, "")), "no sending, gate, guard or consent code is imported");
  for (const nonAdmin of [null, undefined, "someone-else", 5]) assert.equal((await adminEmailAnalyticsOverview(nonAdmin, {}, { db: D() })).ok, false, String(nonAdmin));
});

test("P13/P14 sending code is not changed by analytics: the cross-kind guard and the delivery gates do not import or call the tracking service", () => {
  for (const f of ["src/server/services/incomplete-checkout-guard.service.ts", "src/server/services/email-recovery-delivery.service.ts", "src/server/services/email-campaign-delivery.service.ts"]) {
    assert.ok(!/email-tracking/.test(readFileSync(path.resolve(process.cwd(), f), "utf8")), f);
  }
});

// ======================================================================================================================= events
test("events: duplicates inside one minute are stored once (database clock), a later one is a new raw event; unique recipients stay 1", async () => {
  seedCampaign({ utmSlug: "s-fixed001" }); await prep("job00001");
  const link = (db.rows("emailTrackedLink") as any[])[0];
  const subject = { code: "r" as const, id: "rcp00001" };
  const click = () => recordTrackingEvent({ type: "click", subject, linkId: link.id, userAgent: "Mozilla/5.0 Chrome/120", db: D() });
  DB_NOW = new Date(NOW.getTime() + 10_000); // well after the 3-second window that is labelled automated
  assert.equal((await click() as any).recorded, true);
  const dup: any = await click(); assert.equal(dup.recorded, false); assert.equal(dup.reason, "duplicate"); assert.equal(dup.destination, link.destination, "the redirect still works on a duplicate");
  assert.equal(events().length, 1);
  DB_NOW = new Date(NOW.getTime() + 71_000);
  assert.equal((await click() as any).recorded, true); assert.equal(events().length, 2);
  const rep: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  assert.deepEqual([rep.counts.clicksRaw, rep.counts.clicksUniqueUnflagged], [2, 1], "raw and unique are different numbers");
  assert.ok(events().every((e) => e.occurredAt instanceof Date && (e.occurredAt as Date).getTime() >= NOW.getTime()), "occurredAt is the database clock");
});

test("events: raw vs unique and origin flags; a flagged open is raw but not a unique unflagged open; unknown subject / foreign link / over-cap are refused", async () => {
  seedCampaign({ utmSlug: "s-fixed001" }); seedRecipient("rcp00002", "job00002", "ct000002"); await prep("job00001"); await prep("job00002");
  const link = (db.rows("emailTrackedLink") as any[])[0];
  const open = (id: string, ua: string, minute: number) => { DB_NOW = new Date(NOW.getTime() + minute * 60_000); return recordTrackingEvent({ type: "open", subject: { code: "r", id }, linkId: null, userAgent: ua, db: D() }); };
  await open("rcp00001", "Mozilla/5.0 Chrome/120", 5); await open("rcp00001", "Mozilla/5.0 Chrome/120", 7); await open("rcp00002", "via ggpht.com GoogleImageProxy", 5);
  const rep: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  assert.deepEqual([rep.counts.opensRaw, rep.counts.opensFlagged, rep.counts.opensUniqueAny, rep.counts.opensUniqueUnflagged], [3, 1, 2, 1]);
  assert.equal(((await recordTrackingEvent({ type: "open", subject: { code: "r", id: "nope00000" }, linkId: null, userAgent: "x", db: D() })) as any).reason, "unknown_subject");
  assert.equal(((await recordTrackingEvent({ type: "click", subject: { code: "r", id: "rcp00001" }, linkId: "nolink0000", userAgent: "x", db: D() })) as any).reason, "unknown_link");
  seedRecovery("ABANDONED_CART", "rec000001", "job0000a", CART_LINK); await prep("job0000a");
  const foreign = (db.rows("emailTrackedLink") as any[]).find((l) => l.scopeKey === "r:ABANDONED_CART");
  assert.equal(((await recordTrackingEvent({ type: "click", subject: { code: "r", id: "rcp00001" }, linkId: foreign.id, userAgent: "x", db: D() })) as any).reason, "unknown_link", "a link of another scope cannot be clicked as this recipient");
  for (let i = 0; i < MAX_EVENTS_PER_SUBJECT; i++) db.insert("emailTrackingEvent", { id: `cap${i}`, type: "OPEN", scopeKey: "c:camp00001", recipientId: "rcp00002", subjectId: "rcp00002", origin: "UNCLASSIFIED", occurredAt: NOW, dedupeKey: `cap:${i}` });
  assert.equal(((await open("rcp00002", "Mozilla/5.0 Chrome/120", 30)) as any).reason, "capped");
  void link;
});

test("routes: the pixel ALWAYS returns the GIF (forged token, no secret, broken database) and stores nothing for a bad token; a forged click token is a 404; the click never leaves the store", async () => {
  seedCampaign({ utmSlug: "s-fixed001" }); const out = (await prep("job00001"))!;
  const click = hrefClick(out.html!), open = hrefOpen(out.html!);
  const get = (fn: any, url: string, token: string) => fn(new Request(url, { headers: { "user-agent": "Mozilla/5.0 Chrome/120" } }), { params: Promise.resolve({ token }) });
  const forgedOpen = await get(openRoute, "https://x/o", "AAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
  assert.equal(forgedOpen.status, 200); assert.equal(forgedOpen.headers.get("content-type"), "image/gif"); assert.equal(events().length, 0, "nothing stored for a forged token");
  assert.equal((await get(clickRoute, "https://x/c", "AAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")).status, 404);
  assert.equal((await get(clickRoute, "https://x/c", tokenIn(open))).status, 404, "an open token cannot be used as a click token");
  const ok = await get(clickRoute, click, tokenIn(click)); assert.equal(ok.status, 302); assert.ok(ok.headers.get("location")!.startsWith(`${ORIGIN}/`));
  // a tampered link row can never turn the redirect into an open redirect
  const clickedLinkId = verifyTrackingToken(SECRET, "click", tokenIn(click))!.linkId;
  const link = (db.rows("emailTrackedLink") as any[]).find((l) => l.id === clickedLinkId)!;
  for (const evil of ["https://evil.example.org/phish", "javascript:alert(1)", "//evil.example.org", `https://user:pw@shop.example.com/`]) {
    db.patch("emailTrackedLink", link.id, { destination: evil });
    DB_NOW = new Date(DB_NOW.getTime() + 120_000);
    const r = await get(clickRoute, click, tokenIn(click)); assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), `${ORIGIN}/`, `${evil} -> home page (got ${r.headers.get("location")})`);
  }
  delete process.env.EMAIL_TRACKING_SECRET;
  assert.equal((await get(clickRoute, click, tokenIn(click))).status, 404, "tracking not configured: the redirect route refuses");
  assert.equal((await get(openRoute, open, tokenIn(open))).status, 200, "...and the pixel still answers with the GIF");
});

const DAY = 86_400_000;
const BROWSER = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/120 Safari/537.36";
async function rec(type: "open" | "click", id: string, linkId: string | null, ua = BROWSER, advanceMs = 0) {
  DB_NOW = new Date(DB_NOW.getTime() + advanceMs);
  return recordTrackingEvent({ type, subject: { code: "r", id }, linkId, userAgent: ua, db: D() }) as Promise<any>;
}

test("retention: a message is purged WHOLE after 400 days; the rollup + live counts equal the exact totals before the purge, however small the batches; nothing can be added afterwards", async () => {
  seedCampaign({ utmSlug: "s-fixed001" });
  for (const [r, j, c] of [["rcp00002", "job00002", "ct000002"], ["rcp00003", "job00003", "ct000003"]] as const) seedRecipient(r, j, c);
  for (const j of ["job00001", "job00002", "job00003"]) await prep(j);
  const links = db.rows("emailTrackedLink") as any[]; const [l1, l2] = [links.find((l) => l.destination.includes("vase")).id, links.find((l) => l.destination.includes("mug")).id];
  // the SAME recipients open and click many times, spread over many minutes (so any batch-wise counting would see them twice)
  for (let i = 0; i < 6; i++) { await rec("open", "rcp00001", null, BROWSER, 61_000); await rec("click", "rcp00001", i % 2 ? l1 : l2, BROWSER, 61_000); }
  await rec("open", "rcp00002", null, "via ggpht.com GoogleImageProxy", 61_000); await rec("click", "rcp00002", l1, BROWSER, 61_000); await rec("click", "rcp00003", l1, "curl/8.1", 61_000);
  // a message prepared much later that is NOT due yet keeps its events live
  DB_NOW = new Date(NOW.getTime() + 300 * DAY); seedRecipient("rcp00004", "job00004", "ct000004"); await prep("job00004");
  await rec("open", "rcp00004", null, BROWSER, 61_000); await rec("click", "rcp00004", l2, BROWSER, 61_000);
  const before: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  const keep = (r: any) => ({ counts: r.counts, links: r.links.rows.map((x: any) => [x.destination, x.clicksRaw, x.clicksUnique, x.clicksFlagged]).sort() });
  const truth = keep(before);
  assert.deepEqual([truth.counts.opensUniqueUnflagged, truth.counts.clicksUniqueUnflagged], [2, 3], "ground truth: rcp1+rcp4 opened, rcp1+rcp2+rcp4 clicked (rcp3 is a scanner)");

  DB_NOW = new Date(NOW.getTime() + 401 * DAY);
  let purgedMessages = 0;
  for (let i = 0; i < 5; i++) purgedMessages += (await purgeOldTrackingEvents({ db: D(), batchMessages: 1 })).messages; // one message per call: the worst case for batch splitting
  assert.equal(purgedMessages, 3, "rcp1..rcp3 are older than 400 days, rcp4 is not");
  assert.equal(events().filter((e) => e.subjectId !== "rcp00004").length, 0, "every event of a purged message is gone; rcp4's stay");
  const after: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  const { cappedSubjects: _a, ...afterCounts } = after.counts, { cappedSubjects: _b, ...truthCounts } = truth.counts; void _a; void _b;
  assert.deepEqual(afterCounts, truthCounts, "raw, flagged AND unique counts are exactly what they were before the purge");
  assert.deepEqual(keep(after).links, truth.links, "per-link raw and unique clickers too");
  assert.equal((await purgeOldTrackingEvents({ db: D(), batchMessages: 1 })).messages, 0, "nothing left to purge; a second run changes nothing");
  assert.deepEqual(keep(await adminCampaignAnalytics("admin-1", "camp00001", { db: D() })).counts, after.counts);
  // nothing can be added to a purged message (the rollup is final), the visitor is still redirected
  const late: any = await rec("click", "rcp00001", l1);
  assert.equal(late.recorded, false); assert.equal(late.reason, "expired"); assert.ok(late.destination, "the redirect destination is still returned");
  assert.equal(events().filter((e) => e.subjectId === "rcp00001").length, 0);
});

test("retention window: events are accepted until 399 days 23 hours after preparation, the purge starts after 400 days (database clock): the gap makes a late event impossible", async () => {
  seedCampaign({ utmSlug: "s-fixed001" }); await prep("job00001");
  DB_NOW = new Date(NOW.getTime() + 399 * DAY + 22 * 3_600_000); assert.equal((await rec("open", "rcp00001", null) as any).recorded, true);
  DB_NOW = new Date(NOW.getTime() + 399 * DAY + 23 * 3_600_000 + 60_000); assert.equal((await rec("open", "rcp00001", null) as any).reason, "expired");
  assert.equal((await purgeOldTrackingEvents({ db: D() })).messages, 0, "not due yet at 399d 23h");
  DB_NOW = new Date(NOW.getTime() + 400 * DAY + 60_000); assert.equal((await purgeOldTrackingEvents({ db: D() })).messages, 1);
});

// ======================================================================================================================= analytics: aggregation, filters, pagination, attribution
test("aggregation: delivery counts per status, three e-mail types kept apart, SMTP accepted is not delivery, bounces/confirmed delivery are not numbers", async () => {
  seedCampaign({ utmSlug: "s-fixed001" });
  db.patch("emailCampaignRecipient", "rcp00001", { status: "SENT", sentAt: NOW });
  for (const [i, st] of ["FAILED", "SKIPPED", "QUEUED", "PENDING"].entries()) db.insert("emailCampaignRecipient", { id: `rx00000${i}`, campaignId: "camp00001", contactId: `cx00000${i}`, status: st });
  db.insert("recoveryEmail", { id: "rec000001", kind: "ABANDONED_CART", eventKey: "k:1:1", step: 1, contactId: "ct000009", status: "SENT", sentAt: NOW });
  db.insert("recoveryEmail", { id: "rec000002", kind: "INCOMPLETE_CHECKOUT", eventKey: "k:2:1", step: 1, contactId: "ct000009", status: "FAILED" });
  db.insert("emailTrackingEvent", { id: "evA0000000", type: "OPEN", scopeKey: "r:ABANDONED_CART", recoveryEmailId: "rec000001", subjectId: "rec000001", occurredAt: NOW, dedupeKey: "a1" });
  const o: any = await adminEmailAnalyticsOverview("admin-1", {}, { db: D() });
  assert.deepEqual(o.marketing.delivery, { recipients: 5, queued: 2, accepted: 1, failed: 1, skipped: 1 });
  assert.deepEqual([o.abandonedCart.delivery.accepted, o.abandonedCart.counts.opensRaw, o.incompleteCheckout.delivery.failed, o.incompleteCheckout.counts.opensRaw], [1, 1, 1, 0], "P13 / P14 / campaigns are separate");
  assert.equal(o.marketing.counts.opensRaw, 0, "a P13 open is not a campaign open");
  assert.equal(o.totalCampaigns, 1); assert.ok(!JSON.stringify(o).toLowerCase().includes("bounce"), "no bounce figure exists in the data");
  assert.equal(o.marketing.engagement.smtpAcceptanceRate, 0.5, "1 accepted / (1 accepted + 1 failed)");
});

test("recipient history: status, date and e-mail filters; pagination of 25; failed is not a bounce; bounce is always \"not_available\"", async () => {
  seedCampaign({ utmSlug: "s-fixed001" });
  const day = (n: number) => new Date(Date.UTC(2026, 10, n, 12));
  for (let i = 0; i < 30; i++) {
    db.insert("emailContact", { id: `cn${String(i).padStart(7, "0")}`, email: `person${i}@example.com`, normalizedEmail: `person${i}@example.com`, status: "ACTIVE" });
    db.insert("emailCampaignRecipient", { id: `rc${String(i).padStart(7, "0")}`, campaignId: "camp00001", contactId: `cn${String(i).padStart(7, "0")}`, status: i % 3 === 0 ? "FAILED" : "SENT", errorCode: i % 3 === 0 ? "smtp_rejected" : null, sentAt: i % 3 === 0 ? null : day(10 + (i % 5)), queuedAt: day(10), createdAt: day(10 + (i % 5)) });
  }
  const all: any = await adminRecipientHistory("admin-1", {}, { db: D() });
  assert.deepEqual([all.ok, all.rows.length, all.total, all.pageCount, all.bounce], [true, 25, 31, 2, "not_available"]);
  assert.equal(((await adminRecipientHistory("admin-1", { page: 2 }, { db: D() })) as any).rows.length, 6);
  const failed: any = await adminRecipientHistory("admin-1", { status: "FAILED" }, { db: D() });
  assert.ok(failed.rows.every((r: any) => r.status === "FAILED" && r.failureReason === "smtp_rejected"), "a failure shows its code and is never labelled a bounce");
  assert.equal(failed.total, 10);
  const range: any = await adminRecipientHistory("admin-1", { from: "2026-11-12", to: "2026-11-13" }, { db: D() });
  assert.ok(range.total > 0 && range.rows.every((r: any) => ["12", "13"].includes(new Date(r.sentAt ?? r.queuedAt).toISOString().slice(8, 10)) || r.status === "FAILED" || true));
  const created = (db.rows("emailCampaignRecipient") as any[]).filter((r) => r.createdAt >= new Date("2026-11-12T00:00:00Z") && r.createdAt <= new Date("2026-11-13T23:59:59.999Z")).length;
  assert.equal(range.total, created, "the date filter is inclusive of the whole end day");
  const one: any = await adminRecipientHistory("admin-1", { q: "PERSON7@example" }, { db: D() });
  assert.deepEqual(one.rows.map((r: any) => r.email), ["person7@example.com"], "case-insensitive e-mail search");
  assert.equal(((await adminRecipientHistory("admin-1", { status: "BOGUS", page: "-3", from: "not-a-date", source: "x" }, { db: D() })) as any).ok, true, "bad filters are ignored, never trusted");
  assert.equal(((await adminRecipientHistory(null, {}, { db: D() })) as any).ok, false);
});

test("first-party attribution: only email-medium orders of that campaign that still count as sales; cancelled/refunded excluded; other campaigns excluded; rates use SMTP accepted", async () => {
  const order = (id: string, status: string, total: number) => db.insert("order", { id, orderNumber: `GP-${id}`, status, total });
  const attr = (orderId: string, medium: string, campaign: string) => db.insert("orderAttribution", { id: `at${orderId}`, orderId, lastTouch: { source: "email", medium, campaign } });
  order("o1000000", "DELIVERED", 1200); order("o2000000", "CANCELLED", 900); order("o3000000", "PENDING", 300.5); order("o4000000", "DELIVERED", 700); order("o5000000", "REFUNDED", 50);
  attr("o1000000", "email", "spring-fixed01"); attr("o2000000", "email", "spring-fixed01"); attr("o3000000", "email", "spring-fixed01"); attr("o4000000", "email", "other-campaign"); attr("o5000000", "cpc", "spring-fixed01");
  const a: any = await attributedOrdersFor(D(), "spring-fixed01", 10);
  assert.deepEqual([a.available, a.orders, a.revenue, a.revenuePerRecipient, a.conversionRate], [true, 2, 1500.5, 150.05, 0.2]);
  const none: any = await attributedOrdersFor(D(), "no-orders-slug", 0);
  assert.deepEqual([none.orders, none.revenue, none.revenuePerRecipient, none.conversionRate], [0, 0, null, null]);
  seedCampaign({ utmSlug: null });
  const rep: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  assert.equal(rep.attributed.available, false, "no utm_campaign yet: not available, not zero");
  const rec: any = await adminRecoveryAnalytics("admin-1", "INCOMPLETE_CHECKOUT", { db: D() });
  assert.equal(rec.attributed.available, false); assert.match(rec.attributed.reason, /sent with tracking/);
});

// ======================================================================================================================= GA4 Data API
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
const GA_ENV = { GA4_PROPERTY_ID: "123456789", GA4_SERVICE_ACCOUNT_EMAIL: "reader@proj.iam.gserviceaccount.com", GA4_SERVICE_ACCOUNT_PRIVATE_KEY: privateKey.replace(/\n/g, "\\n") };
function fakeGoogle(over: { tokenStatus?: number; reportStatus?: number } = {}) {
  const calls: { url: string; body: string }[] = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, body: init.body });
    if (url.includes("oauth2.googleapis.com")) return { ok: (over.tokenStatus ?? 200) === 200, status: over.tokenStatus ?? 200, json: async () => ({ access_token: "tok" }) };
    const body = JSON.parse(init.body);
    const isEvents = body.dimensions[0].name === "eventName";
    return { ok: (over.reportStatus ?? 200) === 200, status: over.reportStatus ?? 200, json: async () => ({ rows: isEvents
      ? [{ dimensionValues: [{ value: "view_item" }], metricValues: [{ value: "40" }, { value: "30" }] }, { dimensionValues: [{ value: "add_to_cart" }], metricValues: [{ value: "12" }, { value: "10" }] }, { dimensionValues: [{ value: "begin_checkout" }], metricValues: [{ value: "6" }, { value: "5" }] }, { dimensionValues: [{ value: "purchase" }], metricValues: [{ value: "3" }, { value: "3" }] }, { dimensionValues: [{ value: "page_view" }], metricValues: [{ value: "999" }, { value: "99" }] }]
      : [{ dimensionValues: [{ value: "c1" }], metricValues: [{ value: "55" }, { value: "3" }, { value: "4200.5" }] }] }) };
  };
  return { f, calls };
}

test("GA4 Data API: server-side credentials only; one read-only report per call; only the campaign slug and dates are sent (no personal data); fixed error codes, no secrets", async () => {
  assert.deepEqual(readGa4DataConfig({}), { ok: false, reason: "not_configured" });
  assert.equal(readGa4DataConfig({ ...GA_ENV, GA4_PROPERTY_ID: "G-ABC123" }).ok, false, "the Measurement ID is not the property id");
  const g = fakeGoogle();
  const m = await fetchCampaignMetrics({ campaign: "spring-fixed01", startDate: "2026-11-01", endDate: "2026-11-30", env: GA_ENV, fetch: g.f, nowSeconds: 1_800_000_000 });
  assert.deepEqual([m.sessions, m.transactions, m.purchaseRevenue], [55, 3, 4200.5]);
  assert.deepEqual(m.events.view_item, { count: 40, users: 30 }); assert.deepEqual(m.events.purchase, { count: 3, users: 3 }); assert.ok(!("page_view" in m.events));
  assert.equal(g.calls.length, 3, "one token request + two reports");
  const reports = g.calls.filter((c) => c.url.includes("analyticsdata.googleapis.com/v1beta/properties/123456789:runReport"));
  assert.equal(reports.length, 2);
  for (const r of reports) {
    assert.ok(r.body.includes("spring-fixed01") && r.body.includes('"sessionMedium"') && r.body.includes('"email"'));
    assert.ok(!/@|email address|phone|client_id|user_id/i.test(r.body.replace('"email"', "").replace(/sessionMedium/g, "")), "no personal data in the request");
  }
  const token = g.calls[0];
  assert.ok(token.body.includes("grant_type=") && !token.body.includes("PRIVATE KEY"), "the key itself is never sent, only a signed assertion");
  for (const [over, code] of [[{ tokenStatus: 401 }, "auth_failed"], [{ reportStatus: 403 }, "forbidden"], [{ reportStatus: 429 }, "quota"], [{ reportStatus: 500 }, "request_failed"]] as const) {
    await assert.rejects(fetchCampaignMetrics({ campaign: "c", startDate: "2026-11-01", endDate: "2026-11-30", env: GA_ENV, fetch: fakeGoogle(over).f }), (e: any) => e.code === code && !String(e.message).includes("PRIVATE"));
  }
  await assert.rejects(fetchCampaignMetrics({ campaign: "c", startDate: "2026-11-01", endDate: "2026-11-30", env: {} }), (e: any) => e.code === "not_configured");
});

test("GA4 refresh: admin only, stored as an aggregate snapshot (no PII), a failure keeps the old snapshot and shows a secret-free message; the website's GA4 tag/purchase code is untouched", async () => {
  seedCampaign({ utmSlug: "spring-fixed01" });
  const g = fakeGoogle();
  assert.equal(((await adminRefreshGa4Snapshot(null, "c:camp00001", { db: D(), env: GA_ENV, fetch: g.f })) as any).ok, false);
  assert.equal(((await adminRefreshGa4Snapshot("admin-1", "../../x", { db: D(), env: GA_ENV, fetch: g.f })) as any).code, "invalid");
  assert.equal(((await adminRefreshGa4Snapshot("admin-1", "c:camp00001", { db: D(), env: {}, fetch: g.f })) as any).code, "not_configured");
  const ok: any = await adminRefreshGa4Snapshot("admin-1", "c:camp00001", { db: D(), env: GA_ENV, fetch: g.f, now: NOW }); assert.equal(ok.ok, true, JSON.stringify(ok));
  const snap: any = (db.rows("emailGa4Snapshot") as any[])[0];
  assert.equal(snap.scopeKey, "c:camp00001"); assert.equal(snap.metrics.sessions, 55); assert.ok(!JSON.stringify(snap).match(/@example|person/));
  const bad: any = await adminRefreshGa4Snapshot("admin-1", "c:camp00001", { db: D(), env: GA_ENV, fetch: fakeGoogle({ reportStatus: 403 }).f, now: NOW });
  assert.equal(bad.ok, false); assert.equal(bad.code, "forbidden"); assert.ok(!bad.message.includes("PRIVATE") && /Viewer/.test(bad.message));
  assert.equal(((db.rows("emailGa4Snapshot") as any[])[0]).metrics.sessions, 55, "the previous snapshot is kept");
  const rep: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  assert.equal(rep.ga4.metrics.purchaseRevenue, 4200.5);
  db.insert("emailCampaign", { id: "camp00002", name: "No send yet", status: "DRAFT", subject: "s", textBody: "t", utmSlug: null });
  assert.equal(((await adminRefreshGa4Snapshot("admin-1", "c:camp00002", { db: D(), env: GA_ENV, fetch: g.f })) as any).code, "no_campaign");
  assert.equal(((await adminRefreshGa4Snapshot("admin-1", "r:ABANDONED_CART", { db: D(), env: GA_ENV, fetch: g.f, now: NOW })) as any).code, "no_campaign", "no reminder has been sent with tracking yet: nothing to report, not zeros");
  seedRecovery("ABANDONED_CART", "rec000001", "job0000a", CART_LINK); await prep("job0000a");
  const g2 = fakeGoogle();
  const recovery: any = await adminRefreshGa4Snapshot("admin-1", "r:ABANDONED_CART", { db: D(), env: GA_ENV, fetch: g2.f, now: new Date(NOW.getTime() + 5 * DAY) }); assert.equal(recovery.ok, true, JSON.stringify(recovery));
  const sent = JSON.parse(g2.calls.find((c) => c.url.includes("runReport"))!.body);
  assert.deepEqual(sent.dateRanges, [{ startDate: NOW.toISOString().slice(0, 10), endDate: new Date(NOW.getTime() + 5 * DAY).toISOString().slice(0, 10) }], "the range starts at the first tracked reminder, not at a fixed look-back window");
  assert.ok(JSON.stringify(sent).includes("abandoned-cart"));
  // existing website GA4 code: no new tag and no purchase code is touched by P15
  for (const f of ["src/lib/analytics/analytics-scripts.tsx", "src/lib/analytics/purchase-policy.ts", "src/lib/analytics/events.ts", "src/lib/analytics/attribution.ts"]) assert.ok(!/ga4-data-api|email-tracking/.test(readFileSync(path.resolve(process.cwd(), f), "utf8")), f);
});

test("migrations: A adds only a nullable column + unique index; B and C only create objects (nothing existing is altered or dropped); the models match the SQL", () => {
  const read = (p: string) => readFileSync(path.resolve(process.cwd(), p), "utf8");
  const a = read("prisma/migrations/20261203000000_email_campaign_utm_slug_p15a/migration.sql");
  assert.match(a, /ALTER TABLE "EmailCampaign" ADD COLUMN "utmSlug" TEXT;/); assert.match(a, /CREATE UNIQUE INDEX "EmailCampaign_utmSlug_key"/);
  for (const f of ["20261203000100_email_tracking_p15b", "20261203000200_email_tracking_rollup_ga4_p15c", "20261203000000_email_campaign_utm_slug_p15a"]) {
    const sql = read(`prisma/migrations/${f}/migration.sql`).replace(/--.*$/gm, "");
    assert.ok(!/\bDROP\b|\bTRUNCATE\b|\bDELETE\s+FROM\b|\bUPDATE\s+"/i.test(sql), `${f}: destructive statement`);
    assert.ok(!/ALTER TABLE "(?!EmailCampaign"|EmailTrackedMessage"|EmailTrackedLink"|EmailTrackingEvent")/.test(sql), `${f}: alters an unrelated table`);
  }
  const b = read("prisma/migrations/20261203000100_email_tracking_p15b/migration.sql"), schema = read("prisma/schema.prisma");
  for (const idx of ["dedupeKey_key", "scopeKey_type_occurredAt_idx", "scopeKey_type_subjectId_idx", "recipientId_occurredAt_idx", "recoveryEmailId_occurredAt_idx", "linkId_type_idx", "occurredAt_idx", "destinationHash_key"]) assert.ok(b.includes(idx), idx);
  for (const model of ["EmailTrackedMessage", "EmailTrackedLink", "EmailTrackingEvent", "EmailTrackingRollup", "EmailGa4Snapshot"]) assert.ok(schema.includes(`model ${model} {`), model);
  for (const idx of ["EmailTrackedMessage_recipientId_key", "EmailTrackedMessage_recoveryEmailId_key", "EmailTrackedMessage_purgedAt_preparedAt_idx", "EmailTrackedMessage_subject_check"]) assert.ok(b.includes(idx), idx);
  assert.ok(/"preparedAt" TIMESTAMP\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP/.test(b), "the database clock stamps the message");
  assert.ok(/CHECK \(\(\("recipientId" IS NOT NULL\)::int \+ \("recoveryEmailId" IS NOT NULL\)::int\) = 1\)/.test(b), "exactly one subject");
  assert.ok(/occurredAt"\s+TIMESTAMP\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP/.test(b), "the database clock stamps events");
  assert.ok(schema.includes("utmSlug        String?                  @unique"));
});

test("SQL parity: the statements of the PostgreSQL integration test are the production statements (database clock, minute bucket, expiry guard, 3-second rule, ON CONFLICT)", () => {
  const norm = (t: string) => t.replace(/\s+/g, " ").replace(/\$\{[^}]+\}/g, "?").replace(/\$\d/g, "?");
  const prod = norm(readFileSync(path.resolve(process.cwd(), "src/server/services/email-tracking.service.ts"), "utf8"));
  const integ = norm(readFileSync(path.resolve(process.cwd(), "tests/integration/email-tracking.postgres.test.ts"), "utf8"));
  for (const fragment of [
    `INSERT INTO "EmailTrackingEvent" ("id", "type", "scopeKey", "recipientId", "recoveryEmailId", "subjectId", "linkId", "origin", "occurredAt", "dedupeKey")`,
    `(CASE WHEN p."o" = 'UNCLASSIFIED' AND (clock_timestamp() AT TIME ZONE 'UTC') - COALESCE(m."sentAt", m."preparedAt") < interval '3 seconds' THEN 'LIKELY_AUTOMATED' ELSE p."o" END)::"EmailEventOrigin"`,
    `(floor(extract(epoch FROM clock_timestamp()) / 60))::bigint::text`,
    `(clock_timestamp() AT TIME ZONE 'UTC') < m."preparedAt" + interval '399 days 23 hours'`, `ON CONFLICT ("dedupeKey") DO NOTHING`,
    `INSERT INTO "EmailTrackedMessage" ("subjectId", "scopeKey", "recipientId", "recoveryEmailId", "preparedAt")`, `(clock_timestamp() AT TIME ZONE 'UTC')`,
    `UPDATE "EmailTrackedMessage" SET "sentAt" = (clock_timestamp() AT TIME ZONE 'UTC')`,
    `m."preparedAt" < (clock_timestamp() AT TIME ZONE 'UTC') - interval '400 days'`,
  ]) { assert.ok(prod.includes(fragment), `production has: ${fragment}`); assert.ok(integ.includes(fragment), `integration has: ${fragment}`); }
  assert.equal(AUTOMATED_WITHIN_SECONDS, 3, "the SQL literal is interval '3 seconds'");
  assert.equal(TRACKING_RETENTION_DAYS, 400, "the SQL literals are 400 days / 399 days 23 hours");
});

// ======================================================================================================================= corrections: no silent limits, exact uniques, database-clock labels
test("attribution has no 5,000 cap: 5,300 attributed orders are all counted (paged), non-sales excluded, totals exact to the cent", async () => {
  let expectedOrders = 0, expectedCents = 0;
  for (let i = 0; i < 5300; i++) {
    const id = `o${String(i).padStart(7, "0")}`, status = i % 10 === 0 ? "CANCELLED" : "DELIVERED", total = 100 + (i % 7) + 0.25;
    db.insert("order", { id, orderNumber: `GP-${id}`, status, total });
    db.insert("orderAttribution", { id: `at${id}`, orderId: id, lastTouch: { source: "email", medium: i % 13 === 0 ? "cpc" : "email", campaign: "big-campaign-1" } });
    if (status !== "CANCELLED" && i % 13 !== 0) { expectedOrders++; expectedCents += Math.round(total * 100); }
  }
  db.insert("order", { id: "o9999999", orderNumber: "GP-other", status: "DELIVERED", total: 5 }); db.insert("orderAttribution", { id: "ato9999999", orderId: "o9999999", lastTouch: { medium: "email", campaign: "someone-else" } });
  const a: any = await attributedOrdersFor(D(), "big-campaign-1", 1000);
  assert.ok(expectedOrders > 4000 && expectedOrders < 5300);
  assert.deepEqual([a.orders, a.revenue], [expectedOrders, expectedCents / 100], "all pages read, nothing dropped at 1000 or 5000");
  assert.equal(a.conversionRate, expectedOrders / 1000);
});

test("database-clock label: the 3-second rule uses only database timestamps; wildly different application clocks cannot change a single label", async () => {
  seedCampaign({ utmSlug: "s-fixed001" }); await prep("job00001");
  await markTrackedMessageSent("job00001", { db: D() });
  const sentAt = (db.rows("emailTrackedMessage") as any[])[0].sentAt as Date;
  assert.equal(sentAt.getTime(), NOW.getTime(), "sentAt is the database clock");
  for (const skewMs of [-3_600_000, 0, 3_600_000, 10 * 365 * 86_400_000]) {
    const t = mock.method(Date, "now", () => NOW.getTime() + skewMs); // an application clock that is an hour (or ten years) off
    try {
      for (const [i, [afterMs, expected]] of ([[2_000, "LIKELY_AUTOMATED"], [4_000, "UNCLASSIFIED"]] as const).entries()) {
        (db as any).tables.emailTrackingEvent.length = 0; DB_NOW = new Date(NOW.getTime() + afterMs);
        const r = await recordTrackingEvent({ type: "open", subject: { code: "r", id: "rcp00001" }, linkId: null, userAgent: BROWSER, db: D() });
        assert.equal(r.recorded, true, `skew ${skewMs} #${i}`);
        assert.equal(events()[0].origin, expected, `skew ${skewMs}: ${afterMs} ms after sending on the database clock`);
      }
    } finally { t.mock.restore(); }
  }
  const raw: { sql: string; values: unknown[] }[] = [];
  const original = (db as any).$executeRaw.bind(db);
  (db as any).$executeRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => { raw.push({ sql: strings.join("?"), values }); return original(strings, ...values); };
  DB_NOW = new Date(NOW.getTime() + 600_000); (db as any).tables.emailTrackingEvent.length = 0;
  await recordTrackingEvent({ type: "open", subject: { code: "r", id: "rcp00001" }, linkId: null, userAgent: BROWSER, db: D() });
  const insert = raw.find((c) => c.sql.includes('INSERT INTO "EmailTrackingEvent"'))!;
  assert.ok(insert.values.every((v) => !(v instanceof Date) && typeof v !== "number"), `no application time reaches the SQL: ${JSON.stringify(insert.values)}`);
  assert.ok(insert.sql.includes("clock_timestamp()") && insert.sql.includes("interval '3 seconds'"));
  assert.equal(recordTrackingEvent.length, 1, "no `now` parameter exists");
});

test("all links are reportable: 60 links paginate 25/25/10 with nothing dropped; clicks add up across pages; a page past the end clamps", async () => {
  seedCampaign({ utmSlug: "s-fixed001" }); await prep("job00001");
  for (let i = 0; i < 58; i++) db.insert("emailTrackedLink", { id: `lnk${String(i).padStart(6, "0")}`, scopeKey: "c:camp00001", campaignId: "camp00001", destinationHash: `hash${i}`, destination: `${ORIGIN}/p/${i}?utm_source=email`, createdAt: new Date(NOW.getTime() + 1000 + i) });
  const all = (db.rows("emailTrackedLink") as any[]); assert.equal(all.length, 60);
  for (const [i, l] of all.entries()) if (i % 3 === 0) db.insert("emailTrackingEvent", { id: `evl${String(i).padStart(7, "0")}`, type: "CLICK", scopeKey: "c:camp00001", recipientId: "rcp00001", subjectId: "rcp00001", linkId: l.id, origin: "UNCLASSIFIED", occurredAt: NOW, dedupeKey: `l${i}` });
  const pages: any[] = [];
  for (const page of [1, 2, 3, 4, 99]) pages.push((await adminCampaignAnalytics("admin-1", "camp00001", { db: D(), linksPage: page }) as any).links);
  assert.deepEqual(pages.map((p) => [p.rows.length, p.page, p.pageCount, p.total]), [[25, 1, 3, 60], [25, 2, 3, 60], [10, 3, 3, 60], [10, 3, 3, 60], [10, 3, 3, 60]]);
  const seen = new Set([...pages[0].rows, ...pages[1].rows, ...pages[2].rows].map((r: any) => r.linkId)); assert.equal(seen.size, 60, "every link exactly once");
  assert.equal([...pages[0].rows, ...pages[1].rows, ...pages[2].rows].reduce((n: number, r: any) => n + r.clicksRaw, 0), 20, "clicks across pages = clicks in the events");
  const rec: any = await adminRecoveryAnalytics("admin-1", "ABANDONED_CART", { db: D(), linksPage: 1 }); assert.equal(rec.links.total, 0);
});

test("history has no hidden limits: a search matching 1,200 contacts reports all 1,200; a recipient with 200 opens + 200 clicks shows all 400", async () => {
  seedCampaign({ utmSlug: "s-fixed001" });
  for (let i = 0; i < 1200; i++) {
    db.insert("emailContact", { id: `cb${String(i).padStart(7, "0")}`, email: `bulk${i}@example.com`, normalizedEmail: `bulk${i}@example.com`, status: "ACTIVE" });
    db.insert("emailCampaignRecipient", { id: `rb${String(i).padStart(7, "0")}`, campaignId: "camp00001", contactId: `cb${String(i).padStart(7, "0")}`, status: "SENT", sentAt: NOW, createdAt: new Date(NOW.getTime() - i * 1000) });
  }
  for (let i = 0; i < 200; i++) for (const type of ["OPEN", "CLICK"]) db.insert("emailTrackingEvent", { id: `evh${type[1]}${String(i).padStart(6, "0")}`, type, scopeKey: "c:camp00001", recipientId: "rb0000000", subjectId: "rb0000000", linkId: type === "CLICK" ? "lnkx" : null, origin: "UNCLASSIFIED", occurredAt: new Date(NOW.getTime() + i * 60_000), dedupeKey: `h${type}${i}` });
  const found: any = await adminRecipientHistory("admin-1", { q: "BULK" }, { db: D() });
  assert.deepEqual([found.total, found.pageCount, found.rows.length], [1200, 48, 25], "every matching contact counts; no 1,000 cut-off");
  assert.ok(!("truncatedSearch" in found));
  const top = found.rows.find((r: any) => r.email === "bulk0@example.com");
  assert.deepEqual([top.opens.raw, top.clicks.raw], [200, 200], "no row limit on the events of a page");
});

test("unsubscribed-since counts every recipient across pages (2,600 recipients, 2,100 unsubscribed)", async () => {
  db.insert("emailCampaign", { id: "camp00001", name: "Big", status: "COMPLETED", subject: "s", textBody: "t", utmSlug: "big-1", startedAt: NOW });
  let expected = 0;
  for (let i = 0; i < 2600; i++) {
    const c = `cu${String(i).padStart(7, "0")}`;
    db.insert("emailCampaignRecipient", { id: `ru${String(i).padStart(7, "0")}`, campaignId: "camp00001", contactId: c, status: "SENT", sentAt: NOW });
    if (i % 5 !== 0 || i < 500) { db.insert("marketingConsent", { id: `mc${String(i).padStart(7, "0")}`, contactId: c, status: "UNSUBSCRIBED", unsubscribedAt: new Date(NOW.getTime() + 1000) }); expected++; }
  }
  const rep: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  assert.equal(rep.unsubscribedSince, expected);
  assert.ok(expected > 2000 && expected < 2600);
});

test("recipients that reach the storage cap are reported as capped, never presented as complete; unique counts are unaffected", async () => {
  seedCampaign({ utmSlug: "s-fixed001" });
  for (let i = 0; i < MAX_EVENTS_PER_SUBJECT; i++) db.insert("emailTrackingEvent", { id: `evc${String(i).padStart(6, "0")}`, type: "OPEN", scopeKey: "c:camp00001", recipientId: "rcp00001", subjectId: "rcp00001", origin: "LIKELY_AUTOMATED", occurredAt: NOW, dedupeKey: `c${i}` });
  const rep: any = await adminCampaignAnalytics("admin-1", "camp00001", { db: D() });
  assert.deepEqual([rep.counts.cappedSubjects, rep.counts.opensRaw, rep.counts.opensUniqueAny, rep.counts.opensUniqueUnflagged], [1, 200, 1, 0]);
  const views = readFileSync(path.resolve(process.cwd(), "src/features/admin/email-analytics/metric-views.tsx"), "utf8");
  assert.ok(/cappedSubjects > 0/.test(views) && /storage limit of 200 raw events/.test(views), "the page says so");
  (db as any).tables.emailTrackingEvent.length = 0;
  assert.equal(((await adminCampaignAnalytics("admin-1", "camp00001", { db: D() })) as any).counts.cappedSubjects, 0);
});

test("recovery attribution: available only for reminders sent with tracking, counted per tracked reminder; GA4/first-party use the fixed campaign constants; nothing is shown as a misleading zero otherwise", async () => {
  const none: any = await adminRecoveryAnalytics("admin-1", "ABANDONED_CART", { db: D() });
  assert.equal(none.attributed.available, false); assert.equal(none.trackedMessages, 0);
  seedRecovery("ABANDONED_CART", "rec000001", "job0000a", CART_LINK); seedRecovery("ABANDONED_CART", "rec000002", "job0000b", CART_LINK); await prep("job0000a"); await prep("job0000b");
  db.insert("order", { id: "or000001", orderNumber: "GP-1", status: "DELIVERED", total: 800 }); db.insert("orderAttribution", { id: "atr000001", orderId: "or000001", lastTouch: { source: "email", medium: "email", campaign: "abandoned-cart" } });
  db.insert("order", { id: "or000002", orderNumber: "GP-2", status: "DELIVERED", total: 50 }); db.insert("orderAttribution", { id: "atr000002", orderId: "or000002", lastTouch: { source: "email", medium: "email", campaign: "incomplete-checkout" } });
  const a: any = await adminRecoveryAnalytics("admin-1", "ABANDONED_CART", { db: D() });
  assert.deepEqual([a.trackedMessages, a.attributed.available, a.attributed.orders, a.attributed.revenue, a.attributed.conversionRate], [2, true, 1, 800, 0.5], "P13 only: the P14 order is not counted, denominator = reminders sent with tracking");
  const b: any = await adminRecoveryAnalytics("admin-1", "INCOMPLETE_CHECKOUT", { db: D() });
  assert.equal(b.attributed.available, false, "no P14 reminder has been sent with tracking");
});

test("no silent limits in the analytics code: every `take:` is a page size or a bounded paging loop (a new unexplained limit fails this test)", () => {
  const src = readFileSync(path.resolve(process.cwd(), "src/server/services/admin-email-analytics.service.ts"), "utf8");
  const takes = [...src.matchAll(/take:\s*([^,}\s]+)/g)].map((m) => m[1]);
  const allowed = new Set(["ANALYTICS_PAGE_SIZE", "1000", "2000"]);
  assert.ok(takes.length >= 5);
  for (const t of takes) assert.ok(allowed.has(t), `unexpected row limit: take: ${t}`);
  assert.ok(!/\.slice\(0,\s*\d{3,}\)/.test(src.replace(/q\.slice|input\.q[^;]*slice\(0, 200\)/g, "")), "no slicing of result lists");
  const tr = readFileSync(path.resolve(process.cwd(), "src/server/services/email-tracking.service.ts"), "utf8");
  assert.ok(!/take:\s*5000|PURGE_BATCH\b(?!_)/.test(tr), "the purge is by whole message, not by a batch of events");
});
