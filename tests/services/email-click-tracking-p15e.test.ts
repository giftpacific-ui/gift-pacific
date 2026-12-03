/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P15e: why no EmailTrackedLink rows were created for a campaign.
 *
 * LIVE EVIDENCE (production, after P15d): secret valid, base URL https://giftpacific.com, opens and clicks enabled, all tables available, 4 tracked messages, 0 tracked links,
 * 3 open events, 0 click events, campaign "Royal Elegance" sent to 4 recipients.
 *
 * PROVEN HERE: a campaign whose product links are on the exact configured origin gets its EmailTrackedLink rows (this suite and P15), so the insert and the message
 * association work. A campaign whose HTML carries the same store links in any other spelling (www / apex mismatch, relative, protocol-relative, a trailing dot) was silently
 * left with zero link rows, a pixel, and NO log line: exactly the live signature. The classifier compared the origin byte for byte and parsed absolute URLs only.
 *
 * NOT PROVEN HERE: which of those spellings the stored Royal Elegance template actually contains. Its stored HTML was not available to this test; the new `no_trackable_links`
 * diagnostic reports the reason counts on the next real send.
 *
 * The database is the in-memory double (tests/setup/fake-db.ts). Nothing here proves live tracking; only a real e-mail test does.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { discardAfter, freshDb, seedAdmins, seedCatalog } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, T0, T1 } from "../setup/campaign-dispatch-fixture";
import { defaultDesign, newBlock, type Block } from "@/lib/email-template-blocks";
import { classifyLink, isSafeDestination } from "@/lib/email/tracking";
import { RECOVERY_LINK_PREFIX } from "@/lib/email/recovery-link";
import { CHECKOUT_RECOVERY_LINK_PREFIX } from "@/lib/email/checkout-recovery-link";
import { createEmailCampaign, transitionEmailCampaignStatus } from "@/server/services/email-campaign.service";
import { prepareCampaignRecipients } from "@/server/services/email-campaign-recipient.service";
import { dispatchEmailCampaign } from "@/server/services/email-campaign-dispatch.service";
import { createEmailTemplate } from "@/server/services/email-template.service";
import { adminSaveEmailTemplate } from "@/server/services/email-template-designer.service";
import { processEmailQueue } from "@/server/services/email-queue.service";
import { GET as clickRoute } from "@/app/api/email/t/c/[token]/route";

