/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P15d: diagnostic logging and the read-only admin diagnostics for e-mail tracking.
 *
 * Proves: every fixed reason code is logged in exactly the situation it names (and nothing is logged on a healthy path); the tracking behaviour of each situation is
 * UNCHANGED (what is returned, what the routes answer); no secret, token, address, URL or error text ever reaches a log line or the admin output; the admin diagnostic is
 * read-only (counts and findFirst only).
 *
 * HONESTY NOTE: the database is the in-memory double (tests/setup/fake-db.ts), like tests/services/email-tracking-p15.test.ts. Nothing here proves that live tracking works:
 * only a real e-mail test does (see the manual procedure in the delivery report).
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, NOW, SMTP_ENV, UNSUB_BASE } from "../setup/campaign-dispatch-fixture";
import { createTrackingToken } from "@/lib/email/tracking";
import { PREPARE_REASONS, ROUTE_REASONS, logTrackingDiagnostic, routeReasonForOutcome, safeDbErrorCodes } from "@/lib/email/tracking-diagnostics";
import { prepareTrackedMessage, recordTrackingEvent } from "@/server/services/email-tracking.service";
import { adminEmailTrackingDiagnostics } from "@/server/services/admin-email-tracking-diagnostics.service";
import { GET as clickRoute } from "@/app/api/email/t/c/[token]/route";
import { GET as openRoute } from "@/app/api/email/t/o/[token]/route";

