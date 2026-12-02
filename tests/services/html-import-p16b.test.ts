/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P16B: HTML import end to end on the in-memory database with a fake SMTP transport: upload -> server validation -> preview -> save as a normal active EmailTemplate ->
 * Templates list -> campaign -> snapshot -> dispatch -> queue worker -> SMTP, and the existing test e-mail. Proves what the application stores and sends; says nothing about
 * where a mailbox provider files the message.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { discardAfter, freshDb, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs, makeSmtp, NOW, optedIn, SMTP_ENV, T0, T1, UNSUB_BASE, UNSUB_SECRET } from "../setup/campaign-dispatch-fixture";
import { adminImportEmailTemplate, adminPreviewHtmlImport } from "@/server/services/email-template-import.service";
import { adminListEmailTemplates, adminPreviewSavedEmailTemplate, adminSendTemplateTestEmail } from "@/server/services/email-template-designer.service";
import { listEmailTemplates, updateEmailTemplate, getEmailTemplate } from "@/server/services/email-template.service";
import { createEmailCampaign, transitionEmailCampaignStatus } from "@/server/services/email-campaign.service";
import { prepareCampaignRecipients } from "@/server/services/email-campaign-recipient.service";
import { dispatchEmailCampaign } from "@/server/services/email-campaign-dispatch.service";
import { processEmailQueue } from "@/server/services/email-queue.service";
import { suppressEmail } from "@/server/services/email-suppression.service";
import { assessMessage } from "@/lib/email/deliverability";
import { scanHtml } from "@/lib/email/html-import";

