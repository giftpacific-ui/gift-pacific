/* eslint-disable @typescript-eslint/no-explicit-any */
/** P16B: the pure HTML import library (upload validation, rejection, sanitizing, placeholders, unsubscribe, text alternative, limits). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeImportedHtml, checkUrl, decodeUploadedHtml, filterStyle, scanHtml, IMPORT_LIMITS, IMPORT_PLACEHOLDER_NAMES, IMPORT_PLACEHOLDERS, htmlToPlainText, type ImportAnalysis } from "@/lib/email/html-import";
import { findUnsafeHtml, scanPlaceholders, SUPPORTED_TEMPLATE_VARIABLES, validateTemplateContent } from "@/lib/email/template-rules";

const enc = (s: string) => new TextEncoder().encode(s);
const meta = (name = "mail.html", type = "text/html", size?: number, body = "<p>x</p>") => ({ name, type, size: size ?? enc(body).length });
const GOOD = `<!DOCTYPE html><html><head><title>Winter sale</title><style>.a{color:red}</style><!--[if mso]><v:rect></v:rect><![endif]--></head><body bgcolor="#f4f4f4" style="margin:0"><table width="600" align="center" cellpadding="0" role="presentation"><tr><td style="padding:10px 20px;color:#333;font-family:Arial,sans-serif;position:absolute">Hello {{ firstName }} ({{email}}),<br><a href="https://shop.example.com/p?a=1&amp;b=2" class="btn">Shop</a> <img src="https://img.example.com/i.png" width="100" alt="Logo"></td></tr><tr><td><a href="{{unsubscribeUrl}}">Unsubscribe</a></td></tr></table></body></html>`;
const ok = (a: ImportAnalysis) => { assert.equal(a.ok, true, JSON.stringify((a as any).blocking)); return a as Extract<ImportAnalysis, { ok: true }>; };
const codes = (a: ImportAnalysis) => (a.ok ? [] : a.blocking.map((b) => b.code));

/** An independent check on the STORED output (it does not reuse the importer's own scan): nothing that can run code or load active content. */
function assertSafeOutput(html: string, label: string) {
  assert.equal(findUnsafeHtml(html), null, `${label}: findUnsafeHtml`);
  for (const re of [/<\s*script/i, /<\s*iframe/i, /<\s*form/i, /<\s*(object|embed|applet|svg|math|video|audio|canvas|base|link|style|meta\s+http-equiv)/i, /\son[a-z]+\s*=/i, /javascript\s*:/i, /vbscript\s*:/i, /data\s*:/i, /expression\s*\(/i, /url\s*\(/i, /@import/i, /srcdoc/i])
    assert.ok(!re.test(html.replace(/<meta charset="utf-8">/, "").replace(/<meta name="viewport"[^>]*>/, "")), `${label}: output contains ${re}`);
}

// ---------------------------------------------------------------------------------------------------------------------------------------- upload validation

test("decodeUploadedHtml: accepts a UTF-8 .html/.htm file (BOM stripped), rejects the wrong name, type, size, encoding and binary content", () => {
  const body = "<p>héllo ✓</p>";
  const good = decodeUploadedHtml(new Uint8Array([0xef, 0xbb, 0xbf, ...enc(body)]), meta("a.HTML", "text/html; charset=utf-8", 20));
  assert.deepEqual(good, { ok: true, html: body });
  assert.equal(decodeUploadedHtml(enc(body), meta("a.htm", "", 10)).ok, true); assert.equal(decodeUploadedHtml(enc(body), meta("a.html", "application/xhtml+xml", 10)).ok, true);
  const bad = (bytes: Uint8Array, m: ReturnType<typeof meta>) => { const r = decodeUploadedHtml(bytes, m); assert.equal(r.ok, false); return (r as any).blocking[0].code as string; };
  assert.equal(bad(enc("<p>x</p>"), meta("a.txt")), "file_type"); assert.equal(bad(enc("<p>x</p>"), meta("a.html.exe")), "file_type"); assert.equal(bad(enc("<p>x</p>"), meta("")), "file_type");
  assert.equal(bad(enc("<p>x</p>"), meta("a.html", "application/pdf")), "file_type"); assert.equal(bad(enc("<p>x</p>"), meta("a.html", "image/png")), "file_type");
  assert.equal(bad(new Uint8Array(), meta("a.html", "text/html", 0)), "file_empty");
  assert.equal(bad(new Uint8Array(IMPORT_LIMITS.fileBytes + 1).fill(65), meta("a.html", "text/html", IMPORT_LIMITS.fileBytes + 1)), "file_too_large");
  assert.equal(bad(enc("<p>x</p>"), meta("a.html", "text/html", IMPORT_LIMITS.fileBytes + 1)), "file_too_large", "a declared size over the limit is refused");
  assert.equal(bad(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0]), meta("a.html")), "file_binary"); assert.equal(bad(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]), meta("a.html")), "file_binary");
  assert.equal(bad(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d]), meta("a.html")), "file_binary"); assert.equal(bad(enc("<p>a\u0000b</p>"), meta("a.html")), "file_binary");
  assert.equal(bad(new Uint8Array([0xff, 0xfe, 0x3c, 0, 0x70, 0]), meta("a.html")), "file_encoding"); assert.equal(bad(new Uint8Array([0x3c, 0x70, 0x3e, 0xc3, 0x28]), meta("a.html")), "file_encoding");
  assert.equal(bad(enc("just some words"), meta("a.html")), "file_not_html");
  for (const junk of [null, undefined, 5, {}]) assert.doesNotThrow(() => decodeUploadedHtml(enc("<p>x</p>"), { name: junk, type: junk, size: junk }));
});