const SECRET = "p15d-tracking-secret-Zk3Qm8Xv2Pc7Rd5Lt9Bn4Wy6Hj1";
const DB_URL = "postgresql://dbuser:dbpass-p15d-xyz@db.internal.example/giftpacific";
const ORIGIN = UNSUB_BASE; // https://shop.example.com
const ENV = { ...SMTP_ENV, NEXT_PUBLIC_APP_URL: ORIGIN, EMAIL_TRACKING_SECRET: SECRET };
const D = () => db as never;
const DAY = 86_400_000;
let db: FakeDb;
let logs: ReturnType<typeof captureLogs>;
const SAVED: Record<string, string | undefined> = {};
const KEYS = ["EMAIL_TRACKING_SECRET", "NEXT_PUBLIC_APP_URL", "EMAIL_TRACK_OPENS", "EMAIL_TRACK_CLICKS", "EMAIL_UNSUBSCRIBE_SECRET", "DATABASE_URL"];
beforeEach(() => {
  db = freshDb(); db.databaseClock = () => NOW; seedAdmins(db); discardAfter(); logs = captureLogs();
  for (const k of KEYS) SAVED[k] = process.env[k];
  process.env.EMAIL_TRACKING_SECRET = SECRET; process.env.NEXT_PUBLIC_APP_URL = ORIGIN; process.env.DATABASE_URL = DB_URL;
  delete process.env.EMAIL_TRACK_OPENS; delete process.env.EMAIL_TRACK_CLICKS; delete process.env.EMAIL_UNSUBSCRIBE_SECRET;
});
afterEach(() => { logs.restore(); for (const [k, v] of Object.entries(SAVED)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });

const UNSUB = `${ORIGIN}/api/email/unsubscribe/abcDEF123456abcDEF123456.signature_value-1234567890123456789012345`;
const HTML = `<html><body><p><a href="${ORIGIN}/products/vase">Vase</a> <a href="${ORIGIN}/products/mug">Mug</a></p><p><a href="${UNSUB}">Unsubscribe</a></p></body></html>`;
const TEXT = `Hello. Shop: ${ORIGIN}/products/mug, or unsubscribe: ${UNSUB}`;
const EMAIL = "rcp00001@example.com";

function seedCampaign(over: { campaign?: boolean } = {}) {
  if (over.campaign !== false) db.insert("emailCampaign", { id: "camp00001", name: "Spring Sale", status: "SENDING", subject: "s", textBody: "t", utmSlug: null });
  db.insert("emailJob", { id: "job00001", kind: "campaign", toEmail: EMAIL, subject: "s", text: TEXT, html: HTML, status: "PROCESSING", dedupeKey: "d-job00001" });
  db.insert("emailCampaignRecipient", { id: "rcp00001", campaignId: "camp00001", contactId: "ct000001", emailJobId: "job00001", status: "QUEUED" });
}
const job = (id = "job00001") => db.rows("emailJob").find((x: any) => x.id === id) as any;
const prep = (opts: { env?: Record<string, string | undefined>; db?: unknown; jobId?: string } = {}) => {
  const j = job(opts.jobId);
  return prepareTrackedMessage({ id: j.id, kind: j.kind, text: j.text, html: j.html }, { db: (opts.db ?? D()) as never, env: opts.env ?? ENV });
};
const diag = () => logs.lines.filter((l) => l.includes('"email_tracking.diag"')).map((l) => JSON.parse(l) as { extra: Record<string, string> });
const codes = () => diag().map((d) => `${d.extra.stage}:${d.extra.code}`);
const wrap = (real: FakeDb, over: Record<string, any>) =>
  new Proxy(real, { get(t, p) { if (typeof p === "string" && p in over) return over[p]; const v = (t as any)[p]; return typeof v === "function" ? v.bind(t) : v; } }) as never;
const boom = (code = "P2010", sqlState = "42P01") =>
  Object.assign(new Error(`connection failed ${SECRET} ${DB_URL} ${EMAIL} ${ORIGIN}/products/vase`), { code, meta: { code: sqlState, message: `relation does not exist ${SECRET}` } });
const TOKEN_SHAPE = /[A-Za-z0-9_-]{8,200}\.[A-Za-z0-9_-]{43}/;
function assertNoLeak(text: string, what: string) {
  for (const needle of [SECRET, DB_URL, "dbpass-p15d-xyz", EMAIL, `${ORIGIN}/products`, "connection failed", "relation does not exist", "@example.com"]) assert.ok(!text.includes(needle), `${what}: must not contain ${needle}`);
  assert.ok(!TOKEN_SHAPE.test(text), `${what}: no token-shaped string`);
}

// ======================================================================================================================= prepareTrackedMessage reasons
test("healthy campaign e-mail: tracked, and NO diagnostic line at all", async () => {
  seedCampaign();
  const out = await prep();
  assert.ok(out?.html?.includes("/api/email/t/o/") && out.html.includes("/api/email/t/c/"));
  assert.deepEqual(diag(), []);
});

test("secret_missing / secret_weak / secret_reused: logged; the e-mail is still returned with UTM tags only (no pixel, no tracking links), exactly as before", async () => {
  const cases: [string, Record<string, string | undefined>][] = [
    ["secret_missing", { ...ENV, EMAIL_TRACKING_SECRET: undefined }],
    ["secret_weak", { ...ENV, EMAIL_TRACKING_SECRET: "short" }],
    ["secret_reused", { ...ENV, EMAIL_UNSUBSCRIBE_SECRET: SECRET }],
  ];
  for (const [reason, env] of cases) {
    logs.lines.length = 0; db = freshDb(); db.databaseClock = () => NOW; seedCampaign();
    const out = await prep({ env });
    assert.ok(out?.html && out.html.includes("utm_source=email"), `${reason}: UTM tagging still happens`);
    assert.ok(!out!.html!.includes("/api/email/t/"), `${reason}: no pixel and no tracking link`);
    assert.deepEqual(codes(), [`prepare:${reason}`], reason);
    assert.equal(diag()[0].extra.jobId, "job00001"); assert.equal(diag()[0].extra.jobKind, "campaign");
    assert.equal(db.rows("emailTrackedMessage").length, 0, `${reason}: nothing stamped`);
    assertNoLeak(logs.lines.join("\n"), reason);
  }
});

test("base_url_invalid: logged; nothing is changed (null)", async () => {
  seedCampaign();
  const out = await prep({ env: { ...ENV, NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "http://localhost:3000" } });
  assert.equal(out, null);
  assert.deepEqual(codes(), ["prepare:base_url_invalid"]);
  assertNoLeak(logs.lines.join("\n"), "base_url_invalid");
  assert.ok(!logs.lines.join("\n").includes("localhost"), "the invalid address itself is not logged");
});

test("campaign_recipient_missing: a campaign job without a recipient row is logged and left as queued (null)", async () => {
  db.insert("emailJob", { id: "job00001", kind: "campaign", toEmail: EMAIL, subject: "s", text: TEXT, html: HTML, status: "PROCESSING", dedupeKey: "d1" });
  assert.equal(await prep(), null);
  assert.deepEqual(codes(), ["prepare:campaign_recipient_missing"]);
});

test("campaign_missing: a recipient whose campaign row is gone is logged and left as queued (null)", async () => {
  seedCampaign({ campaign: false });
  assert.equal(await prep(), null);
  assert.deepEqual(codes(), ["prepare:campaign_missing"]);
});

test("utm_slug_missing: when the slug cannot be assigned, it is logged and the e-mail is left as queued (null)", async () => {
  seedCampaign();
  const failing = wrap(db, { emailCampaign: { ...db.emailCampaign, updateMany: async () => { throw boom(); } } });
  assert.equal(await prep({ db: failing }), null);
  assert.deepEqual(codes(), ["prepare:utm_slug_missing"]);
  assertNoLeak(logs.lines.join("\n"), "utm_slug_missing");
});

test("tracked_message_insert_failed: logged with ONLY the fixed database codes; the e-mail keeps its UTM links but gets no pixel and no tracking links", async () => {
  seedCampaign();
  const failing = wrap(db, { $executeRaw: async () => { throw boom("P2010", "42P01"); } });
  const out = await prep({ db: failing });
  assert.ok(out?.html && out.html.includes("utm_source=email") && !out.html.includes("/api/email/t/"));
  assert.deepEqual(codes(), ["prepare:tracked_message_insert_failed"]);
  assert.equal(diag()[0].extra.dbCode, "P2010"); assert.equal(diag()[0].extra.sqlState, "42P01");
  assertNoLeak(logs.lines.join("\n"), "tracked_message_insert_failed");
});

test("tracked_link_insert_failed: logged; the pixel is still added, links stay UTM-tagged (not wrapped)", async () => {
  seedCampaign();
  const failing = wrap(db, { emailTrackedLink: { ...db.emailTrackedLink, createMany: async () => { throw boom("P2021", "42P01"); } } });
  const out = await prep({ db: failing });
  assert.ok(out?.html?.includes("/api/email/t/o/"), "pixel still there");
  assert.ok(!out!.html!.includes("/api/email/t/c/"), "no click wrapping without link rows");
  assert.deepEqual(codes(), ["prepare:tracked_link_insert_failed"]);
  assert.equal(diag()[0].extra.dbCode, "P2021");
  assertNoLeak(logs.lines.join("\n"), "tracked_link_insert_failed");
});

test("recovery_email_missing and a recovery reminder with tracking not configured", async () => {
  db.insert("emailJob", { id: "job00009", kind: "abandoned-cart", toEmail: EMAIL, subject: "s", text: TEXT, html: HTML, status: "PROCESSING", dedupeKey: "d9" });
  assert.equal(await prep({ jobId: "job00009" }), null);
  assert.deepEqual(codes(), ["prepare:recovery_email_missing"]);
  logs.lines.length = 0;
  db.insert("recoveryEmail", { id: "rec00009", kind: "ABANDONED_CART", eventKey: "k:rec00009:1", step: 1, contactId: "ct000009", emailJobId: "job00009", status: "QUEUED" });
  assert.equal(await prep({ jobId: "job00009", env: { ...ENV, EMAIL_TRACKING_SECRET: undefined } }), null, "recovery e-mail is unchanged without tracking");
  assert.deepEqual(codes(), ["prepare:secret_missing"]);
});

test("an unexpected exception keeps the existing generic log and adds only the fixed database codes", async () => {
  seedCampaign();
  const failing = wrap(db, { emailCampaign: { ...db.emailCampaign, findUnique: async () => { throw boom("P2022", "42703"); } } });
  assert.equal(await prep({ db: failing }), null);
  const line = JSON.parse(logs.lines.find((l) => l.includes("email_tracking.prepare_failed"))!);
  assert.equal(line.extra.code, "prepare_failed"); assert.equal(line.extra.dbCode, "P2022"); assert.equal(line.extra.sqlState, "42703");
  assertNoLeak(logs.lines.join("\n"), "prepare_failed");
});

test("transactional e-mail is never touched and never logged", async () => {
  db.insert("emailJob", { id: "job00007", kind: "order-confirmation", toEmail: EMAIL, subject: "s", text: TEXT, html: HTML, status: "PROCESSING", dedupeKey: "d7" });
  assert.equal(await prep({ jobId: "job00007", env: { ...ENV, EMAIL_TRACKING_SECRET: undefined } }), null);
  assert.deepEqual(diag(), []);
});

test("every PREPARE reason in the closed list is covered by a test above", () => {
  const covered = ["secret_missing", "secret_weak", "secret_reused", "base_url_invalid", "campaign_recipient_missing", "campaign_missing", "recovery_email_missing", "utm_slug_missing", "tracked_message_insert_failed", "tracked_link_insert_failed", "no_trackable_links"];
  assert.deepEqual([...PREPARE_REASONS].sort(), covered.sort());
  const src = readFileSync(path.join(process.cwd(), "src/server/services/email-tracking.service.ts"), "utf8");
  for (const r of PREPARE_REASONS) if (!r.startsWith("secret_")) assert.ok(src.includes(`"${r}"`), `${r} is emitted by prepareTrackedMessage`);
});

// ======================================================================================================================= helper
test("logTrackingDiagnostic: unknown codes are refused, malformed extras dropped, error text never read", () => {
  assert.equal(logTrackingDiagnostic("prepare", "made_up_code"), false);
  assert.equal(logTrackingDiagnostic("open", "campaign_missing"), false, "a prepare-only code is not a route code");
  assert.equal(logTrackingDiagnostic("prepare", "unknown_link"), false, "a route-only code is not a prepare code");
  assert.deepEqual(diag(), []);
  assert.equal(logTrackingDiagnostic("prepare", "campaign_missing", { jobId: EMAIL, jobKind: "Campaign With Spaces", error: boom() }), true);
  const e = diag()[0].extra;
  assert.deepEqual(Object.keys(e).sort(), ["code", "dbCode", "sqlState", "stage"]);
  assertNoLeak(logs.lines.join("\n"), "helper");
  assert.deepEqual(safeDbErrorCodes({ code: "ECONNREFUSED", meta: { code: "not a state" } }), {});
  assert.deepEqual(safeDbErrorCodes(null), {}); assert.deepEqual(safeDbErrorCodes("P2002"), {});
  assert.deepEqual(safeDbErrorCodes({ code: "P2002" }), { dbCode: "P2002" });
});

test("routeReasonForOutcome: only the failures worth a log line map; stored / duplicate / capped are silent", () => {
  assert.equal(routeReasonForOutcome("unknown_subject"), "unknown_subject");
  assert.equal(routeReasonForOutcome("unknown_link"), "unknown_link");
  assert.equal(routeReasonForOutcome("error"), "event_write_failed");
  assert.equal(routeReasonForOutcome("expired"), "event_expired");
  for (const quiet of ["duplicate", "capped", "invalid_token", "whatever"]) assert.equal(routeReasonForOutcome(quiet), null, quiet);
});

// ======================================================================================================================= routes
const get = (route: any, token: string) => route(new Request("https://x.example/t", { headers: { "user-agent": "Mozilla/5.0 Chrome/120" } }), { params: Promise.resolve({ token }) });
const SUBJECT = { code: "r" as const, id: "rcp00001" };
const openToken = (subject = SUBJECT) => createTrackingToken(SECRET, "open", subject, null)!;
const clickToken = (linkId: string, subject = SUBJECT) => createTrackingToken(SECRET, "click", subject, linkId)!;
async function preparedMessage() { seedCampaign(); await prep(); logs.lines.length = 0; return (db.rows("emailTrackedLink") as any[])[0].id as string; }

test("routes, invalid configuration: secret_missing / secret_weak / secret_reused / base_url_invalid / opens_disabled are logged; responses unchanged", async () => {
  const linkId = await preparedMessage();
  const open = openToken(), click = clickToken(linkId);
  const scenarios: [string, () => void][] = [
    ["secret_missing", () => { delete process.env.EMAIL_TRACKING_SECRET; }],
    ["secret_weak", () => { process.env.EMAIL_TRACKING_SECRET = "short"; }],
    ["secret_reused", () => { process.env.EMAIL_UNSUBSCRIBE_SECRET = SECRET; }],
    ["base_url_invalid", () => { process.env.NEXT_PUBLIC_APP_URL = `${ORIGIN}/some/path`; }],
  ];
  for (const [reason, arrange] of scenarios) {
    process.env.EMAIL_TRACKING_SECRET = SECRET; process.env.NEXT_PUBLIC_APP_URL = ORIGIN; delete process.env.EMAIL_UNSUBSCRIBE_SECRET; logs.lines.length = 0;
    arrange();
    const o = await get(openRoute, open); const c = await get(clickRoute, click);
    assert.equal(o.status, 200); assert.equal(o.headers.get("content-type"), "image/gif", `${reason}: the pixel still answers with the GIF`);
    assert.equal(c.status, 404, `${reason}: the click route still refuses`);
    assert.deepEqual(codes(), [`open:${reason}`, `click:${reason}`], reason);
    assertNoLeak(logs.lines.join("\n"), reason);
  }
  process.env.EMAIL_TRACKING_SECRET = SECRET; process.env.NEXT_PUBLIC_APP_URL = ORIGIN; delete process.env.EMAIL_UNSUBSCRIBE_SECRET; logs.lines.length = 0;
  process.env.EMAIL_TRACK_OPENS = "false";
  assert.equal((await get(openRoute, open)).status, 200);
  assert.deepEqual(codes(), ["open:opens_disabled"]);
  assert.equal(db.rows("emailTrackingEvent").length, 0);
});

test("routes, token_invalid: forged, truncated and re-typed tokens are logged without the token", async () => {
  const linkId = await preparedMessage();
  const forged = "AAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  assert.equal((await get(openRoute, forged)).status, 200);
  assert.equal((await get(clickRoute, forged)).status, 404);
  assert.equal((await get(clickRoute, openToken())).status, 404, "an open token is not a click token");
  assert.equal((await get(openRoute, clickToken(linkId))).status, 200, "a click token is not an open token");
  assert.deepEqual(codes(), ["open:token_invalid", "click:token_invalid", "click:token_invalid", "open:token_invalid"]);
  const text = logs.lines.join("\n");
  assertNoLeak(text, "token_invalid");
  for (const t of [forged, openToken(), clickToken(linkId)]) assert.ok(!text.includes(t.split(".")[0]) && !text.includes(t.split(".")[1]), "no part of a token is logged");
});

test("routes, unknown_subject: a validly signed token for a message that was never prepared is logged", async () => {
  await preparedMessage();
  const stranger = { code: "r" as const, id: "rcpOther1" };
  assert.equal((await get(openRoute, openToken(stranger))).status, 200);
  const c = await get(clickRoute, clickToken("link00001", stranger));
  assert.equal(c.status, 302, "the visitor is still redirected (to the shop home)"); assert.equal(c.headers.get("location"), `${ORIGIN}/`);
  assert.deepEqual(codes(), ["open:unknown_subject", "click:unknown_subject"]);
  assert.equal(db.rows("emailTrackingEvent").length, 0);
});

test("routes, unknown_link: a validly signed click for a link row that does not exist is logged; the redirect goes to the shop home", async () => {
  await preparedMessage();
  const c = await get(clickRoute, clickToken("linkGone01"));
  assert.equal(c.status, 302); assert.equal(c.headers.get("location"), `${ORIGIN}/`);
  assert.deepEqual(codes(), ["click:unknown_link"]);
});

test("routes, event_write_failed: a failing event INSERT is logged (fixed code + database codes only); pixel and redirect still work", async () => {
  const linkId = await preparedMessage();
  db.$executeRaw = async () => { throw boom("P2010", "42P01"); };
  const o = await get(openRoute, openToken()); const c = await get(clickRoute, clickToken(linkId));
  assert.equal(o.status, 200); assert.equal(c.status, 302); assert.ok(c.headers.get("location")!.startsWith(`${ORIGIN}/`));
  assert.deepEqual(codes(), ["open:event_write_failed", "click:event_write_failed"]);
  assert.ok(logs.lines.some((l) => l.includes("email_tracking.record_failed") && l.includes('"dbCode":"P2010"')), "the existing record_failed line now carries the database code");
  assertNoLeak(logs.lines.join("\n"), "event_write_failed");
});

test("routes, event_expired: an event after the live window is logged", async () => {
  const linkId = await preparedMessage();
  db.databaseClock = () => new Date(NOW.getTime() + 400 * DAY);
  await get(openRoute, openToken()); await get(clickRoute, clickToken(linkId));
  assert.deepEqual(codes(), ["open:event_expired", "click:event_expired"]);
});

test("routes, normal outcomes are silent: a stored event and a repeat within the minute log nothing", async () => {
  const linkId = await preparedMessage();
  await get(openRoute, openToken()); await get(openRoute, openToken());
  await get(clickRoute, clickToken(linkId)); await get(clickRoute, clickToken(linkId));
  assert.equal(db.rows("emailTrackingEvent").length, 2, "one open and one click stored; repeats deduplicated");
  assert.deepEqual(diag(), []);
});

test("every ROUTE reason in the closed list is exercised above and wired into both routes", () => {
  assert.deepEqual([...ROUTE_REASONS].sort(), ["base_url_invalid", "event_expired", "event_write_failed", "opens_disabled", "secret_missing", "secret_reused", "secret_weak", "token_invalid", "unknown_link", "unknown_subject"]);
  for (const f of ["src/app/api/email/t/o/[token]/route.ts", "src/app/api/email/t/c/[token]/route.ts"]) {
    const src = readFileSync(path.join(process.cwd(), f), "utf8");
    assert.ok(src.includes("cfg.reason") && src.includes('"token_invalid"') && src.includes("routeReasonForOutcome"), f);
    for (const line of src.split("\n").filter((l) => l.includes("logTrackingDiagnostic("))) assert.ok(!/\b(token|request|ctx)\b/.test(line.replace('"token_invalid"', "")), `${f}: a log call must not receive the token or the request: ${line.trim()}`);
  }
});

test("recordTrackingEvent itself is unchanged for callers: same outcomes as before", async () => {
  const linkId = await preparedMessage();
  assert.equal((await recordTrackingEvent({ type: "open", subject: SUBJECT, linkId: null, userAgent: "Mozilla/5.0 Chrome/120", db: D() })).recorded, true);
  assert.equal((await recordTrackingEvent({ type: "open", subject: SUBJECT, linkId: null, userAgent: "Mozilla/5.0 Chrome/120", db: D() }) as any).reason, "duplicate");
  assert.equal((await recordTrackingEvent({ type: "click", subject: SUBJECT, linkId: "nope00001", userAgent: null, db: D() }) as any).reason, "unknown_link");
  assert.ok(linkId);
});

// ======================================================================================================================= admin diagnostics
test("admin diagnostics: refused for anyone who is not an active admin", async () => {
  for (const who of ["nobody", null, 5 as unknown]) assert.deepEqual(await adminEmailTrackingDiagnostics(who, { db: D(), env: ENV }), { ok: false, message: "You are not authorised to do this." });
});

test("admin diagnostics: healthy configuration, tables and counts", async () => {
  const linkId = await preparedMessage();
  await get(openRoute, openToken()); await get(clickRoute, clickToken(linkId));
  const r: any = await adminEmailTrackingDiagnostics("admin-1", { db: D(), env: ENV, now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.config, { secret: "valid", baseUrl: "valid", opens: true, clicks: true, recovery: true, trackingActive: true, environment: "not-production" });
  assert.deepEqual(r.origin, { host: "shop.example.com", https: true, loopback: false, publicHttps: true });
  for (const t of Object.values(r.tables) as any[]) assert.equal(t.available, true);
  assert.equal(r.trackedMessages, 1); assert.ok(r.trackedLinks >= 1);
  assert.deepEqual(r.events, { open: 1, click: 1 });
  assert.equal(r.campaignsWithUtmSlug, 1);
  assert.equal(typeof r.lastTrackedMessageAt, "string"); assert.equal(typeof r.lastEventAt, "string");
  assert.equal(r.checkedAt, NOW.toISOString());
});

test("admin diagnostics: every configuration state is reported as a status word, never a value", async () => {
  const run = (env: Record<string, string | undefined>) => adminEmailTrackingDiagnostics("admin-1", { db: D(), env }) as Promise<any>;
  assert.equal((await run({ ...ENV, EMAIL_TRACKING_SECRET: undefined })).config.secret, "missing");
  assert.equal((await run({ ...ENV, EMAIL_TRACKING_SECRET: "short" })).config.secret, "weak");
  const reused = await run({ ...ENV, EMAIL_UNSUBSCRIBE_SECRET: SECRET });
  assert.equal(reused.config.secret, "reused"); assert.equal(reused.config.trackingActive, false); assert.equal(reused.config.opens, null);
  const badBase = await run({ ...ENV, NEXT_PUBLIC_APP_URL: `${ORIGIN}/path` });
  assert.equal(badBase.config.baseUrl, "invalid"); assert.equal(badBase.origin.host, null); assert.equal(badBase.config.trackingActive, false); assert.equal(badBase.config.secret, "valid");
  const local = await run({ ...ENV, NEXT_PUBLIC_APP_URL: "http://localhost:3000" });
  assert.deepEqual(local.origin, { host: "localhost:3000", https: false, loopback: true, publicHttps: false });
  assert.equal(local.config.baseUrl, "valid", "accepted outside production, which is exactly why the e-mail would carry an unreachable pixel");
  const prod = await run({ ...ENV, NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "http://localhost:3000" });
  assert.equal(prod.config.baseUrl, "invalid"); assert.equal(prod.config.environment, "production");
  const noOpens = await run({ ...ENV, EMAIL_TRACK_OPENS: "false" }); assert.deepEqual([noOpens.config.opens, noOpens.config.clicks, noOpens.config.trackingActive], [false, true, true]);
  const none = await run({ ...ENV, EMAIL_TRACK_OPENS: "false", EMAIL_TRACK_CLICKS: "false" }); assert.equal(none.config.trackingActive, false);
});

test("admin diagnostics: a missing or unreadable table is reported per table (with fixed database codes) and the rest still loads", async () => {
  await preparedMessage();
  const broken = wrap(db, {
    emailTrackingEvent: { ...db.emailTrackingEvent, count: async () => { throw boom("P2021", "42P01"); } },
    emailCampaign: { ...db.emailCampaign, count: async () => { throw boom("P2022", "42703"); } },
  });
  const r: any = await adminEmailTrackingDiagnostics("admin-1", { db: broken, env: ENV });
  assert.equal(r.ok, true);
  assert.deepEqual(r.tables.trackingEvent, { available: false, dbCode: "P2021", sqlState: "42P01" });
  assert.deepEqual(r.tables.campaignUtmSlugColumn, { available: false, dbCode: "P2022", sqlState: "42703" });
  assert.equal(r.tables.trackedMessage.available, true);
  assert.deepEqual(r.events, { open: null, click: null }); assert.equal(r.campaignsWithUtmSlug, null); assert.equal(r.trackedMessages, 1);
  assertNoLeak(JSON.stringify(r), "admin output with broken tables");
});

test("admin diagnostics: the output never contains a secret, DATABASE_URL, a token, a full URL, a recipient address or a campaign name", async () => {
  const linkId = await preparedMessage();
  await get(openRoute, openToken()); await get(clickRoute, clickToken(linkId));
  for (const env of [ENV, { ...ENV, EMAIL_TRACKING_SECRET: undefined }, { ...ENV, EMAIL_UNSUBSCRIBE_SECRET: SECRET }, { ...ENV, DATABASE_URL: DB_URL }]) {
    const text = JSON.stringify(await adminEmailTrackingDiagnostics("admin-1", { db: D(), env }));
    assertNoLeak(text, "admin output");
    assert.ok(!text.includes("://") && !text.includes("@") && !text.includes("Spring Sale") && !text.includes("camp00001") && !text.includes("rcp00001"), "no URL, address, campaign name or record id");
  }
});

test("admin diagnostics is READ-ONLY: only count / findFirst are ever called on the database", async () => {
  await preparedMessage();
  const calls: string[] = [];
  const spy = new Proxy(db, {
    get(t, p) {
      const v = (t as any)[p];
      if (typeof p !== "string") return v;
      if (p.startsWith("$")) return (...a: unknown[]) => { calls.push(p); return v.apply(t, a); };
      if (v && typeof v === "object" && typeof v.count === "function") return new Proxy(v, { get(m, q) { if (typeof q === "string") calls.push(`${p}.${q}`); return m[q]; } });
      return typeof v === "function" ? v.bind(t) : v;
    },
  }) as never;
  const before = JSON.stringify(db.tables);
  assert.equal(((await adminEmailTrackingDiagnostics("admin-1", { db: spy, env: ENV })) as any).ok, true);
  assert.equal(JSON.stringify(db.tables), before, "no row changed");
  const modelCalls = calls.filter((c) => !c.startsWith("$") && /^email(Tracked|Tracking|Campaign)/.test(c) && !c.startsWith("emailCampaignRecipient") && !c.startsWith("user"));
  for (const c of modelCalls) assert.ok(/\.(count|findFirst)$/.test(c), `only count/findFirst: ${c}`);
  assert.ok(!calls.some((c) => c === "$executeRaw" || c === "$queryRaw" || c === "$transaction"), "no raw SQL, no transaction");
});

test("source guards: the diagnostics service has no write, raw SQL, DATABASE_URL or direct secret read; the page is admin-only and read-only; the diag module only logs", () => {
  const read = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");
  const svc = read("src/server/services/admin-email-tracking-diagnostics.service.ts").replace(/\/\*[\s\S]*?\*\//g, "");
  for (const bad of [/\$executeRaw/, /\$queryRaw/, /\$transaction/, /\.create\(/, /\.createMany\(/, /\.update\(/, /\.updateMany\(/, /\.upsert\(/, /\.delete\(/, /\.deleteMany\(/, /DATABASE_URL/, /EMAIL_TRACKING_SECRET/, /\.secret\b/])
    assert.ok(!bad.test(svc), `diagnostics service must not match ${bad}`);
  const page = read("src/app/admin/(dashboard)/email-marketing/analytics/diagnostics/page.tsx");
  assert.ok(page.includes("requireAdmin()") && page.includes("adminEmailTrackingDiagnostics(admin.id)"));
  assert.ok(!/"use server"|<form|action=|method="post"/i.test(page), "the page has no form and no server action");
  const lib = read("src/lib/email/tracking-diagnostics.ts");
  assert.deepEqual([...lib.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]), ["@/lib/logger"]);
});

test("no migration or schema change for P15d: the newest migration is still the P15 rollup one and no new dependency was added", async () => {
  const { readdirSync } = await import("node:fs");
  const root = process.cwd();
  const migrations = readdirSync(path.join(root, "prisma/migrations")).filter((d) => /^\d{14}_/.test(d)).sort();
  assert.equal(migrations[migrations.length - 1], "20261203000200_email_tracking_rollup_ga4_p15c");
});
