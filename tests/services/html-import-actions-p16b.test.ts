/* eslint-disable @typescript-eslint/no-explicit-any */
/** P16B: the two server actions the uploader page calls (real FormData + File, admin gate, safe failure messages). */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { discardAfter, freshDb, runAs, seedAdmins } from "../setup/helpers";
import type { FakeDb } from "../setup/fake-db";
import { captureLogs } from "../setup/campaign-dispatch-fixture";
import { importHtmlTemplateAction, previewHtmlImportAction } from "@/server/actions/admin-email-template.actions";

let db: FakeDb; let logs: ReturnType<typeof captureLogs>;
const SAVED = process.env.RATE_LIMIT_ENABLED;
beforeEach(() => { process.env.RATE_LIMIT_ENABLED = "false"; db = freshDb(); discardAfter(); seedAdmins(db); logs = captureLogs(); });
afterEach(() => { logs.restore(); if (SAVED === undefined) delete process.env.RATE_LIMIT_ENABLED; else process.env.RATE_LIMIT_ENABLED = SAVED; });

const HTML = '<table width="600"><tr><td>Hello {{firstName}}</td></tr><tr><td><a href="{{unsubscribeUrl}}">Unsubscribe</a></td></tr></table>';
const form = (html: string, name = "mail.html", extra: Record<string, string> = {}) => { const fd = new FormData(); fd.set("file", new File([html], name, { type: "text/html" })); for (const [k, v] of Object.entries(extra)) fd.set(k, v); return fd; };

test("actions: an admin uploads a file via FormData, sees the preview, and saves it; the result is plain serializable data", async () => {
  const p: any = await runAs("admin", () => previewHtmlImportAction(form(HTML, "mail.html", { subject: "Hi {{firstName}}" })));
  assert.equal(p.success, true, JSON.stringify(p)); assert.ok(p.preview.previewHtml.includes("Hello Sir/Medam") && p.preview.html.includes("{{firstName}}")); assert.equal(p.preview.previewSubject, "Hi Sir/Medam");
  assert.equal(JSON.parse(JSON.stringify(p)).success, true); assert.ok(!("ok" in p.preview));
  const s: any = await runAs("admin", () => importHtmlTemplateAction({ name: "From action", category: "NEWSLETTER", subject: "Hi {{firstName}}", html: p.preview.html }));
  assert.equal(s.success, true, JSON.stringify(s)); assert.equal(s.name, "From action");
  const row = db.rows("emailTemplate")[0]; assert.deepEqual([row.id === s.id, row.category, row.isActive], [true, "NEWSLETTER", true]);
});

test("actions: rejections and failures come back as safe messages with the precise problems; nothing is stored", async () => {
  const bad: any = await runAs("admin", () => previewHtmlImportAction(form('<p>x</p><script>alert(1)</script><a href="javascript:1">y</a>')));
  assert.equal(bad.success, false); assert.ok(bad.blocking.length >= 2 && bad.blocking.every((b: any) => typeof b.message === "string")); assert.ok(!/stack|prisma|at /i.test(bad.message));
  const none: any = await runAs("admin", () => previewHtmlImportAction(new FormData())); assert.equal(none.success, false);
  const notForm: any = await runAs("admin", () => previewHtmlImportAction({ file: "x" } as any)); assert.equal(notForm.success, false);
  const s: any = await runAs("admin", () => importHtmlTemplateAction({ name: "X", category: "MARKETING", subject: "{{bogus}}", html: HTML })); assert.equal(s.success, false); assert.equal(s.errors[0].field, "subject");
  const nullInput: any = await runAs("admin", () => importHtmlTemplateAction(null as any)); assert.equal(nullInput.success, false);
  assert.equal(db.rows("emailTemplate").length, 0);
});

test("actions: require an authenticated ADMIN before doing anything (customers and visitors are refused)", async () => {
  db.insert("user", { id: "c9", email: "c@example.com", name: "Customer", role: "CUSTOMER", isActive: true });
  for (const who of [null, { sub: "c9" }] as const) {
    await assert.rejects(() => runAs(who as any, () => previewHtmlImportAction(form(HTML))), /FORBIDDEN|UNAUTHORI|sign in|forbidden/i);
    await assert.rejects(() => runAs(who as any, () => importHtmlTemplateAction({ name: "X", category: "MARKETING", subject: "S", html: HTML })), /FORBIDDEN|UNAUTHORI|sign in|forbidden/i);
  }
  assert.equal(db.rows("emailTemplate").length, 0);
});