const SECRET = "p15e-tracking-secret-Hq7Jm2Xv9Pc4Rd8Lt3Bn6Wz5Ky1";
const ORIGIN = "https://giftpacific.com";
const WWW = "https://www.giftpacific.com";
const CTX = { origin: ORIGIN, nodeEnv: "production" as string | undefined };
const SLUGS = ["royal-gold-vase", "elegance-crystal-decanter", "heritage-silk-scarf"];
const D = () => db as never;
let db: FakeDb;
let smtp: ReturnType<typeof makeSmtp>;
let logs: ReturnType<typeof captureLogs>;
let DB_NOW = NOW;
const SAVED: Record<string, string | undefined> = {};
const KEYS = ["EMAIL_TRACKING_SECRET", "NEXT_PUBLIC_APP_URL", "EMAIL_TRACK_OPENS", "EMAIL_TRACK_CLICKS"];
beforeEach(() => {
  DB_NOW = NOW; db = freshDb(); db.databaseClock = () => DB_NOW; seedAdmins(db); seedCatalog(db); smtp = makeSmtp(); discardAfter(); logs = captureLogs();
  for (const k of KEYS) SAVED[k] = process.env[k];
  process.env.EMAIL_TRACKING_SECRET = SECRET; process.env.NEXT_PUBLIC_APP_URL = ORIGIN; delete process.env.EMAIL_TRACK_OPENS; delete process.env.EMAIL_TRACK_CLICKS;
});
afterEach(() => { logs.restore(); for (const [k, v] of Object.entries(SAVED)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

const hrefs = (html: string) => [...html.matchAll(/<a\b[^>]*?\shref\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => (m[2] ?? m[3]).replace(/&amp;/g, "&"));
const diag = () => logs.lines.filter((l) => l.includes('"email_tracking.diag"')).map((l) => JSON.parse(l) as { extra: Record<string, string> });
const links = () => db.rows("emailTrackedLink") as any[];
const events = () => db.rows("emailTrackingEvent") as any[];
const tokenIn = (href: string) => href.split("/").pop() as string;

// ======================================================================================================================= classifier
test("every spelling of a store link that points at the configured site is eligible and is re-pointed at the CONFIGURED origin", () => {
  const cases: [string, string][] = [
    [`${ORIGIN}/products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`${WWW}/products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`${WWW}/products/royal-gold-vase?color=Gold%20Leaf&size=L#reviews`, `${ORIGIN}/products/royal-gold-vase?color=Gold%20Leaf&size=L#reviews`],
    [`https://GiftPacific.COM:443/products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`https://WWW.GiftPacific.com/collections/royal-elegance`, `${ORIGIN}/collections/royal-elegance`],
    [`https://giftpacific.com./products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`https://www.giftpacific.com./products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`/products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`/shop?category=gifts&sort=new`, `${ORIGIN}/shop?category=gifts&sort=new`],
    [`//giftpacific.com/products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`//www.giftpacific.com/products/royal-gold-vase`, `${ORIGIN}/products/royal-gold-vase`],
    [`/`, `${ORIGIN}/`],
  ];
  for (const [input, expected] of cases) {
    const v = classifyLink(input, CTX);
    assert.equal(v.track, true, input);
    assert.equal((v as any).url.href, expected, input);
    assert.equal(isSafeDestination((v as any).url.href, CTX), true, `${input}: the stored destination passes the strict redirect check`);
  }
});

test("the same page spelled with and without www is ONE destination (one link row, one hash)", () => {
  const a = (classifyLink(`${WWW}/products/royal-gold-vase`, CTX) as any).url.href, b = (classifyLink(`${ORIGIN}/products/royal-gold-vase`, CTX) as any).url.href;
  assert.equal(a, b);
});

test("a www site origin accepts the apex spelling the same way (configured origin https://www.giftpacific.com)", () => {
  const ctx = { origin: WWW, nodeEnv: "production" };
  assert.equal((classifyLink(`${ORIGIN}/products/royal-gold-vase`, ctx) as any).url.href, `${WWW}/products/royal-gold-vase`);
  assert.equal((classifyLink(`/products/royal-gold-vase`, ctx) as any).url.href, `${WWW}/products/royal-gold-vase`);
});

test("still excluded, whatever the spelling: unsubscribe, account / order / payment paths, token-like queries, tracking URLs, placeholders", () => {
  const UNSUB = "/api/email/unsubscribe/abcDEF123456abcDEF123456.signature_value-1234567890123456789012345";
  const expect: [string, string][] = [
    [`${ORIGIN}${UNSUB}`, "unsubscribe"], [`${WWW}${UNSUB}`, "unsubscribe"], [UNSUB, "unsubscribe"], [`//www.giftpacific.com${UNSUB}`, "unsubscribe"],
    [`${ORIGIN}/api/email/t/c/abc.def`, "tracking"], [`${WWW}/api/email/t/o/abc.def`, "tracking"],
    [`${ORIGIN}/account`, "sensitive_path"], [`${WWW}/account/addresses`, "sensitive_path"], [`/account/orders/123`, "sensitive_path"], [`${WWW}/orders/abc123`, "sensitive_path"],
    [`${ORIGIN}/order/abc123`, "sensitive_path"], [`/payment/bkash/callback`, "sensitive_path"], [`${WWW}/payment/success`, "sensitive_path"], [`${ORIGIN}/track/GP-1001`, "sensitive_path"],
    [`${ORIGIN}/invoice/1`, "sensitive_path"], [`${ORIGIN}/login`, "sensitive_path"], [`${WWW}/login?next=/cart`, "sensitive_path"], [`${ORIGIN}/admin`, "sensitive_path"], [`/reset-password`.replace("-password", ""), "sensitive_path"],
    [`${ORIGIN}/api/anything`, "sensitive_path"], [`${ORIGIN}/verify/xyz`, "sensitive_path"],
    [`${ORIGIN}/products/royal-gold-vase?token=abc`, "sensitive_query"], [`${WWW}/products/royal-gold-vase?code=XYZ`, "sensitive_query"], [`/products/royal-gold-vase?session=1`, "sensitive_query"],
    [`${ORIGIN}/products/{{productSlug}}`, "placeholder"], [`/products/{{x}}`, "placeholder"],
  ];
  for (const [input, reason] of expect) { const v: any = classifyLink(input, CTX); assert.equal(v.track, false, input); assert.equal(v.reason, reason, input); }
});

test("still excluded: other sites, look-alike hosts, other subdomains, other ports, credentials, http in production, unsafe schemes, ambiguous or hostile relative forms", () => {
  const expect: [string, string][] = [
    ["https://evil.example.org/x", "external"], ["https://giftpacific.com.evil.org/x", "external"], ["https://www.giftpacific.com.evil.org/x", "external"],
    ["https://wwwgiftpacific.com/x", "external"], ["https://evilgiftpacific.com/x", "external"], ["https://giftpacific.co/x", "external"], ["https://giftpacific.com.bd/x", "external"],
    ["https://shop.giftpacific.com/x", "external"], ["https://www.www.giftpacific.com/x", "external"], ["https://m.giftpacific.com/x", "external"],
    ["https://giftpacific.com:8443/x", "external"], ["https://www.giftpacific.com:8443/x", "external"],
    ["//evil.example.org/x", "external"], ["//giftpacific.com.evil.org/x", "external"], ["//evil.example.org@giftpacific.com/x", "credentials"],
    ["https://giftpacific.com@evil.example.org/", "external"], ["https://www.giftpacific.com@evil.example.org/", "external"],
    ["https://user:pw@www.giftpacific.com/x", "credentials"], ["https://user:pw@giftpacific.com/x", "credentials"],
    ["http://giftpacific.com/x", "scheme"], ["http://www.giftpacific.com/x", "scheme"],
    ["javascript:alert(1)", "scheme"], ["data:text/html,x", "scheme"], ["mailto:hello@giftpacific.com", "scheme"], ["tel:+8801700000000", "scheme"], ["#top", "scheme"],
    ["products/royal-gold-vase", "invalid"], ["../products/x", "invalid"], ["./x", "invalid"], ["?utm=1", "invalid"], ["", "invalid"], ["/products/a b", "invalid"],
    ["/\\evil.example.org", "invalid"], ["/\\\\evil.example.org/x", "invalid"], ["/x\\y", "invalid"], [`https://${"a".repeat(2100)}.com`, "invalid"],
  ];
  for (const [input, reason] of expect) { const v: any = classifyLink(input, CTX); assert.equal(v.track, false, input); assert.equal(v.reason, reason, input); }
});

test("a path that merely LOOKS like a host stays on our own host: https://www.giftpacific.com//evil.example.org/x is a path on giftpacific.com, never a redirect off-site", () => {
  const v: any = classifyLink(`${WWW}//evil.example.org/x`, CTX);
  assert.equal(v.track, true);
  assert.equal(v.url.origin, ORIGIN); assert.equal(v.url.pathname, "//evil.example.org/x");
  assert.equal(isSafeDestination(v.url.href, CTX), true);
  assert.equal(new URL(v.url.href).hostname, "giftpacific.com");
});

test("recovery links (P13/P14) are unchanged: only on the exact configured origin, only in their own reminder type; a www spelling is left alone", () => {
  const tok = "abcDEF123456abcDEF123456.signature_value-1234567890123456789012345";
  for (const [prefix, kind, other] of [[RECOVERY_LINK_PREFIX, "ABANDONED_CART", "INCOMPLETE_CHECKOUT"], [CHECKOUT_RECOVERY_LINK_PREFIX, "INCOMPLETE_CHECKOUT", "ABANDONED_CART"]] as const) {
    const rec = `${prefix}${tok}`;
    assert.equal((classifyLink(`${ORIGIN}${rec}`, { ...CTX, recoveryKind: kind }) as any).track, true, `${kind}: exact origin, own reminder type`);
    assert.equal((classifyLink(`${WWW}${rec}`, { ...CTX, recoveryKind: kind }) as any).reason, "external", `${kind}: a www spelling is left alone`);
    assert.equal((classifyLink(`//www.giftpacific.com${rec}`, { ...CTX, recoveryKind: kind }) as any).reason, "external");
    assert.equal((classifyLink(rec, { ...CTX, recoveryKind: kind }) as any).track, true, `${kind}: a relative recovery link resolves to the exact origin, as issued`);
    assert.equal((classifyLink(`${ORIGIN}${rec}`, { ...CTX, recoveryKind: other }) as any).reason, "recovery_not_allowed");
    assert.equal((classifyLink(`${ORIGIN}${rec}`, CTX) as any).reason, "recovery_not_allowed");
    assert.equal((classifyLink(`${ORIGIN}${rec}?x=1`, { ...CTX, recoveryKind: kind }) as any).reason, "recovery_not_allowed", "a recovery link with a query is never tracked");
  }
});

test("the redirect check is NOT weakened: the stored destination must still be on the exact configured origin", () => {
  for (const bad of [`${WWW}/products/x`, "https://giftpacific.com./x", "https://giftpacific.com:443.evil.org/", "//giftpacific.com/x", "/products/x", "http://giftpacific.com/x", `${ORIGIN}.evil.org/`, `https://giftpacific.com@evil.org/`, `https://user:pw@giftpacific.com/`])
    assert.equal(isSafeDestination(bad as never, CTX), false, bad);
  assert.equal(isSafeDestination(`${ORIGIN}/products/x?utm_source=email`, CTX), true);
});

test("outside production the local development origin still works as before", () => {
  const ctx = { origin: "http://localhost:3000", nodeEnv: "development" };
  assert.equal((classifyLink("/products/royal-gold-vase", ctx) as any).url.href, "http://localhost:3000/products/royal-gold-vase");
  assert.equal((classifyLink("http://localhost:3000/products/x", ctx) as any).track, true);
  assert.equal((classifyLink("https://www.localhost:3000/x", ctx) as any).reason, "external");
});

// ======================================================================================================================= Royal Elegance through the real designer, dispatch and worker
const productBlock = (productId: string): Block => ({ ...newBlock("product"), productId }) as Block;

async function royalElegance(designOrigin: string, sendOrigin: string) {
  SLUGS.forEach((slug, i) => {
    db.insert("product", { id: `p-royal-${i}`, name: ["Royal Gold Vase", "Elegance Crystal Decanter", "Heritage Silk Scarf"][i], slug, type: "STANDARD", status: "ACTIVE", price: [3200, 4800, 2100][i], costPrice: 900, stock: 12, description: "A gift" });
    db.insert("productImage", { id: `img-royal-${i}`, productId: `p-royal-${i}`, url: `https://res.cloudinary.com/giftpacific/image/upload/v1/${slug}.jpg`, isMain: true, sortOrder: 0, altText: null });
  });
  const x = defaultDesign();
  const hero = { ...newBlock("hero"), heading: "Royal Elegance", text: "Gifts that last a lifetime.", imageUrl: "https://res.cloudinary.com/giftpacific/image/upload/v1/royal-hero.jpg", imageAlt: "Royal Elegance", linkUrl: "/collections/royal-elegance", linkLabel: "Explore" } as Block;
  const text = { ...newBlock("text"), body: "A curated collection of gifts. [Read our gift guide](/gift-guide)." } as Block;
  const design = { preheader: "Royal Elegance: gifts that last", blocks: [x.blocks[0], hero, text, ...SLUGS.map((_, i) => productBlock(`p-royal-${i}`)), { ...newBlock("cta"), label: "Shop the collection", url: "/shop" } as Block, x.blocks[4]] };
  const saved: any = await adminSaveEmailTemplate("admin-1", { name: "Royal Elegance", category: "MARKETING", subject: "Royal Elegance for you, {{firstName}}", status: "ready", design }, { db: D(), env: { ...SMTP_ENV, NODE_ENV: "test", NEXT_PUBLIC_APP_URL: designOrigin } });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  return sendTemplateAsCampaign(saved.template?.id ?? (db.rows("emailTemplate")[0] as any).id, sendOrigin);
}

async function sendTemplateAsCampaign(templateId: string, sendOrigin: string, recipients = ["a@example.com", "b@example.com"], extraEnv: Record<string, string> = {}) {
  process.env.NEXT_PUBLIC_APP_URL = sendOrigin;
  for (const e of recipients) await optedIn(db, e);
  const c: any = await createEmailCampaign({ name: "Royal Elegance", templateId }, { db: D() }); assert.equal(c.ok, true, JSON.stringify(c));
  const id = c.campaign.id as string;
  const prep: any = await prepareCampaignRecipients(id, {}, { db: D(), now: T0 }); assert.equal(prep.ok, true, JSON.stringify(prep));
  const sched: any = await transitionEmailCampaignStatus(id, "SCHEDULED", { db: D(), now: T0, scheduledAt: T1.toISOString() }); assert.equal(sched.ok, true, JSON.stringify(sched));
  const disp: any = await dispatchEmailCampaign(id, { db: D(), now: NOW }); assert.equal(disp.ok, true, JSON.stringify(disp));
  const w = await processEmailQueue({ db: D(), env: { ...SMTP_ENV, NEXT_PUBLIC_APP_URL: sendOrigin, EMAIL_TRACKING_SECRET: SECRET, ...extraEnv }, factory: smtp.factory, now: NOW });
  assert.equal(w.sent, recipients.length, JSON.stringify(w));
  return { campaignId: id, mail: smtp.mails.find((m: any) => m.to === recipients[0]) as any };
}

function assertTracked(f: { campaignId: string; mail: any }, sendOrigin = ORIGIN) {
  const html: string = f.mail.html;
  const all = hrefs(html);
  const tracked = all.filter((h) => h.startsWith(`${sendOrigin}/api/email/t/c/`));
  assert.ok(tracked.length >= 8, `product, CTA, hero, header and text links are tracking links (found ${tracked.length}): ${JSON.stringify(all)}`);
  // every product link in the sent e-mail is a tracking link, none is left as a plain store link
  assert.ok(!all.some((h) => /\/products\//.test(h)), "no plain product link is left in the sent e-mail");
  const rows = links().filter((l) => l.scopeKey === `c:${f.campaignId}`);
  assert.ok(rows.length >= 6, `EmailTrackedLink rows created (3 products, shop, collection, gift guide, home): ${rows.length}`);
  for (const path of ["/shop", "/collections/royal-elegance", "/gift-guide"]) assert.ok(rows.some((r) => new URL(r.destination).pathname === path), `a link row exists for ${path}`);
  for (const slug of SLUGS) {
    const row = rows.find((r) => r.destination.startsWith(`${ORIGIN}/products/${slug}?utm_source=email&utm_medium=email&utm_campaign=`) || r.destination.startsWith(`${sendOrigin}/products/${slug}?utm_source=email&utm_medium=email&utm_campaign=`));
    assert.ok(row, `a link row exists for ${slug}`);
    assert.equal(row.campaignId, f.campaignId, "the link row belongs to the campaign");
    assert.match(row.destination, /utm_content=h[0-9a-f]{8}$/);
  }
  for (const r of rows) { assert.ok(r.destination.startsWith(sendOrigin), "every destination is on the configured origin"); assert.ok(!/\/(account|orders?|payment|login|admin|api)\b/.test(new URL(r.destination).pathname), r.destination); }
  // unsubscribe: untouched, never a tracking link
  const unsub = all.filter((h) => h.includes("/api/email/unsubscribe/"));
  assert.equal(unsub.length, 1, "exactly one unsubscribe link, unmodified"); assert.ok(unsub[0].startsWith(`${sendOrigin}/api/email/unsubscribe/`) && !unsub[0].includes("utm_"));
  assert.ok(!rows.some((r) => r.destination.includes("/unsubscribe")), "an unsubscribe link has no link row");
  // association: one tracked message per recipient, keyed by the campaign recipient, same scope as the link rows and the dashboard
  const recipients = (db.rows("emailCampaignRecipient") as any[]).filter((r) => r.campaignId === f.campaignId);
  const msgs = db.rows("emailTrackedMessage") as any[];
  assert.equal(msgs.length, recipients.length);
  for (const r of recipients) { const m = msgs.find((x) => x.subjectId === r.id); assert.ok(m, "tracked message for recipient"); assert.equal(m.scopeKey, `c:${f.campaignId}`); assert.equal(m.recipientId, r.id); }
  assert.match(html, /\/api\/email\/t\/o\//, "the open pixel is still there");
  assert.deepEqual(diag().filter((d) => d.extra.code === "no_trackable_links"), [], "no 'no trackable links' diagnostic when links were tracked");
  return rows;
}

test("Royal Elegance on the exact configured origin: product, CTA and header links become /api/email/t/c/ URLs and create EmailTrackedLink rows (baseline)", async () => {
  assertTracked(await royalElegance(ORIGIN, ORIGIN));
});

test("Royal Elegance saved on https://www.giftpacific.com and sent from https://giftpacific.com: this is the case that produced 0 link rows before P15e", async () => {
  const f = await royalElegance(WWW, ORIGIN);
  assert.ok(f.mail.html.includes("/api/email/t/o/"));
  const rows = assertTracked(f);
  assert.ok(rows.every((r) => !r.destination.includes("www.")), "destinations are canonical (apex), never www");
});

test("Royal Elegance saved on https://giftpacific.com and sent from https://www.giftpacific.com (site configured with www)", async () => {
  assertTracked(await royalElegance(ORIGIN, WWW), WWW);
});

test("a pasted / imported Royal Elegance table template with relative, protocol-relative, www and escaped links: all eligible links are tracked, the rest are left alone", async () => {
  const UNSUB = "{{unsubscribeUrl}}";
  const html = `<!doctype html><html><body><table role="presentation" width="600" align="center"><tr><td>
<a href="/"><img src="https://res.cloudinary.com/giftpacific/image/upload/logo.png" alt="GiftPacific"></a>
<h1>Royal Elegance</h1>
<a href="/products/royal-gold-vase"><img src="https://res.cloudinary.com/giftpacific/image/upload/vase.jpg" alt=""></a>
<a href="//giftpacific.com/products/elegance-crystal-decanter">Decanter</a>
<a href="https://www.giftpacific.com/products/heritage-silk-scarf?color=ivory&amp;size=l">Scarf</a>
<a href="https://giftpacific.com/account/orders">Your orders</a>
<a href="https://www.giftpacific.com/payment/success">Pay</a>
<a href="https://instagram.com/giftpacific">Instagram</a> <a href="mailto:hello@giftpacific.com">Mail</a>
<a href="${UNSUB}">Unsubscribe</a></td></tr></table></body></html>`;
  const t: any = await createEmailTemplate({ name: "Royal Elegance import", subject: "Royal Elegance", textBody: "Royal Elegance. Shop https://www.giftpacific.com/products/royal-gold-vase Unsubscribe: {{unsubscribeUrl}}", htmlBody: html }, { db: D() });
  assert.equal(t.ok, true, JSON.stringify(t));
  const f = await sendTemplateAsCampaign(t.template.id, ORIGIN);
  const out = hrefs(f.mail.html);
  const tracked = out.filter((h) => h.startsWith(`${ORIGIN}/api/email/t/c/`));
  assert.equal(tracked.length, 4, JSON.stringify(out)); // "/", the vase, the decanter, the scarf
  const dests = links().map((l) => l.destination).sort();
  assert.deepEqual(dests.map((d) => new URL(d).pathname), ["/", "/products/elegance-crystal-decanter", "/products/heritage-silk-scarf", "/products/royal-gold-vase"]);
  assert.ok(dests.every((d) => d.startsWith(ORIGIN) && d.includes("utm_campaign=")));
  assert.ok(dests.some((d) => d.includes("color=ivory&size=l")), "an HTML-escaped query is decoded, tracked, and re-encoded correctly");
  assert.ok(out.includes("https://giftpacific.com/account/orders") && out.includes("https://www.giftpacific.com/payment/success"), "account and payment links are left exactly as written");
  assert.ok(out.includes("https://instagram.com/giftpacific") && out.includes("mailto:hello@giftpacific.com"), "external and mailto links untouched");
  assert.equal(out.filter((h) => h.includes("/api/email/unsubscribe/")).length, 1);
  assert.match(f.mail.text, /https:\/\/giftpacific\.com\/products\/royal-gold-vase\?utm_source=email/, "text body link is canonical with UTM");
  assert.match(f.mail.text, /\/api\/email\/unsubscribe\//);
});

// ======================================================================================================================= click request: event + redirect
test("a click request stores a CLICK event and redirects to the ORIGINAL destination with its UTM parameters (www-saved template)", async () => {
  const f = await royalElegance(WWW, ORIGIN);
  const clickHref = hrefs(f.mail.html).filter((h) => h.startsWith(`${ORIGIN}/api/email/t/c/`));
  assert.ok(clickHref.length > 0);
  DB_NOW = new Date(NOW.getTime() + 20_000);
  const results: { href: string; location: string; linkId: string }[] = [];
  for (const href of [...new Set(clickHref)]) {
    const res = await clickRoute(new Request(href, { headers: { "user-agent": "Mozilla/5.0 (iPhone) AppleWebKit Safari/604" } }), { params: Promise.resolve({ token: tokenIn(href) }) });
    assert.equal(res.status, 302, href);
    results.push({ href, location: res.headers.get("location") as string, linkId: "" });
  }
  const slug = (db.rows("emailCampaign")[0] as any).utmSlug as string;
  assert.ok(slug && slug.startsWith("royal-elegance"), `the campaign has a stable UTM slug: ${slug}`);
  for (const productSlug of SLUGS) {
    const loc = results.map((r) => r.location).find((l) => l.startsWith(`${ORIGIN}/products/${productSlug}?`));
    assert.ok(loc, `redirected to ${productSlug}`);
    const u = new URL(loc!);
    assert.equal(u.origin, ORIGIN, "redirect target is on the configured origin, not www");
    assert.equal(u.searchParams.get("utm_source"), "email"); assert.equal(u.searchParams.get("utm_medium"), "email"); assert.equal(u.searchParams.get("utm_campaign"), slug); assert.match(u.searchParams.get("utm_content") ?? "", /^h[0-9a-f]{8}$/);
    assert.equal(isSafeDestination(loc!, CTX), true);
  }
  const clicks = events().filter((e) => e.type === "CLICK");
  assert.equal(clicks.length, new Set(clickHref).size, "one CLICK event per distinct link clicked");
  const recipient = (db.rows("emailCampaignRecipient") as any[]).find((r) => r.emailJobId === (db.rows("emailJob") as any[]).find((j) => j.toEmail === "a@example.com").id);
  for (const e of clicks) {
    assert.equal(e.scopeKey, `c:${f.campaignId}`); assert.equal(e.recipientId, recipient.id); assert.equal(e.origin, "UNCLASSIFIED");
    assert.ok(links().some((l) => l.id === e.linkId), "the event names an existing EmailTrackedLink");
  }
  assert.deepEqual(diag(), [], "a healthy click logs no diagnostic");
});

test("a tampered click token is still refused (token validation unchanged) and stores nothing", async () => {
  const f = await royalElegance(ORIGIN, ORIGIN);
  const href = hrefs(f.mail.html).find((h) => h.startsWith(`${ORIGIN}/api/email/t/c/`))!;
  const bad = `${tokenIn(href).slice(0, -2)}AA`;
  const res = await clickRoute(new Request(`${ORIGIN}/api/email/t/c/${bad}`), { params: Promise.resolve({ token: bad }) });
  assert.equal(res.status, 404); assert.equal(events().length, 0);
  assert.ok(diag().some((d) => d.extra.stage === "click" && d.extra.code === "token_invalid"));
});

// ======================================================================================================================= diagnostics for the next real send
test("no_trackable_links: when NOTHING is eligible the next send says why, with reason COUNTS only (no URL, host or token)", async () => {
  const html = `<p><a href="https://instagram.com/giftpacific">IG</a> <a href="http://giftpacific.com/products/x">http</a> <a href="mailto:hi@giftpacific.com">m</a> <a href="https://giftpacific.com/account">a</a> <a href="products/rel">rel</a> <a href="{{unsubscribeUrl}}">Unsubscribe</a></p>`;
  const t: any = await createEmailTemplate({ name: "No links", subject: "s", textBody: "Unsubscribe: {{unsubscribeUrl}}", htmlBody: html }, { db: D() });
  const f = await sendTemplateAsCampaign(t.template.id, ORIGIN);
  assert.equal(links().length, 0);
  assert.match(f.mail.html, /\/api\/email\/t\/o\//, "the pixel is unaffected");
  const d = diag().filter((x) => x.extra.code === "no_trackable_links");
  assert.equal(d.length, 2, "one per recipient");
  assert.equal(d[0].extra.stage, "prepare"); assert.equal(d[0].extra.anchors, "6");
  // NODE_ENV is "test" here (not production), so the http:// link is judged by origin (external); in production it is "scheme" (covered above).
  assert.equal(d[0].extra.excluded, "invalid=1,scheme=1,external=2,unsubscribe=1,sensitive_path=1");
  for (const line of diag()) for (const needle of ["instagram", "a@example.com", SECRET, "products/rel", "unsubscribe/", "http"]) assert.ok(!JSON.stringify(line).includes(needle), `no ${needle} in a diagnostic line`);
  assert.ok(!diag().some((x) => JSON.stringify(x).includes("giftpacific") || JSON.stringify(x).includes("instagram")), "diagnostic lines hold counts, never a URL");
});

test("no diagnostic when click tracking is switched off, and none when links were tracked", async () => {
  const t: any = await createEmailTemplate({ name: "Off", subject: "s", textBody: "Unsubscribe: {{unsubscribeUrl}}", htmlBody: `<p><a href="https://instagram.com/x">IG</a> <a href="{{unsubscribeUrl}}">Unsubscribe</a></p>` }, { db: D() });
  await sendTemplateAsCampaign(t.template.id, ORIGIN, undefined, { EMAIL_TRACK_CLICKS: "false" });
  assert.deepEqual(diag().filter((x) => x.extra.code === "no_trackable_links"), []);
  assert.equal(links().length, 0);
});

test("the link diagnostic helper accepts only integer counts and closed reason names", async () => {
  const { logTrackingDiagnostic } = await import("@/lib/email/tracking-diagnostics");
  logs.lines.length = 0;
  assert.equal(logTrackingDiagnostic("prepare", "no_trackable_links", { anchors: 3.5, excluded: { external: -1, ["https://evil.org"]: 2, invalid: 2 } as never }), true);
  const e = diag()[0].extra;
  assert.equal(e.anchors, undefined); assert.equal(e.excluded, "invalid=2");
  assert.ok(!logs.lines.join("\n").includes("evil.org"));
});
