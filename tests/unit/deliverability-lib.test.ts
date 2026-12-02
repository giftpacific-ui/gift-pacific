/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * P16A: the pure deliverability library and the HTML-document helper. The "received" headers below are SYNTHETIC fixtures written in the shape Gmail uses
 * (Authentication-Results from mx.google.com); they are not captured from a real mailbox.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { assessMessage, buildStageReport, orgDomain, parseAuthentication, parseDeliverabilityArgs, parseMime, MAX_SEED_ADDRESSES } from "@/lib/email/deliverability";
import { ensureHtmlDocument } from "@/lib/email/html-document";

const qp = (s: string) => s;
function mime(over: { from?: string; headers?: string; html?: string; text?: string } = {}) {
  const html = over.html ?? `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body><a href="https://shop.example.com/p">P</a> <a href="https://shop.example.com/u/abc">Unsubscribe</a></body></html>`;
  const text = over.text ?? "Shop: https://shop.example.com/p\nUnsubscribe: https://shop.example.com/u/abc";
  return [`From: ${over.from ?? "GiftPacific <shop@example.com>"}`, "To: a@x.test", "Subject: Hi", "Message-ID: <1@example.com>", ...(over.headers ? [over.headers] : []), "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="b1"', "",
    "--b1", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 7bit", "", qp(text), "--b1", "Content-Type: text/html; charset=utf-8", "Content-Transfer-Encoding: 7bit", "", html, "--b1--", ""].join("\r\n");
}

test("parseMime: folded headers, multipart tree, quoted-printable and base64 bodies decode; garbage never throws", () => {
  const raw = ["Subject: a", "List-Unsubscribe:", " <https://shop.example.com/u/abc>", 'Content-Type: multipart/alternative; boundary="x"', "", "--x", "Content-Type: text/plain", "Content-Transfer-Encoding: quoted-printable", "", "caf=C3=A9 =\r\nnext", "--x", "Content-Type: text/html", "Content-Transfer-Encoding: base64", "", Buffer.from("<p>hi</p>").toString("base64"), "--x--"].join("\r\n");
  const p = parseMime(raw);
  assert.equal(p.headers.get("list-unsubscribe")![0], "<https://shop.example.com/u/abc>");
  assert.deepEqual(p.parts.map((x) => x.contentType.split(";")[0]), ["text/plain", "text/html"]);
  assert.equal(p.parts[0].body.trim(), "café next"); assert.equal(p.parts[1].body, "<p>hi</p>");
  for (const junk of ["", "no headers at all", "\r\n\r\n", null as any, 5 as any]) assert.doesNotThrow(() => parseMime(junk));
});

test("orgDomain: registrable-domain approximation incl. com.bd / co.uk style suffixes", () => {
  assert.equal(orgDomain("mail.shop.example.com"), "example.com"); assert.equal(orgDomain("giftpacific.com.bd"), "giftpacific.com.bd"); assert.equal(orgDomain("a.b.giftpacific.com.bd"), "giftpacific.com.bd");
  assert.equal(orgDomain("shop.co.uk"), "shop.co.uk"); assert.equal(orgDomain("gmail.com"), "gmail.com"); assert.equal(orgDomain(null), null);
});

test("assessMessage: a complete, consistent marketing message has no warnings; findings are facts, not a spam score", () => {
  const { facts, findings } = assessMessage(mime({ headers: "List-Unsubscribe: <https://shop.example.com/u/abc>\r\nList-Unsubscribe-Post: List-Unsubscribe=One-Click" }));
  assert.deepEqual(findings.filter((f) => f.severity === "warn"), []);
  assert.equal(facts.fromDomain, "example.com"); assert.equal(facts.hasListUnsubscribe, true); assert.equal(facts.unsubscribeUrl, "https://shop.example.com/u/abc");
  assert.ok(findings.some((f) => f.id === "list-unsubscribe" && f.severity === "ok")); assert.ok(findings.some((f) => f.id === "unsubscribe.link" && f.severity === "ok"));
});

test("assessMessage: flags exactly the departures that matter (consumer Gmail sender with brand links, fragment HTML, malformed unsubscribe, missing text URLs, missing alt)", () => {
  const bad = assessMessage(mime({
    from: "GiftPacific <giftpacific.shop@gmail.com>", headers: "List-Unsubscribe: <http://shop.example.com/u/abc>\r\nList-Unsubscribe-Post: yes",
    html: '<p><a href="https://shop.example.com/p"><img src="https://shop.example.com/i.png"></a></p>', text: "no links here",
  }));
  const warn = new Set(bad.findings.filter((f) => f.severity === "warn").map((f) => f.id));
  for (const id of ["identity.freemail", "html.standards", "list-unsubscribe", "parity", "html.alt"]) assert.ok(warn.has(id), id);
  const alias = assessMessage(mime({ from: "Shop <shop@brand.com>", html: '<!DOCTYPE html><html><head><meta charset="utf-8"><title>t</title></head><body><a href="https://other.net/x">x</a></body></html>' }));
  assert.ok(alias.findings.some((f) => f.id === "identity.mismatch" && f.severity === "warn"), "no link shares the From domain");
  assert.ok(assessMessage(mime({ headers: "" })).findings.some((f) => f.id === "list-unsubscribe" && f.severity === "info"), "absent headers are neutral for a test message");
});

const GMAIL_OK = ["Delivered-To: me@gmail.com", "Authentication-Results: mx.google.com;", "       dkim=pass header.i=@gmail.com header.s=20230601 header.b=abc;", "       spf=pass (google.com: domain of giftpacific.shop@gmail.com designates 209.85.220.41 as permitted sender) smtp.mailfrom=giftpacific.shop@gmail.com;", "       dmarc=pass (p=NONE sp=QUARANTINE dis=NONE) header.from=gmail.com", "Return-Path: <giftpacific.shop@gmail.com>", "From: GiftPacific <giftpacific.shop@gmail.com>", "Subject: x", "", "body"].join("\r\n");
const GMAIL_ALIAS_FAIL = ["Authentication-Results: mx.google.com;", "       dkim=pass header.i=@gmail.com header.s=20230601;", "       spf=pass (google.com: domain of shop@gmail.com designates 1.2.3.4 as permitted sender) smtp.mailfrom=shop@gmail.com;", "       dmarc=fail (p=QUARANTINE sp=QUARANTINE dis=NONE) header.from=brand.com", "Return-Path: <shop@gmail.com>", "From: Brand <hello@brand.com>", ""].join("\r\n");

test("parseAuthentication: reads SPF / DKIM / DMARC from Google's verdicts and computes alignment against the From domain", () => {
  const ok = parseAuthentication(GMAIL_OK);
  assert.deepEqual([ok.spf.verdict, ok.dkim.verdict, ok.dmarc.verdict], ["pass", "pass", "pass"]); assert.equal(ok.authServer, "mx.google.com");
  assert.deepEqual([ok.spf.aligned, ok.dkim.aligned, ok.dmarc.policy], [true, true, "p=NONE sp=QUARANTINE dis=NONE"]);
  assert.ok(ok.notes.some((n) => /consumer Gmail address/.test(n)), "tells the operator that DNS of their own domain plays no part here");
  const bad = parseAuthentication(GMAIL_ALIAS_FAIL);
  assert.deepEqual([bad.spf.verdict, bad.dkim.verdict, bad.dmarc.verdict], ["pass", "pass", "fail"]);
  assert.deepEqual([bad.spf.aligned, bad.dkim.aligned], [false, false], "SPF and DKIM pass for gmail.com but are NOT aligned with brand.com");
  assert.ok(bad.notes.some((n) => /No DKIM signature for the From domain \(brand\.com\)/.test(n)));
});

test("parseAuthentication: nothing supplied or non-Gmail verdicts are reported as such, never guessed", () => {
  const none = parseAuthentication("From: a@b.com\r\nSubject: x\r\n\r\nbody");
  assert.equal(none.provided, false); assert.deepEqual([none.spf.verdict, none.dkim.verdict, none.dmarc.verdict], ["not_provided", "not_provided", "not_provided"]); assert.ok(none.notes[0].includes("Show original"));
  const other = parseAuthentication("Authentication-Results: mail.example.net; spf=softfail smtp.mailfrom=a@b.com; dkim=none; dmarc=none\r\nFrom: a@b.com\r\n\r\n");
  assert.deepEqual([other.spf.verdict, other.dkim.verdict, other.dmarc.verdict], ["softfail", "none", "none"]); assert.ok(other.notes.some((n) => /not from Gmail/.test(n)));
  assert.doesNotThrow(() => parseAuthentication(undefined as any));
});

test("buildStageReport: SMTP accepted, Gmail received, placement and SPF/DKIM/DMARC stay SEPARATE; acceptance never implies received or Inbox", () => {
  const accepted = buildStageReport({ smtp: "accepted" });
  assert.equal(accepted.smtpAccepted.value, "yes"); assert.equal(accepted.gmailReceived.value, "unknown"); assert.equal(accepted.placement.value, "unknown");
  assert.equal(accepted.auth.spf.verdict, "not_provided"); assert.ok(/NOT evidence of delivery/.test(accepted.smtpAccepted.note)); assert.ok(/No sender can guarantee/.test(accepted.notes[0]));
  const received = buildStageReport({ smtp: "accepted", headersText: GMAIL_OK });
  assert.equal(received.gmailReceived.value, "yes"); assert.equal(received.placement.value, "unknown", "headers prove receipt, not the folder");
  assert.equal(buildStageReport({ smtp: "accepted", headersText: GMAIL_OK, placement: "spam" }).placement.value, "spam");
  assert.equal(buildStageReport({ placement: "bogus" as any }).placement.value, "unknown");
  assert.equal(buildStageReport({ smtp: "rejected" }).smtpAccepted.value, "no"); assert.equal(buildStageReport({}).smtpAccepted.value, "not_attempted");
  const nonGmail = buildStageReport({ headersText: "Authentication-Results: mail.example.net; spf=pass\r\nFrom: a@b.com\r\n\r\n" });
  assert.equal(nonGmail.gmailReceived.value, "unknown", "verdicts from another server do not prove Gmail received it");
});

test("script arguments: nothing is sent without explicit seed mailboxes, ownership confirmation and --confirm-send; at most 3 seeds; unknown options refused", () => {
  const ok = parseDeliverabilityArgs(["--to", "a@gmail.com,B@Yahoo.com", "--i-own-these-mailboxes", "--confirm-send"]);
  assert.deepEqual(ok.ok && ok.mode === "send" && [ok.to, ok.variants.length], [["a@gmail.com", "b@yahoo.com"], 4]);
  const bad = (a: string[]) => { const r = parseDeliverabilityArgs(a); assert.equal(r.ok, false, a.join(" ")); return (r as any).message as string; };
  assert.match(bad([]), /--to is required/); assert.match(bad(["--to", "a@gmail.com", "--confirm-send"]), /i-own-these-mailboxes/); assert.match(bad(["--to", "a@gmail.com", "--i-own-these-mailboxes"]), /confirm-send/);
  assert.match(bad(["--to", "a@gmail.com,b@gmail.com,c@gmail.com,d@gmail.com", "--i-own-these-mailboxes", "--confirm-send"]), new RegExp(`${MAX_SEED_ADDRESSES}`));
  assert.match(bad(["--to", "not-an-address", "--i-own-these-mailboxes", "--confirm-send"]), /not a valid/); assert.match(bad(["--to", "a@gmail.com", "--i-own-these-mailboxes", "--confirm-send", "--variants", "campaign,evil"]), /Unknown variant/);
  assert.match(bad(["--wat"]), /Unknown option/); assert.match(bad(["positional"]), /Unexpected argument/);
  const an = parseDeliverabilityArgs(["--analyze", "r.txt", "--placement", "spam"]); assert.deepEqual(an.ok && an.mode === "analyze" && [an.file, an.placement], ["r.txt", "spam"]);
  assert.match(bad(["--analyze", "r.txt", "--placement", "nope"]), /--placement must be/);
});

test("ensureHtmlDocument: a fragment becomes a standards document (content untouched); a complete document is returned byte for byte; the title is escaped", () => {
  const frag = '<p>Hi</p><p><a href="https://shop.example.com/x?a=1&amp;b=2">Go</a></p><img src="https://shop.example.com/t/o/abc" width="1" height="1" alt="">';
  const out = ensureHtmlDocument(frag, 'Sale <b>"now"</b> & more');
  assert.match(out, /^<!DOCTYPE html>\n<html lang="en">/); assert.ok(out.includes('<meta charset="utf-8">') && out.includes("<body>\n" + frag + "\n</body>"), "content is inside the body, untouched");
  assert.ok(out.includes("<title>Sale &#60;b&#62;&#34;now&#34;&#60;/b&#62; &#38; more</title>"));
  const doc = '<!DOCTYPE html><html lang="en"><head></head><body><p>x</p></body></html>';
  assert.equal(ensureHtmlDocument(doc, "s"), doc); assert.equal(ensureHtmlDocument("<html><body>x</body></html>", "s"), "<html><body>x</body></html>");
  assert.equal(ensureHtmlDocument(ensureHtmlDocument(frag, "s"), "s"), ensureHtmlDocument(frag, "s"), "idempotent");
  assert.equal(ensureHtmlDocument("", "s"), ""); assert.equal(ensureHtmlDocument("   ", "s"), "   ");
  assert.ok(!ensureHtmlDocument(frag, "line1\r\nBcc: evil@x.test").includes("\r"), "no control characters reach the title");
});