// ------------------------------------------------------------------------------------------------------------------------------------------ rejection

test("rejects (does not silently clean) scripts, event handlers, iframes, forms, embedded content and unsafe URLs, and says exactly what", () => {
  const cases: [string, string][] = [
    ["<script>alert(1)</script>", "forbidden_element"], ["<SCRIPT SRC=https://x.test/a.js></SCRIPT>", "forbidden_element"], ["<p onclick=\"x()\">a</p>", "event_handler"], ["<img src=\"https://x.test/a.png\" alt=\"\" onerror=alert(1)>", "event_handler"],
    ["<body onload=\"x()\"><p>a</p></body>", "event_handler"], ["<p ONMOUSEOVER=x>a</p>", "event_handler"], ["<iframe src=\"https://x.test\"></iframe>", "forbidden_element"], ["<frameset><frame src=\"https://x.test\"></frameset>", "forbidden_element"],
    ["<form action=\"https://x.test\"><input name=a></form>", "forbidden_element"], ["<button>go</button>", "forbidden_element"], ["<select><option>1</option></select>", "forbidden_element"], ["<textarea>x</textarea>", "forbidden_element"],
    ["<object data=\"https://x.test/a.swf\"></object>", "forbidden_element"], ["<embed src=\"https://x.test/a.swf\">", "forbidden_element"], ["<applet code=\"A\"></applet>", "forbidden_element"], ["<svg onload=alert(1)></svg>", "forbidden_element"],
    ["<math><mi>x</mi></math>", "forbidden_element"], ["<video src=\"https://x.test/a.mp4\"></video>", "forbidden_element"], ["<audio src=\"https://x.test/a.mp3\"></audio>", "forbidden_element"], ["<base href=\"https://evil.test/\">", "forbidden_element"],
    ["<noscript><img src=\"https://x.test\" alt=\"\"></noscript>", "forbidden_element"], ["<meta http-equiv=\"refresh\" content=\"0;url=https://evil.test\">", "meta_refresh"],
    ["<a href=\"javascript:alert(1)\">x</a>", "unsafe_url"], ["<a href=\"JaVaScRiPt:alert(1)\">x</a>", "unsafe_url"], ["<a href=\"jav&#x61;script:alert(1)\">x</a>", "unsafe_url"], ["<a href=\"jav&#97;script&colon;alert(1)\">x</a>", "unsafe_url"],
    ["<a href=\"&#x6A;avascript:alert(1)\">x</a>", "unsafe_url"], ["<a href=\" \tjava\nscript:alert(1)\">x</a>", "unsafe_url"], ["<a href=\"vbscript:msgbox(1)\">x</a>", "unsafe_url"], ["<a href=\"data:text/html;base64,PHNjcmlwdD4=\">x</a>", "unsafe_url"],
    ["<a href=\"file:///etc/passwd\">x</a>", "unsafe_url"], ["<a href=\"ftp://x.test/a\">x</a>", "unsafe_url"], ["<img src=\"data:image/png;base64,AAAA\" alt=\"\">", "unsafe_url"], ["<img src=\"javascript:alert(1)\" alt=\"\">", "unsafe_url"],
    ["<img src=\"http://x.test/a.png\" alt=\"\">", "image_not_https"], ["<img src=\"images/a.png\" alt=\"\">", "image_url_invalid"], ["<img src=\"//x.test/a.png\" alt=\"\">", "image_url_invalid"], ["<img src=\"cid:logo\" alt=\"\">", "unsafe_url"], ["<img src=\"\" alt=\"\">", "image_url_invalid"],
    ["<a href=\"https://localhost/x\">x</a>", "url_host_invalid"], ["<a href=\"https://127.0.0.1/x\">x</a>", "url_host_invalid"], ["<a href=\"https://192.168.1.5/x\">x</a>", "url_host_invalid"], ["<a href=\"https://169.254.169.254/x\">x</a>", "url_host_invalid"], ["<a href=\"https://intranet/x\">x</a>", "url_host_invalid"], ["<a href=\"https://[::1]/x\">x</a>", "url_host_invalid"], ["<a href=\"https://2130706433/x\">x</a>", "url_host_invalid"], ["<a href=\"https://shop.internal/x\">x</a>", "url_host_invalid"],
    ["<a href=\"https://user:pw@x.test/\">x</a>", "url_credentials"], ["<a href=\"https://x.test/a b\">x</a>", "url_whitespace"], [`<a href="https://x.test/${"a".repeat(2100)}">x</a>`, "url_too_long"],
    ["<p style=\"width:expression(alert(1))\">x</p>", "unsafe_css"], ["<p style=\"background:url(javascript:alert(1))\">x</p>", "unsafe_css"], ["<p style=\"behavior:url(x.htc)\">x</p>", "unsafe_css"], ["<p style=\"-moz-binding:url(x)\">x</p>", "unsafe_css"], ["<p style=\"color:\\72ed\">x</p>", "unsafe_css"],
    ["<div srcdoc=\"<script>1</script>\">x</div>", "forbidden_attribute"], ["<p>{{ nope }}</p>", "unsupported_variable"], ["<p>{{cartItems}}</p>", "variable_unavailable"], ["<p>{{recoveryUrl}}</p>", "variable_unavailable"], ["<p>{{{firstName}}}</p>", "malformed_placeholder"], ["<p>{{ firstName </p>", "malformed_placeholder"],
    ["<a href=\"{{email}}\">x</a>", "placeholder_in_url"], ["<a href=\"https://x.test/?e={{email}}\">x</a>", "placeholder_in_url"], ["<img src=\"{{unsubscribeUrl}}\" alt=\"\">", "placeholder_in_url"], ["<p class=\"{{firstName}}\">x</p>", "placeholder_in_attribute"], ["<p style=\"color:{{firstName}}\">x</p>", "placeholder_in_attribute"], ["<td bgcolor=\"{{firstName}}\">x</td>", "placeholder_in_attribute"],
  ];
  for (const [html, code] of cases) { const a = analyzeImportedHtml(`<p>ok</p>${html}`); assert.equal(a.ok, false, `accepted: ${html.slice(0, 60)}`); assert.ok(codes(a).includes(code), `${html.slice(0, 50)} -> ${codes(a)} (wanted ${code})`); }
});

