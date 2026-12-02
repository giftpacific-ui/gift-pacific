/**
 * P16A: standards-compliant HTML for marketing / recovery e-mail. PURE: no database, no network.
 *
 * Google's sender guidelines ask that HTML messages be formatted according to HTML standards. The designer produces complete documents, but the P13/P14 recovery
 * e-mails and any hand-written (non-designer) campaign template are sent as bare fragments (`<p>..</p>`): no doctype, no <html>, no charset, no title.
 * `ensureHtmlDocument` wraps ONLY such a fragment. A message that already is a document (it has a doctype or an <html> element) is returned byte for byte.
 *
 * It adds structure only: the body content, every link (unsubscribe, recovery, tracking), the UTM query and the open pixel are untouched, and nothing is removed.
 * Call it AFTER tracking (so the pixel, which tracking appends to a fragment, ends up inside <body>).
 */
const HAS_DOCUMENT = /<!doctype\s|<html[\s>]/i;
const esc = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A single printable line for <title> (the subject is already validated as one line; this is defence in depth). */
const titleOf = (subject: string) => esc(subject.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 200));

export function ensureHtmlDocument(html: string, subject: string): string {
  if (typeof html !== "string" || html.trim() === "" || HAS_DOCUMENT.test(html)) return html;
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${titleOf(subject)}</title>\n</head>\n<body>\n${html}\n</body>\n</html>`;
}
