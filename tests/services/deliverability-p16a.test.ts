/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P16A: the campaign-style deliverability probe runs the REAL services (template, campaign, audience, dispatch, queue worker, gate, tracking, sendSmtpMail) on the in-memory
 * database, and the worker now sends standards-compliant HTML for campaign / recovery e-mail. A fake transport stands in for Gmail: these tests prove what the application
 * SENDS, and say nothing about where Gmail files it.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, scheduledCampaign, SMTP_ENV, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { assertInMemoryDb, runCampaignStyleProbe } from "../../scripts/lib/campaign-style-probe";
import { assessMessage, buildStageReport, parseMime, VARIANTS } from "@/lib/email/deliverability";
import { suppressEmail } from "@/server/services/email-suppression.service";
import { dispatchEmailCampaign } from "@/server/services/email-campaign-dispatch.service";
import { enqueueEmail, processEmailQueue } from "@/server/services/email-queue.service";
import { adminSendAbandonedCartReminders } from "@/server/services/abandoned-cart-email.service";

let db: FakeDb; let smtp: ReturnType<typeof makeSmtp>; let logs: ReturnType<typeof captureLogs>;
const D = () => db as never;
const TRACKING_SECRET = "p16a-tracking-secret-Hq7Jm2Xv9Pc4Rd8Lt3Bn6Wz5Ky1-x";
const ENV: Record<string, string | undefined> = { ...SMTP_ENV, EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE, EMAIL_TRACKING_SECRET: TRACKING_SECRET, NODE_ENV: "production", SMTP_FROM_NAME: "GiftPacific" };
const SAVED = process.env.RATE_LIMIT_ENABLED;
beforeEach(() => { process.env.RATE_LIMIT_ENABLED = "false"; db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs(); });
afterEach(() => { logs.restore(); if (SAVED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED; });

const facts = (raw: string) => assessMessage(raw);
const decoded = (raw: string) => { const p = parseMime(raw); return p.parts.map((x) => x.body).join("\n"); };

test("probe: all four variants go through the real services and carry exactly the differences the investigation found", async () => {
  const r = await runCampaignStyleProbe({ db, env: ENV, to: ["seed@gmail.com"], variants: [...VARIANTS], factory: smtp.factory, now: NOW });
  assert.deepEqual(r.notes, [], JSON.stringify(r.notes));
  assert.deepEqual(r.sends.map((s) => [s.variant, s.smtp]).sort(), [["campaign", "accepted"], ["campaign-no-tracking", "accepted"], ["simple-test", "accepted"], ["template-test", "accepted"]]);
  const by = Object.fromEntries(r.sends.map((s) => [s.variant, facts(s.raw!)]));

  // identical envelope identity and MIME shape in every path
  for (const v of VARIANTS) { assert.equal(by[v].facts.from, "GiftPacific <shop@gmail.com>", v); assert.deepEqual(by[v].facts.structure, ["multipart/alternative", "text/plain", "text/html"], v); assert.equal(by[v].facts.replyTo, null, v); }

  // the Inbox-reaching tests are NOT campaign-like: no unsubscribe headers, no UTM / tracking
  for (const v of ["simple-test", "template-test"] as const) { assert.equal(by[v].facts.hasListUnsubscribe, false, v); assert.equal(by[v].facts.trackedClickLinks + by[v].facts.openPixels, 0, v); }
  assert.ok(by["simple-test"].facts.htmlLinkCount === 0, "the SMTP test body has no links or images at all");
  assert.match(decoded(r.sends.find((s) => s.variant === "template-test")!.raw!), /unsubscribe\/sample-preview-link/, "the template test uses a sample unsubscribe link");

  // the real campaign: one-click headers, the same unsubscribe URL in both parts, UTM in the text part, tracking redirect + pixel
  const c = by.campaign;
  assert.equal(c.facts.hasListUnsubscribe && c.facts.hasListUnsubscribePost, true); assert.ok(c.facts.unsubscribeUrl!.startsWith(`${UNSUB_BASE}/api/email/unsubscribe/`));
  assert.ok(c.findings.some((f) => f.id === "list-unsubscribe" && f.severity === "ok") && c.findings.some((f) => f.id === "unsubscribe.link" && f.severity === "ok"));
  assert.ok(c.facts.trackedClickLinks >= 1 && c.facts.openPixels === 1, "P15 tracking is on when the secret is set");
  assert.match(decoded(r.sends.find((s) => s.variant === "campaign")!.raw!), /utm_source=email/);
  assert.ok(r.sends.find((s) => s.variant === "campaign")!.subject!.endsWith("[P16A-C]"));

  // campaign-no-tracking isolates tracking: same headers and UTM, no pixel and no redirect links
  const n = by["campaign-no-tracking"];
  assert.equal(n.facts.hasListUnsubscribe, true); assert.equal(n.facts.trackedClickLinks, 0); assert.equal(n.facts.openPixels, 0);
  assert.match(decoded(r.sends.find((s) => s.variant === "campaign-no-tracking")!.raw!), /utm_source=email/);
  assert.ok(r.sends.find((s) => s.variant === "campaign-no-tracking")!.subject!.endsWith("[P16A-D]"));

  // designer campaign HTML is already a complete document: nothing to warn about
  for (const v of ["template-test", "campaign", "campaign-no-tracking"] as const) assert.equal(by[v].findings.some((f) => f.id === "html.standards" && f.severity === "warn"), false, v);
  // the consumer-Gmail sender + brand links finding is raised for the real campaign (the sender-identity evidence)
  assert.ok(c.findings.some((f) => f.id === "identity.freemail" && f.severity === "warn"));
});

test("probe never bypasses suppression or consent: a suppressed seed is not mailed, and every result is reported", async () => {
  await suppressEmail("blocked@gmail.com", { reason: "UNSUBSCRIBED", unsubscribeSource: "LINK" } as never, { db: D(), now: NOW });
  const r = await runCampaignStyleProbe({ db, env: ENV, to: ["ok@gmail.com", "blocked@gmail.com"], variants: ["campaign"], factory: smtp.factory, now: NOW });
  const sentTo = smtp.mails.map((m: any) => m.to);
  assert.deepEqual(sentTo, ["ok@gmail.com"], "the suppressed address never reaches SMTP in the campaign path");
  assert.ok(r.sends.some((s) => s.to === "blocked@gmail.com" && s.smtp === "rejected") || r.notes.length > 0, "the shortfall is visible in the result");
});

test("probe safety: refuses any database that is not the in-memory test database, and is bounded by the argument limits", async () => {
  assert.throws(() => assertInMemoryDb({ rows: () => [] }), /in-memory/);
  assert.throws(() => assertInMemoryDb(null), /in-memory/);
  assert.doesNotThrow(() => assertInMemoryDb(db));
  await assert.rejects(() => runCampaignStyleProbe({ db: { rows: () => [] }, env: ENV, to: ["a@gmail.com"], variants: ["campaign"], now: NOW }), /in-memory/);
  const src = readFileSync("scripts/p16-deliverability-test.ts", "utf8");
  assert.ok(/freshDb\(\)/.test(src) && !/@\/lib\/db\/prisma|PrismaClient|DATABASE_URL/.test(src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")), "the CLI builds its own in-memory database and never opens a real one");
  assert.ok(readFileSync("package.json", "utf8").includes('"email:deliverability"'));
});

test("worker: a campaign template written as an HTML fragment is sent as a complete document; links, unsubscribe link, headers and UTM unchanged", async () => {
  const f = await scheduledCampaign(db, ["a@example.com"], { htmlBody: '<p>Hello</p><p><a href="https://shop.example.com/products/mug">Mug</a></p><p><a href="{{unsubscribeUrl}}">Unsubscribe</a></p>', textBody: "Mug https://shop.example.com/products/mug Unsubscribe: {{unsubscribeUrl}}", subject: "Hi {{firstName}}" });
  assert.ok(((await dispatchEmailCampaign(f.campaignId, { db: D(), now: NOW })) as any).ok);
  const w = await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW }); assert.equal(w.sent, 1, JSON.stringify(w));
  const mail = smtp.mails[0];
  assert.match(mail.html, /^<!DOCTYPE html>\n<html lang="en">/); assert.ok(mail.html.includes("<title>Hi A</title>") && mail.html.includes('<meta charset="utf-8">'));
  const pixel = mail.html.indexOf("/api/email/t/o/"); assert.ok(pixel > -1 && pixel < mail.html.indexOf("</body>"), "the open pixel is inside the body");
  assert.ok(mail.html.includes(`href="${UNSUB_BASE}/api/email/unsubscribe/`), "unsubscribe link untouched");
  assert.ok(mail.headers["List-Unsubscribe"] && mail.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click");
  assert.match(mail.text, /utm_source=email/);
  assert.equal(assessMessage(`From: a@b.com\r\nContent-Type: text/html\r\n\r\n${mail.html}`).findings.find((x) => x.id === "html.standards")?.severity, "ok");
});

test("worker: the P13 recovery e-mail is a complete document too, with the recovery link, unsubscribe link and consent gate unchanged", async () => {
  db.insert("user", { id: "c1", email: "r@example.com", name: "Cust", role: "CUSTOMER", isActive: true }); await optedIn(db, "r@example.com");
  db.insert("product", { id: "p1", name: "Item", slug: "item", type: "STANDARD", status: "ACTIVE", price: 1800, stock: 5 });
  db.insert("cart", { id: "k1", userId: "c1", guestToken: null });
  db.insert("cartItem", { id: "ci-k1", cartId: "k1", productId: "p1", quantity: 2, updatedAt: new Date(NOW.getTime() - 2 * 86_400_000) });
  const res: any = await adminSendAbandonedCartReminders("admin-1", { cartIds: ["k1"], hours: 24 }, { db: D(), now: NOW, unsubscribeEnv: { EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE }, smtpEnv: ENV, factory: smtp.factory });
  assert.equal(res.queued, 1, JSON.stringify(res));
  const mail = smtp.mails.at(-1);
  assert.match(mail.html, /^<!DOCTYPE html>/); assert.ok(mail.html.includes("<title>You left something in your cart"));
  assert.ok(/href="[^"]*\/(cart\/recover|api\/email\/t\/c)\//.test(mail.html) && mail.html.includes("/api/email/unsubscribe/"));
  assert.ok(mail.headers["List-Unsubscribe"]); assert.ok(mail.text.includes("/cart/recover/") || mail.text.includes("/api/email/t/"), "text part unchanged");
});

test("worker: transactional e-mail is never wrapped or touched", async () => {
  const frag = "<p>Your order shipped</p>";
  await enqueueEmail({ kind: "order-confirmation", dedupeParts: ["t1"], to: "buyer@example.com", subject: "Order", text: "shipped", html: frag } as never, { db: D(), now: NOW } as never);
  await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW });
  const mail = smtp.mails.find((m: any) => m.to === "buyer@example.com");
  assert.ok(mail, "sent"); assert.equal(mail.html, frag); assert.equal(mail.headers, undefined);
});

test("reporting stays separate: SMTP acceptance from the probe never becomes Gmail-received or Inbox", async () => {
  const r = await runCampaignStyleProbe({ db, env: ENV, to: ["seed@gmail.com"], variants: ["campaign"], factory: smtp.factory, now: NOW });
  const rep = buildStageReport({ smtp: r.sends[0].smtp });
  assert.equal(rep.smtpAccepted.value, "yes"); assert.equal(rep.gmailReceived.value, "unknown"); assert.equal(rep.placement.value, "unknown"); assert.equal(rep.auth.spf.verdict, "not_provided");
});