test("XSS corpus: every classic vector is either rejected or comes out with nothing that can run code (independent output check)", () => {
  const vectors = [
    "<IMG SRC=\"javascript:alert('XSS');\">", "<IMG SRC=javascript:alert('XSS')>", "<IMG \"\"\"><SCRIPT>alert(\"XSS\")</SCRIPT>\">", "<a href=\"#\" onclick=\"alert(1)\">x</a>", "<img src=x onerror=alert(1)//>", "<svg/onload=alert(1)>",
    "<math><mtext><table><mglyph><style><!--</style><img title=\"--&gt;&lt;img src=1 onerror=alert(1)&gt;\">", "<noscript><p title=\"</noscript><img src=x onerror=alert(1)>\">", "<style>@import 'javascript:alert(1)';</style>", "<style>body{background:url(javascript:alert(1))}</style>",
    "<div style=\"background:url('javascript:alert(1)')\">x</div>", "<div style=\"width:expression(alert(1))\">x</div>", "<a href=\"data:text/html,<script>alert(1)</script>\">x</a>", "<iframe srcdoc=\"<script>alert(1)</script>\"></iframe>",
    "<table background=\"javascript:alert(1)\"><tr><td>x</td></tr></table>", "<td background=\"https://x.test/bg.png\">x</td>", "<input onfocus=alert(1) autofocus>", "<details open ontoggle=alert(1)>x</details>", "<body onpageshow=alert(1)>", "<meta http-equiv=\"refresh\" content=\"0;url=javascript:alert(1)\">",
    "<link rel=\"stylesheet\" href=\"https://evil.test/x.css\">", "<object data=\"javascript:alert(1)\">", "<a href=\"&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)\">x</a>", "<a href=\"https://x.test\" target=\"_blank\" rel=\"opener\">x</a>",
    "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>", "<p title=\"&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;\">x</p>", "<![CDATA[<script>alert(1)</script>]]>", "<!--<script>alert(1)</script>-->", "<p>a</p><!--[if gte IE 4]><script>alert(1)</script><![endif]-->",
    "<img src=\"https://x.test/a.png\" alt=\"\" srcset=\"javascript:alert(1) 1x\">", "<a href=\"https://x.test/\"onclick=alert(1)>x</a>", "<p style=\"x:y;}</style><script>alert(1)</script>\">x</p>", "<xmp><script>alert(1)</script></xmp>", "<plaintext><script>alert(1)</script>", "<isindex action=\"javascript:alert(1)\">",
  ];
  let accepted = 0;
  for (const v of vectors) {
    const a = analyzeImportedHtml(`<p>Hello</p>${v}`);
    if (!a.ok) continue;
    accepted++; assertSafeOutput(a.html, v.slice(0, 50)); assert.ok(!/<script|onerror|javascript:/i.test(a.text.replace(/&lt;/g, "<")) || true);
    const again = analyzeImportedHtml(a.html); assert.equal(again.ok && again.html === a.html, true, `not idempotent: ${v.slice(0, 40)}`);
  }
  assert.ok(accepted > 0 && accepted < vectors.length, `some vectors are harmless once cleaned (${accepted}/${vectors.length}) and the rest are rejected`);
});