let db: FakeDb; let smtp: ReturnType<typeof makeSmtp>; let logs: ReturnType<typeof captureLogs>;
const D = () => db as never;
const ENV: Record<string, string | undefined> = { ...SMTP_ENV, EMAIL_UNSUBSCRIBE_SECRET: UNSUB_SECRET, NEXT_PUBLIC_APP_URL: UNSUB_BASE, EMAIL_TRACKING_SECRET: "p16b-tracking-secret-Hq7Jm2Xv9Pc4Rd8Lt3Bn6Wz5Ky1-x", NODE_ENV: "production" };
const SAVED = process.env.RATE_LIMIT_ENABLED;
beforeEach(() => { process.env.RATE_LIMIT_ENABLED = "false"; db = freshDb(); smtp = makeSmtp(); discardAfter(); seedAdmins(db); logs = captureLogs(); });
afterEach(() => { logs.restore(); if (SAVED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED; });

const HTML = `<!DOCTYPE html><html><head><title>Winter picks</title><style>.x{color:red}</style></head><body bgcolor="#f4f4f4"><table width="600" align="center" cellpadding="0" role="presentation"><tr><td style="padding:20px;font-family:Arial,sans-serif;color:#333">Hello {{firstName}},<br>Thanks for being with {{storeName}} ({{email}}).<br><a href="https://shop.example.com/winter?ref=mail">See the winter picks</a><br><img src="https://img.example.com/hero.png" width="560" alt="Winter"></td></tr><tr><td style="font-size:12px"><a href="{{unsubscribeUrl}}">Unsubscribe</a></td></tr></table></body></html>`;
const file = (html = HTML, name = "winter.html", type = "text/html") => new File([html], name, { type });
const ADMIN = "admin-1";

async function imported(over: Record<string, unknown> = {}, html = HTML): Promise<string> {
  const r: any = await adminImportEmailTemplate(ADMIN, { name: "Winter import", category: "MARKETING", subject: "{{firstName}}, winter picks for you", html, ...over }, { db: D() });
  assert.equal(r.ok, true, JSON.stringify(r)); return r.id;
}

// ------------------------------------------------------------------------------------------------------------------------------ upload and preview

test("preview: the server reads and cleans the uploaded file and returns a rendered preview filled with SAMPLE data, plus a report; nothing is stored", async () => {
  const r: any = await adminPreviewHtmlImport(ADMIN, { file: file(), subject: "{{firstName}}, winter" }, { db: D(), env: ENV });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(r.html.includes("Hello {{firstName}},") && r.html.includes('<a href="{{unsubscribeUrl}}">Unsubscribe</a>'), "the stored form keeps the placeholders");
  assert.ok(r.previewHtml.includes("Hello Sir/Medam,") && r.previewHtml.includes("customer@example.com") && r.previewHtml.includes('href="https://shop.example.com/unsubscribe/sample-preview-link"'), "the preview uses the existing sample customer data and sample unsubscribe link");
  assert.match(r.previewHtml, /<head>\n<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https:; style-src 'unsafe-inline'">/, "the PREVIEW document carries a restrictive CSP");
  assert.ok(!r.html.includes("Content-Security-Policy"), "…which is never part of the template");
  assert.equal(r.previewSubject, "Sir/Medam, winter"); assert.equal(r.suggestedSubject, "Winter picks");
  assert.deepEqual(r.warnings.map((w: any) => w.code), ["style_removed"]); assert.deepEqual(r.info.placeholders, ["email", "firstName", "storeName", "unsubscribeUrl"]);
  assert.deepEqual(r.placeholders.map((p: any) => p.name).sort(), ["customerName", "email", "firstName", "storeName", "unsubscribeUrl"]);
  assert.equal(db.rows("emailTemplate").length, 0, "previewing stores nothing"); assert.equal(smtp.mails.length, 0, "and sends nothing");
  // HTML sent back by the browser is cleaned again, never trusted
  const again: any = await adminPreviewHtmlImport(ADMIN, { html: r.html }, { db: D(), env: ENV });
  assert.equal(again.ok && again.html === r.html, true);
  const tampered: any = await adminPreviewHtmlImport(ADMIN, { html: `${r.html}<script>alert(1)</script>` }, { db: D(), env: ENV });
  assert.equal(tampered.ok, false); assert.equal(tampered.blocking[0].code, "forbidden_element");
});

test("preview: unsafe or invalid uploads are rejected with a precise report before anything else happens; non-admins are refused", async () => {
  const bad = async (f: unknown, code: string) => { const r: any = await adminPreviewHtmlImport(ADMIN, { file: f }, { db: D(), env: ENV }); assert.equal(r.ok, false, code); assert.ok(r.blocking.some((b: any) => b.code === code), `${code}: ${JSON.stringify(r.blocking)}`); return r; };
  await bad(file("<p>x</p><script>alert(1)</script>"), "forbidden_element"); await bad(file('<p onclick="x()">x</p>'), "event_handler"); await bad(file('<a href="javascript:alert(1)">x</a>'), "unsafe_url");
  await bad(file("<iframe src=\"https://x.test\"></iframe>"), "forbidden_element"); await bad(file("<form><input></form>"), "forbidden_element"); await bad(file("<p>{{ coupon }}</p>"), "unsupported_variable");
  await bad(file("<p>x</p>", "x.txt", "text/plain"), "file_type"); await bad(new File([new Uint8Array([0x50, 0x4b, 3, 4, 0])], "x.html", { type: "text/html" }), "file_binary");
  await bad(new File(["<p>" + "a".repeat(450_000) + "</p>"], "big.html", { type: "text/html" }), "file_too_large"); await bad(file(""), "file_empty");
  const none: any = await adminPreviewHtmlImport(ADMIN, {}, { db: D(), env: ENV }); assert.equal(none.ok, false); assert.equal(none.code, "file_missing");
  const notFile: any = await adminPreviewHtmlImport(ADMIN, { file: "<p>x</p>" }, { db: D(), env: ENV }); assert.equal(notFile.code, "file_missing");
  db.insert("user", { id: "c9", email: "c@example.com", name: "Customer", role: "CUSTOMER", isActive: true });
  for (const who of ["c9", "nobody", null, undefined]) { const r: any = await adminPreviewHtmlImport(who, { file: file() }, { db: D(), env: ENV }); assert.equal(r.ok, false); assert.equal(r.code, "forbidden"); }
  assert.equal(db.rows("emailTemplate").length, 0);
});

// ------------------------------------------------------------------------------------------------------------------------------------------------ save

test("save: stored as a NORMAL ACTIVE EmailTemplate through the existing template service, and it appears in the existing Templates list", async () => {
  const id = await imported();
  const row = db.rows("emailTemplate").find((t) => t.id === id)!;
  assert.deepEqual([row.name, row.category, row.subject, row.isActive, row.createdById], ["Winter import", "MARKETING", "{{firstName}}, winter picks for you", true, ADMIN]);
  assert.ok(row.htmlBody.startsWith("<!DOCTYPE html>") && row.htmlBody.includes("Hello {{firstName}},") && !row.htmlBody.includes("<style")); assert.ok(row.textBody.includes("Hello {{firstName}},") && row.textBody.includes("{{unsubscribeUrl}}"));
  assert.ok(!row.htmlBody.includes("gp-design"), "no designer marker: it is an ordinary template");
  const got: any = await getEmailTemplate(id, { db: D() }); assert.equal(got.ok, true); assert.deepEqual(got.template.variables, ["email", "firstName", "storeName", "unsubscribeUrl"]);
  const list: any = await adminListEmailTemplates(ADMIN, {}, { db: D() });
  const listed = list.rows.find((r: any) => r.id === id); assert.ok(listed, "listed on the admin Templates page"); assert.deepEqual([listed.status, listed.isDesigner, listed.category], ["active", false, "MARKETING"]);
  const active: any = await listEmailTemplates({ isActive: true }, { db: D() }); assert.ok(active.items.some((t: any) => t.id === id), "and among the active templates a campaign can choose");
  assert.equal(db.rows("emailTemplate").length, 1, "no second table or duplicate row"); assert.equal(smtp.mails.length, 0); assert.equal(db.rows("emailCampaign").length, 0);
  const saved: any = await adminPreviewSavedEmailTemplate(ADMIN, id, { db: D(), env: ENV }); assert.equal(saved.ok, true); assert.equal(saved.isDesigner, false); assert.ok(saved.html.includes("Hello Sir/Medam,"));
});

test("save: everything is re-validated on the server before anything is stored (name, category, subject placeholders, tampered HTML, duplicates, non-admins)", async () => {
  const save = (over: Record<string, unknown>) => adminImportEmailTemplate(ADMIN, { name: "N", category: "MARKETING", subject: "S", html: HTML, ...over }, { db: D() }) as Promise<any>;
  let r = await save({ subject: "Hi {{nickname}}" }); assert.equal(r.ok, false); assert.match(r.message, /Unknown placeholder \{\{nickname\}\} in the subject/); assert.equal(r.errors[0].field, "subject");
  r = await save({ subject: "Hi {{unsubscribeUrl}}" }); assert.equal(r.ok, false); assert.equal(r.errors[0].code, "unsubscribe_url_in_subject");
  r = await save({ subject: "Cart {{cartItems}}" }); assert.equal(r.ok, false); assert.equal(r.errors[0].code, "variable_unavailable");
  r = await save({ subject: "Line\nBreak" }); assert.equal(r.ok, false); r = await save({ subject: "  " }); assert.equal(r.ok, false); r = await save({ subject: "x".repeat(201) }); assert.equal(r.ok, false);
  r = await save({ category: "SPAM" }); assert.equal(r.ok, false); assert.equal(r.errors[0].field, "category");
  r = await save({ name: "" }); assert.equal(r.ok, false); r = await save({ name: "x".repeat(121) }); assert.equal(r.ok, false);
  r = await save({ html: `${HTML}<script>alert(1)</script>` }); assert.equal(r.ok, false); assert.equal(r.code, "rejected");
  r = await save({ html: HTML.replace("{{firstName}}", "{{bogus}}") }); assert.equal(r.ok, false); assert.equal(r.blocking[0].code, "unsupported_variable");
  r = await save({ html: undefined }); assert.equal(r.ok, false); r = await save({ html: 42 }); assert.equal(r.ok, false);
  assert.equal(db.rows("emailTemplate").length, 0, "nothing was stored by any refused save");
  const ok = await save({ name: "Same name" }); assert.equal(ok.ok, true);
  r = await save({ name: "Same name" }); assert.equal(r.ok, false); assert.equal(r.code, "duplicate_name"); assert.equal(db.rows("emailTemplate").length, 1);
  db.insert("user", { id: "c9", email: "c@example.com", name: "Customer", role: "CUSTOMER", isActive: true });
  for (const who of ["c9", "ghost", null]) { const x: any = await adminImportEmailTemplate(who, { name: "Z", category: "MARKETING", subject: "S", html: HTML }, { db: D() }); assert.equal(x.code, "forbidden"); }
  assert.equal(db.rows("emailTemplate").length, 1);
  const noUnsub: any = await adminImportEmailTemplate(ADMIN, { name: "No link", category: "NEWSLETTER", subject: "S", html: "<p>Hello {{firstName}}</p>" }, { db: D() });
  assert.equal(noUnsub.ok, true); assert.equal(noUnsub.unsubscribeAdded, true);
  const stored = db.rows("emailTemplate").find((t) => t.name === "No link")!; assert.ok(stored.htmlBody.includes('href="{{unsubscribeUrl}}"') && stored.textBody.includes("{{unsubscribeUrl}}"), "an upload without an unsubscribe link is stored WITH one");
});

// --------------------------------------------------------------------------------------------------------------------------- campaign, snapshot, queue

async function campaignFrom(templateId: string, emails: Record<string, string | null>) {
  for (const [e, name] of Object.entries(emails)) await optedIn(db, e, { name });
  const c: any = await createEmailCampaign({ name: "Imported campaign", templateId }, { db: D() }); assert.equal(c.ok, true, JSON.stringify(c));
  const prep: any = await prepareCampaignRecipients(c.campaign.id, {}, { db: D(), now: T0 }); assert.equal(prep.ok, true, JSON.stringify(prep));
  const sched: any = await transitionEmailCampaignStatus(c.campaign.id, "SCHEDULED", { db: D(), now: T0, scheduledAt: T1.toISOString() }); assert.equal(sched.ok, true, JSON.stringify(sched));
  return c.campaign.id as string;
}

test("campaign: the imported template can be chosen, snapshots into the campaign, is dispatched through the EXISTING queue and SMTP, and every recipient gets their own values", async () => {
  const id = await imported();
  const campaignId = await campaignFrom(id, { "ayesha@example.com": "Ayesha Rahman", "noname@example.com": null, "evil@example.com": '</td><script>alert(1)</script> "Bob"', "tricky@example.com": "{{storeName}}" });
  const camp = db.rows("emailCampaign").find((c) => c.id === campaignId)!;
  assert.equal(camp.templateId, id); assert.equal(camp.subject, "{{firstName}}, winter picks for you"); assert.ok(camp.htmlBody.includes("Hello {{firstName}},"), "the campaign holds its own snapshot");
  const d: any = await dispatchEmailCampaign(campaignId, { db: D(), now: NOW }); assert.equal(d.ok, true, JSON.stringify(d));
  const w: any = await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW }); assert.equal(w.sent, 4, JSON.stringify(w));
  const mail = (to: string) => smtp.mails.find((m: any) => m.to === to);
  const a = mail("ayesha@example.com"), n = mail("noname@example.com"), e = mail("evil@example.com"), t = mail("tricky@example.com");
  assert.equal(a.subject, "Ayesha, winter picks for you"); assert.ok(a.html.includes("Hello Ayesha,<br />Thanks for being with") && a.html.includes("(ayesha@example.com)") && a.text.includes("Hello Ayesha,"));
  assert.equal(n.subject, ", winter picks for you", "no name: the existing renderer leaves the value empty"); assert.ok(n.html.includes("Hello ,"));
  assert.ok(!a.html.includes("Sir/Medam") && !a.html.includes("{{"), "no placeholder or sample value is left in a real message");
  // values are HTML-escaped by the existing renderer and never expanded again
  assert.ok(e.html.includes("Hello &lt;/td&gt;&lt;script&gt;alert(1)&lt;/script&gt;,<br />") && !e.html.includes("<script") && !e.html.includes("alert(1)</script>"), "markup in a name is HTML-escaped, so it cannot break out of the table or run");
  assert.ok(t.html.includes("Hello {{storeName}},<br />Thanks for being with Gift Pacific"), "a placeholder typed as a value is shown literally, never expanded a second time");
  // unsubscribe: this recipient's own link, once, in HTML and text, plus the one-click headers
  for (const m of [a, n, e, t]) {
    const url = /https:\/\/shop\.example\.com\/api\/email\/unsubscribe\/[A-Za-z0-9_-]+/.exec(m.html)![0];
    assert.ok(m.text.includes(url) && m.headers["List-Unsubscribe"].includes(url) && m.headers["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click"); assert.equal((m.html.match(/\/api\/email\/unsubscribe\//g) ?? []).length, 1);
  }
  assert.notEqual(/unsubscribe\/([A-Za-z0-9_-]+)/.exec(a.html)![1], /unsubscribe\/([A-Za-z0-9_-]+)/.exec(n.html)![1], "each recipient has their own unsubscribe token");
  // P15 UTM + tracking and P16A document structure still apply to imported HTML
  assert.match(a.text, /utm_source=email/); assert.ok(/href="https:\/\/shop\.example\.com\/api\/email\/t\/c\//.test(a.html) && /\/api\/email\/t\/o\//.test(a.html), "click redirect and open pixel were applied");
  assert.match(a.html, /^<!DOCTYPE html>/); assert.equal(assessMessage(`From: a@b.com\r\nContent-Type: text/html\r\n\r\n${a.html}`).findings.find((f) => f.id === "html.standards")?.severity, "ok");
  assert.equal(db.rows("emailCampaign").length, 1); assert.equal(db.rows("emailTemplate").length, 1);
});

test("campaign snapshot: editing, then archiving the imported template changes nothing in a campaign that already exists", async () => {
  const id = await imported();
  const campaignId = await campaignFrom(id, { "ayesha@example.com": "Ayesha Rahman" });
  const before = { ...db.rows("emailCampaign").find((c) => c.id === campaignId)! };
  const up: any = await updateEmailTemplate(id, { subject: "CHANGED {{firstName}}", htmlBody: HTML.replace("Hello", "CHANGED hello"), textBody: "CHANGED {{unsubscribeUrl}}" }, { db: D() }); assert.equal(up.ok, true, JSON.stringify(up));
  const after = db.rows("emailCampaign").find((c) => c.id === campaignId)!;
  assert.deepEqual([after.subject, after.htmlBody, after.textBody], [before.subject, before.htmlBody, before.textBody]);
  await dispatchEmailCampaign(campaignId, { db: D(), now: NOW }); await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW });
  assert.equal(smtp.mails.length, 1); assert.equal(smtp.mails[0].subject, "Ayesha, winter picks for you"); assert.ok(smtp.mails[0].html.includes("Hello Ayesha") && !smtp.mails[0].html.includes("CHANGED"), "the campaign still sends the version it snapshotted");
});

test("consent, suppression and unsubscribe protections are unchanged for imported templates", async () => {
  const id = await imported();
  await optedIn(db, "ok@example.com", { name: "Ok Person" }); await optedIn(db, "blocked@example.com", { name: "Blocked Person" });
  await suppressEmail("blocked@example.com", { reason: "UNSUBSCRIBED", unsubscribeSource: "LINK" } as never, { db: D(), now: T0 });
  const c: any = await createEmailCampaign({ name: "C", templateId: id }, { db: D() });
  await prepareCampaignRecipients(c.campaign.id, {}, { db: D(), now: T0 }); await transitionEmailCampaignStatus(c.campaign.id, "SCHEDULED", { db: D(), now: T0, scheduledAt: T1.toISOString() });
  await dispatchEmailCampaign(c.campaign.id, { db: D(), now: NOW }); await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW });
  assert.deepEqual(smtp.mails.map((m: any) => m.to), ["ok@example.com"], "a suppressed address is never mailed");
  // a template whose stored bodies lack {{unsubscribeUrl}} (e.g. edited after import) is still refused by the campaign rule
  const id2 = await imported({ name: "Second" });
  await updateEmailTemplate(id2, { htmlBody: "<p>No link</p>", textBody: "No link" }, { db: D() });
  const c2: any = await createEmailCampaign({ name: "C2", templateId: id2 }, { db: D() });
  if (c2.ok) { await prepareCampaignRecipients(c2.campaign.id, {}, { db: D(), now: T0 }); const s2: any = await transitionEmailCampaignStatus(c2.campaign.id, "SCHEDULED", { db: D(), now: T0, scheduledAt: T1.toISOString() }); assert.equal(s2.ok, false, "scheduling is refused without an unsubscribe placeholder"); }
  else assert.ok(c2.errors?.length || c2.message);
});

// ------------------------------------------------------------------------------------------------------------------------------------------- test email

test("test e-mail: the existing template test flow sends the imported template once, with sample data and a sample unsubscribe link, and creates no campaign or consent", async () => {
  const id = await imported();
  const r: any = await adminSendTemplateTestEmail(ADMIN, { recipient: "me@example.com", templateId: id }, { db: D(), env: ENV, factory: smtp.factory });
  assert.equal(r.success, true, JSON.stringify(r)); assert.equal(smtp.mails.length, 1);
  const m = smtp.mails[0];
  assert.equal(m.to, "me@example.com"); assert.equal(m.subject, "[TEST] Sir/Medam, winter picks for you");
  assert.ok(m.html.includes("Hello Sir/Medam,") && m.html.includes("customer@example.com") && m.html.includes("https://shop.example.com/unsubscribe/sample-preview-link") && m.text.includes("Hello Sir/Medam,"));
  assert.ok(!/<script|onerror|javascript:/i.test(m.html)); assert.equal(m.headers, undefined, "the test e-mail has no List-Unsubscribe header (it is not a campaign)");
  assert.equal(db.rows("emailCampaign").length, 0); assert.equal(db.rows("emailCampaignRecipient").length, 0); assert.equal(db.rows("marketingConsent").length, 0);
  const bad: any = await adminSendTemplateTestEmail(ADMIN, { recipient: "not-an-email", templateId: id }, { db: D(), env: ENV, factory: smtp.factory }); assert.equal(bad.success, false);
  const nf: any = await adminSendTemplateTestEmail(ADMIN, { recipient: "me@example.com", templateId: "nope" }, { db: D(), env: ENV, factory: smtp.factory }); assert.equal(nf.success, false);
});

// ------------------------------------------------------------------------------------------------------------------------------------------- integration guards

test("integration guards: existing table and services only (no new model, queue, worker, cron, sending engine or migration); admin-only actions; sandboxed preview; pinned dependencies", () => {
  const svc = readFileSync("src/server/services/email-template-import.service.ts", "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  assert.ok(/createEmailTemplate\(/.test(svc) && !/prisma\.emailTemplate\.|\.emailTemplate\.create|sendSmtpMail|enqueueEmail|processEmailQueue|nodemailer|createTransport|setInterval|setTimeout|cron/i.test(svc), "the importer writes only through createEmailTemplate and sends/queues nothing");
  const actions = readFileSync("src/server/actions/admin-email-template.actions.ts", "utf8");
  for (const fn of ["previewHtmlImportAction", "importHtmlTemplateAction"]) { const i = actions.indexOf(`export async function ${fn}`); assert.ok(i > -1); assert.match(actions.slice(i, i + 400), /const admin = await requireAdmin\(\);/, fn); }
  const form = readFileSync("src/features/admin/email-templates/html-import-form.tsx", "utf8");
  assert.ok(!/dangerouslySetInnerHTML|innerHTML|document\.write|eval\(|new Function/.test(form), "the uploader renders everything as escaped text; the only HTML goes to the sandboxed preview");
  assert.ok(/<EmailPreview html=\{preview\.previewHtml\}/.test(form)); assert.match(readFileSync("src/features/admin/email-templates/email-preview.tsx", "utf8"), /<iframe[^>]*sandbox=""[^>]*srcDoc=\{html\}/);
  assert.ok(readFileSync("src/app/admin/(dashboard)/email-marketing/templates/page.tsx", "utf8").includes("/import`") && readFileSync("src/app/admin/(dashboard)/email-marketing/templates/import/page.tsx", "utf8").includes("requireAdmin()"));
  const schema = readFileSync("prisma/schema.prisma", "utf8"); assert.ok(!/model\s+\w*(Import|HtmlTemplate)\w*\s*\{/i.test(schema), "no new model");
  const migrations = readdirSync("prisma/migrations"); assert.ok(!migrations.some((m) => /import|html/i.test(m)), "no new migration"); 
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  for (const [dep, v] of [["sanitize-html", "2.18.2"], ["html-to-text", "10.0.1"], ["htmlparser2", "12.0.0"]]) assert.equal(pkg.dependencies[dep], v, `${dep} is pinned exactly`);
  assert.equal(pkg.devDependencies["@types/sanitize-html"], "2.16.2");
});

test("corrections: a nested-hidden unsubscribe link is stored WITH the visible footer and reaches every recipient; IP-address links and images are refused at preview and at save", async () => {
  const hiddenLink = '<p>Hello {{firstName}}</p><a href="{{unsubscribeUrl}}"><span style="display:none">Unsubscribe</span></a>';
  const id = await imported({ name: "Nested hidden" }, hiddenLink);
  const row = db.rows("emailTemplate").find((t) => t.id === id)!;
  assert.equal(scanHtml(row.htmlBody).hasVisibleUnsubscribe, true, "the stored HTML contains a visible unsubscribe link"); assert.ok(row.htmlBody.includes("You are receiving this e-mail because you agreed"));
  assert.ok(row.textBody.includes("{{unsubscribeUrl}}"));
  const campaignId = await campaignFrom(id, { "ayesha@example.com": "Ayesha Rahman" });
  await dispatchEmailCampaign(campaignId, { db: D(), now: NOW }); await processEmailQueue({ db: D(), env: ENV, factory: smtp.factory, now: NOW });
  const m = smtp.mails[0]; assert.ok(/<a href="https:\/\/shop\.example\.com\/api\/email\/unsubscribe\/[^"]+"[^>]*>Unsubscribe<\/a>/.test(m.html.replace(/<span style="display:none">Unsubscribe<\/span>/g, "")), "a visible Unsubscribe link is delivered");
  assert.ok(m.headers["List-Unsubscribe"] && m.headers["List-Unsubscribe-Post"]);
  for (const html of ['<a href="https://8.8.8.8/x">x</a>', '<img src="https://1.1.1.1/a.png" alt="">', '<a href="https://[2001:db8::1]/x">x</a>', '<a href="https://134744072/x">x</a>', '<a href="https://0x08080808/x">x</a>']) {
    const p: any = await adminPreviewHtmlImport(ADMIN, { file: file(`${HTML}${html}`) }, { db: D(), env: ENV }); assert.equal(p.ok, false, html); assert.equal(p.blocking[0].code, "url_host_invalid", html);
    const sv: any = await adminImportEmailTemplate(ADMIN, { name: `IP ${html.length}`, category: "MARKETING", subject: "S", html: `${HTML}${html}` }, { db: D() }); assert.equal(sv.ok, false, html); assert.equal(sv.code, "rejected");
  }
  assert.equal(db.rows("emailTemplate").length, 1, "only the first template was stored");
  const named: any = await adminPreviewHtmlImport(ADMIN, { file: file(`${HTML}<a href="https://www.example.com/x">x</a><img src="https://cdn.example.com/i.png" alt="">`) }, { db: D(), env: ENV }); assert.equal(named.ok, true, "named hosts still work");
});