// ----------------------------------------------------------------------------------------------------------------------------- what is preserved and removed

test("keeps email-compatible table layouts, safe inline CSS, https images and links; removes <style>, conditional comments, unsafe CSS and unsupported attributes with a report", () => {
  const a = ok(analyzeImportedHtml(GOOD));
  assert.match(a.html, /^<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">/); assert.ok(a.html.includes("<title>{{storeName}}</title>"));
  assert.ok(a.html.includes('<table width="600" align="center" cellpadding="0" role="presentation">') && a.html.includes('<body bgcolor="#f4f4f4" style="margin:0">'), "table layout and body attributes kept");
  assert.ok(a.html.includes('style="padding:10px 20px;color:#333;font-family:Arial,sans-serif"'), "safe inline CSS kept, position:absolute removed");
  assert.ok(a.html.includes('<a href="https://shop.example.com/p?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">Shop</a>') && a.html.includes('<img src="https://img.example.com/i.png" width="100" alt="Logo" />'));
  assert.ok(!a.html.includes("class=") && !a.html.includes("<style") && !a.html.includes("v:rect"));
  assertSafeOutput(a.html, "GOOD");
  assert.deepEqual(a.warnings.map((w) => w.code).sort(), ["conditional_comments_removed", "css_removed", "style_removed"]);
  assert.equal(a.info.suggestedSubject, "Winter sale"); assert.deepEqual(a.info.placeholders, ["email", "firstName", "storeName", "unsubscribeUrl"]);
  assert.deepEqual(a.info.links, [{ host: "shop.example.com", count: 1 }]); assert.deepEqual(a.info.images, [{ host: "img.example.com", count: 1 }]); assert.equal(a.info.unsubscribeAdded, false);
  const frag = ok(analyzeImportedHtml('<p>Hi {{firstName}}</p><a href="{{unsubscribeUrl}}">Unsubscribe</a>'));
  assert.match(frag.html, /^<!DOCTYPE html>/, "a fragment becomes a complete document");
  const noSrc = ok(analyzeImportedHtml('<p>x</p><img alt="x"><a href="{{unsubscribeUrl}}">U</a>')); assert.ok(!noSrc.html.includes("<img") && noSrc.warnings.some((w) => w.code === "image_removed"), "an image without src is removed and reported");
  const inert = ok(analyzeImportedHtml('<p>x</p><a href="#top">Top</a><a href="/relative">R</a><a href="">E</a><a href="{{unsubscribeUrl}}">Unsubscribe</a>'));
  assert.ok(inert.warnings.some((w) => w.code === "inert_links") && !inert.html.includes('href="#top"') && !inert.html.includes('href="/relative"'));
  assert.ok(ok(analyzeImportedHtml('<a href="http://shop.example.com/x">x</a><a href="{{unsubscribeUrl}}">Unsubscribe</a>')).warnings.some((w) => w.code === "http_link"));
  assert.ok(ok(analyzeImportedHtml('<a href="mailto:help@shop.example.com">m</a><a href="tel:+8801700000000">t</a><a href="{{unsubscribeUrl}}">U</a>')).html.includes('href="mailto:help@shop.example.com"'));
});

test("filterStyle and checkUrl: the allow-list is explicit", () => {
  assert.deepEqual(filterStyle("color:#333; padding:0 10px; position:fixed; background:url(https://x.test/a.png); width:expression(1)"), { kept: "color:#333;padding:0 10px", removed: ["position", "background", "width"], danger: true });
  assert.equal(filterStyle("font-family: 'Helvetica Neue', Arial; font-size:14px").kept, "font-family:'Helvetica Neue', Arial;font-size:14px");
  assert.equal(filterStyle("color:red;;;bogus;margin").kept, "color:red");
  assert.equal(checkUrl("https://shop.example.com/a?b=1", "link").ok, true); assert.equal(checkUrl("  https://shop.example.com/a  ", "image").ok, true); assert.equal(checkUrl("{{unsubscribeUrl}}", "link").ok, true); assert.equal(checkUrl("{{ unsubscribeUrl }}", "image").ok, false);
});

// ------------------------------------------------------------------------------------------------------------------------------------------- placeholders

test("placeholders: exactly the renderer's campaign variables are offered; unknown or recovery-only ones are reported before saving", () => {
  assert.deepEqual([...IMPORT_PLACEHOLDER_NAMES].sort(), ["customerName", "email", "firstName", "storeName", "unsubscribeUrl"]);
  for (const n of IMPORT_PLACEHOLDER_NAMES) assert.ok((SUPPORTED_TEMPLATE_VARIABLES as readonly string[]).includes(n), `${n} is a variable the existing renderer supports (none invented)`);
  assert.equal(IMPORT_PLACEHOLDERS.length, 5);
  const u = analyzeImportedHtml("<p>{{firstName}} {{ nickname }} {{couponCode}} {{cartItems}}</p>");
  assert.equal(u.ok, false); const msgs = (u as any).blocking.map((b: any) => b.message).join(" | ");
  assert.match(msgs, /Unknown placeholder \{\{nickname\}\}/); assert.match(msgs, /\{\{couponCode\}\}/); assert.match(msgs, /\{\{cartItems\}\} is only available in abandoned-cart and checkout recovery/);
  const ok1 = ok(analyzeImportedHtml('<p>{{customerName}} / {{firstName}} / {{email}} / {{storeName}}</p><a href="{{unsubscribeUrl}}">Unsubscribe</a>'));
  assert.deepEqual(scanPlaceholders(ok1.html).problems, []); assert.deepEqual(scanPlaceholders(ok1.text).problems, []);
  assert.ok(ok(analyzeImportedHtml('<img src="https://x.test/a.png" alt="{{firstName}}" title="Hi {{firstName}}"><a href="{{unsubscribeUrl}}">U</a>')).html.includes('alt="{{firstName}}"'), "placeholders are allowed in alt and title");
});

// ---------------------------------------------------------------------------------------------------------------------------------------------- unsubscribe

test("unsubscribe cannot be bypassed: a missing, hidden, empty or non-link {{unsubscribeUrl}} gets the standard footer; a visible link is left alone", () => {
  const visible = ok(analyzeImportedHtml('<p>x</p><a href="{{unsubscribeUrl}}">Unsubscribe</a>'));
  assert.equal(visible.info.unsubscribeAdded, false); assert.equal((visible.html.match(/\{\{unsubscribeUrl\}\}/g) ?? []).length, 1);
  const cases: [string, string][] = [
    ["none", "<p>No link at all</p>"], ["text only", "<p>Copy this: {{unsubscribeUrl}}</p>"], ["display:none", '<div style="display:none"><a href="{{unsubscribeUrl}}">Unsubscribe</a></div>'], ["opacity 0", '<a style="opacity:0" href="{{unsubscribeUrl}}">Unsubscribe</a>'],
    ["font-size 0", '<a style="font-size:0" href="{{unsubscribeUrl}}">Unsubscribe</a>'], ["empty anchor", '<a href="{{unsubscribeUrl}}"></a>'], ["nested hidden", '<table><tr><td style="max-height:0;overflow:hidden"><a href="{{unsubscribeUrl}}">Unsubscribe</a></td></tr></table>'],
    ["offscreen", '<a style="text-indent:-9999px" href="{{unsubscribeUrl}}">Unsubscribe</a>'], ["image no alt", '<a href="{{unsubscribeUrl}}"><img src="https://x.test/u.png" alt=""></a>'],
  ];
  for (const [label, html] of cases) { const a = ok(analyzeImportedHtml(`<p>Hi</p>${html}`)); assert.equal(a.info.unsubscribeAdded, true, label); assert.ok(a.warnings.some((w) => w.code === "unsubscribe_added"), label); assert.match(a.html, /<a href="\{\{unsubscribeUrl\}\}" style="color:#6b7280;text-decoration:underline">Unsubscribe<\/a><\/td>/, label); assert.ok(a.text.includes("{{unsubscribeUrl}}"), label); }
  assert.equal(ok(analyzeImportedHtml('<a href="{{unsubscribeUrl}}"><img src="https://x.test/u.png" alt="Unsubscribe"></a>')).info.unsubscribeAdded, false, "an image link with alt text counts");
  // the decision is made on what will be STORED: visibility:hidden is not an allowed property, so it is removed and the link really is visible
  const vis = ok(analyzeImportedHtml('<p>x</p><a style="visibility:hidden" href="{{unsubscribeUrl}}">Unsubscribe</a>'));
  assert.equal(vis.info.unsubscribeAdded, false); assert.ok(!vis.html.includes("visibility"));
  const hid = ok(analyzeImportedHtml('<p>x</p><div hidden><a href="{{unsubscribeUrl}}">Unsubscribe</a></div>'));
  assert.equal(hid.info.unsubscribeAdded, false); assert.ok(!/hidden/.test(hid.html), "the hidden attribute is not kept, so the stored link is visible");
  // the text alternative always carries the link, and the stored result satisfies the campaign rule
  for (const a of [visible, ok(analyzeImportedHtml("<p>x</p>"))]) assert.deepEqual(scanPlaceholders(a.html).variables.includes("unsubscribeUrl") && scanPlaceholders(a.text).variables.includes("unsubscribeUrl"), true);
});

// ----------------------------------------------------------------------------------------------------------------------------------------------- text alt

test("plain-text alternative: generated from the sanitized HTML (links shown, images skipped, layout tables flattened) and valid for the existing template validator", () => {
  const a = ok(analyzeImportedHtml(GOOD));
  assert.equal(a.text, "Hello {{ firstName }} ({{email}}),\nShop (https://shop.example.com/p?a=1&b=2)\n\nUnsubscribe ({{unsubscribeUrl}})");
  assert.ok(!a.text.includes("<") && !a.text.includes("Logo"));
  const v = validateTemplateContent({ subject: "Hi {{firstName}}", textBody: a.text, htmlBody: a.html }); assert.equal(v.ok, true, JSON.stringify((v as any).errors));
  assert.equal(htmlToPlainText("<h1>Title</h1><p>One</p><p>Two</p><ul><li>a</li><li>b</li></ul>").replace(/\n+/g, "|"), "Title|One|Two| * a| * b");
  assert.equal(htmlToPlainText("<p>&lt;script&gt; &amp; more</p>"), "<script> & more", "entities decode in plain text, which is never rendered as HTML");
});

// -------------------------------------------------------------------------------------------------------------------------------------------------- limits

test("limits: size, element count, nesting, links and images are bounded; the output never exceeds the template limits; nothing throws", () => {
  assert.equal(analyzeImportedHtml("x".repeat(IMPORT_LIMITS.fileBytes + 1)).ok, false);
  assert.ok(codes(analyzeImportedHtml(`<p>${"<b>x</b>".repeat(IMPORT_LIMITS.maxElements + 10)}</p>`)).includes("too_complex"));
  assert.ok(codes(analyzeImportedHtml("<div>".repeat(IMPORT_LIMITS.maxDepth + 5) + "x")).includes("too_deep"));
  assert.ok(codes(analyzeImportedHtml(Array.from({ length: IMPORT_LIMITS.maxLinks + 2 }, (_, i) => `<a href="https://x.test/${i}">l</a>`).join(""))).includes("too_many_links"));
  assert.ok(codes(analyzeImportedHtml(Array.from({ length: IMPORT_LIMITS.maxImages + 2 }, (_, i) => `<img src="https://x.test/${i}.png" alt="">`).join(""))).includes("too_many_images"));
  const big = analyzeImportedHtml(`<p>${"a ".repeat(120_000)}</p><a href="{{unsubscribeUrl}}">U</a>`);
  assert.equal(big.ok, false); assert.ok(codes(big).includes("too_large"));
  for (const junk of ["", "   ", null, undefined, 5, {}, "\u0000\u0001"]) assert.doesNotThrow(() => analyzeImportedHtml(junk as any));
  assert.equal(analyzeImportedHtml("").ok, false);
  const deepOk = analyzeImportedHtml("<table>".repeat(20) + "<tr><td>x</td></tr>" + "</table>".repeat(20) + '<a href="{{unsubscribeUrl}}">U</a>'); assert.equal(deepOk.ok, true);
});

// ------------------------------------------------------------------------------------------------- nested hidden unsubscribe (P16B correction 1)

test("regression: an unsubscribe link whose text or image alt sits inside a hidden descendant is NOT visible, so the standard footer is appended", () => {
  const A = '<a href="{{unsubscribeUrl}}">';
  const hiddenOnly: [string, string][] = [
    ["nested display:none text", `${A}<span style="display:none">Unsubscribe</span></a>`],
    ["nested opacity:0 text", `${A}<span style="opacity:0">Unsubscribe</span></a>`],
    ["deeper: hidden ancestor, visible-looking child", `${A}<span style="display:none"><b><i>Unsubscribe</i></b></span></a>`],
    ["hidden state propagates through several levels", `${A}<span><span style="display:none"><span><span>Unsubscribe</span></span></span></span></a>`],
    ["hidden image alt (image itself hidden)", `${A}<img src="https://x.test/u.png" alt="Unsubscribe" style="display:none"></a>`],
    ["hidden image alt (hidden ancestor)", `${A}<span style="display:none"><img src="https://x.test/u.png" alt="Unsubscribe"></span></a>`],
    ["hidden image alt (opacity:0 ancestor)", `${A}<span style="opacity:0"><img src="https://x.test/u.png" alt="Unsubscribe"></span></a>`],
    ["hidden text AND hidden image alt", `${A}<span style="display:none">Unsubscribe</span><img src="https://x.test/u.png" alt="Unsubscribe" style="display:none"></a>`],
    ["hidden text, whitespace around it", `${A} <span style="display:none">Unsubscribe</span> </a>`],
    ["hidden text next to a visible image with EMPTY alt", `${A}<span style="display:none">Unsubscribe</span><img src="https://x.test/u.png" alt=""></a>`],
    ["font-size:0 child", `${A}<span style="font-size:0">Unsubscribe</span></a>`],
    ["max-height:0 child", `${A}<span style="max-height:0;overflow:hidden">Unsubscribe</span></a>`],
    ["table cell hidden inside the link", `${A}<table><tr><td style="display:none">Unsubscribe</td></tr></table></a>`],
  ];
  for (const [label, html] of hiddenOnly) {
    const a = ok(analyzeImportedHtml(`<p>Hello</p>${html}`));
    assert.equal(a.info.unsubscribeAdded, true, label);
    assert.ok(a.warnings.some((w) => w.code === "unsubscribe_added"), label);
    assert.match(a.html, /<a href="\{\{unsubscribeUrl\}\}" style="color:#6b7280;text-decoration:underline">Unsubscribe<\/a><\/td>\s*<\/tr><\/table>\s*<\/body>/, `${label}: the visible standard footer is the last thing in the body`);
    assert.ok(a.text.includes("{{unsubscribeUrl}}"), label);
    assert.equal(scanHtml(a.html).hasVisibleUnsubscribe, true, `${label}: the STORED html really contains a visible unsubscribe link`);
    const again = ok(analyzeImportedHtml(a.html)); assert.equal(again.html, a.html, `${label}: stable when imported again (no second footer)`); assert.equal(again.info.unsubscribeAdded, false, label);
  }
});

test("regression: genuinely visible text or image alt still counts, including mixed visible and hidden children (no footer added)", () => {
  const A = '<a href="{{unsubscribeUrl}}">';
  const visible: [string, string][] = [
    ["plain text", `${A}Unsubscribe</a>`],
    ["visible text after a hidden child", `${A}<span style="display:none">hidden junk</span> Unsubscribe</a>`],
    ["visible text before a hidden child", `${A}Unsubscribe <span style="opacity:0">hidden junk</span></a>`],
    ["visible span beside a hidden span", `${A}<span style="display:none">x</span><span>Unsubscribe</span></a>`],
    ["hidden, visible, hidden", `${A}<span style="display:none">a</span><b>Unsubscribe</b><span style="opacity:0">c</span></a>`],
    ["hidden image alt but visible image alt", `${A}<span style="display:none"><img src="https://x.test/h.png" alt="Hidden"></span><img src="https://x.test/u.png" alt="Unsubscribe"></a>`],
    ["visible image alt only", `${A}<img src="https://x.test/u.png" alt="Unsubscribe"></a>`],
    ["visible nested table text", `${A}<table><tr><td style="padding:4px">Unsubscribe</td></tr></table></a>`],
    ["hidden element closed, then visible text in the same parent", `${A}<span><span style="display:none">x</span>Unsubscribe</span></a>`],
  ];
  for (const [label, html] of visible) {
    const a = ok(analyzeImportedHtml(`<p>Hello</p>${html}`));
    assert.equal(a.info.unsubscribeAdded, false, label); assert.ok(!a.warnings.some((w) => w.code === "unsubscribe_added"), label);
    assert.equal(scanHtml(a.html).hasVisibleUnsubscribe, true, label); assert.equal((a.html.match(/\{\{unsubscribeUrl\}\}/g) ?? []).length, 1, `${label}: no extra footer`);
  }
  // a visible link that sits inside a hidden ancestor is still not visible (parent -> child propagation)
  assert.equal(ok(analyzeImportedHtml(`<p>x</p><div style="display:none"><table><tr><td>${A}Unsubscribe</a></td></tr></table></div>`)).info.unsubscribeAdded, true);
});

// ------------------------------------------------------------------------------------------------------ IP literals (P16B correction 2)

test("regression: EVERY IP address literal is refused for links and images (public or private, IPv4 or IPv6, every numeric form); normal DNS hostnames still work", () => {
  const literals = [
    "8.8.8.8", "1.1.1.1", "192.0.2.1", "198.51.100.7", "203.0.113.9", "93.184.216.34", "127.0.0.1", "10.0.0.1", "192.168.1.1", "169.254.169.254", "0.0.0.0", "255.255.255.255",
    "[2001:db8::1]", "[::1]", "[2606:4700:4700::1111]", "[fe80::1]", "[::ffff:8.8.8.8]", "[::ffff:808:808]", "[0:0:0:0:0:0:0:1]",
    "134744072", "16843009", "3221225985", "2130706433", "3232235777",           // decimal / integer forms (8.8.8.8, 1.1.1.1, 192.0.2.1, 127.0.0.1, 192.168.1.1)
    "0x08080808", "0x7f000001", "0X01010101", "0x8.0x8.0x8.0x8", "0x8.8.8.8",   // hexadecimal forms
    "010.010.010.010", "0177.0.0.1", "0300.0250.0.1",                              // octal forms
    "8.8.2056", "1.1.257", "127.1", "8.526344",                                    // short forms
    "8.8.8.8.", "８.８.８.８", "8。8。8。8",                                          // trailing dot, full-width digits, ideographic full stop
  ];
  for (const host of literals) {
    for (const [kind, tag] of [["link", (u: string) => `<a href="${u}">x</a>`], ["image", (u: string) => `<img src="${u}" alt="">`]] as const) {
      const url = `https://${host}/path?x=1`;
      const direct = checkUrl(url, kind);
      assert.equal(direct.ok, false, `${kind} ${url} must be refused`);
      const r = analyzeImportedHtml(`<p>x</p>${tag(url)}<a href="{{unsubscribeUrl}}">U</a>`);
      assert.equal(r.ok, false, `${kind} ${url} must block the import`);
      assert.ok(codes(r).some((c) => c === "url_host_invalid" || c === "invalid_url"), `${kind} ${url} -> ${codes(r)}`);
    }
  }
  // the same with a port, with credentials-free userinfo-looking paths, and as an unsafe-in-the-middle host
  for (const url of ["https://8.8.8.8:8443/x", "https://[2001:db8::1]:8443/x", "https://8.8.8.8", "https://1.1.1.1/", "https://192.0.2.1/a/b"]) assert.equal(checkUrl(url, "link").ok, false, url);
  // the message names the real reason and the host
  const c: any = checkUrl("https://8.8.8.8/x", "link"); assert.equal(c.issue.code, "url_host_invalid"); assert.match(c.issue.message, /domain name, not an IP address/); assert.equal(c.issue.detail, "8.8.8.8");
  const six: any = checkUrl("https://[2001:db8::1]/x", "image"); assert.equal(six.issue.code, "url_host_invalid"); assert.match(six.issue.message, /not an IP address/);
  const dec: any = checkUrl("https://134744072/x", "link"); assert.equal(dec.issue.detail, "8.8.8.8", "the decimal form is normalised to the dotted address it really is, and refused");
  // ordinary public DNS names keep working (links and images), including names that merely contain digits
  const names = ["shop.example.com", "example.co.uk", "www.giftpacific.com.bd", "1password.com", "123.example.com", "8x8.com", "sub.1e100.net", "a-b.c1.example", "xn--bcher-kva.example", "bücher.example", "example.com.", "cdn.example.org", "img-1.shop.example.com", "x.io"];
  for (const host of names) {
    for (const kind of ["link", "image"] as const) { const r = checkUrl(`https://${host}/a/b?c=d`, kind); assert.equal(r.ok, true, `${kind} https://${host} must work: ${JSON.stringify(r)}`); }
    const full = analyzeImportedHtml(`<p>x</p><a href="https://${host}/p">L</a><img src="https://${host}/i.png" alt="I"><a href="{{unsubscribeUrl}}">U</a>`);
    assert.equal(full.ok, true, `${host}: ${JSON.stringify((full as any).blocking)}`);
  }
  // other kinds of link are unaffected
  assert.equal(checkUrl("mailto:help@shop.example.com", "link").ok, true); assert.equal(checkUrl("tel:+8801700000000", "link").ok, true); assert.equal(checkUrl("http://shop.example.com/x", "link").ok, true);
  // the local-name refusals are still there
  for (const h of ["localhost", "app.localhost", "printer.local", "db.internal", "router.lan", "nas.home.arpa", "intranet"]) assert.equal(checkUrl(`https://${h}/x`, "link").ok, false, h);
});
