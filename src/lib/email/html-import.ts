/**
 * P16B: import external HTML as an e-mail template. PURE: no database, no network, no secrets. Server-side only (it is used by the admin import service).
 *
 * Pipeline for an uploaded file:
 *   decodeUploadedHtml   size / extension / type / binary / UTF-8 checks on the raw bytes
 *   scanHtml             a strict parse (htmlparser2, the same parser sanitize-html uses) that REJECTS dangerous content: script, event handlers, iframe, forms, embedded
 *                        content, unsafe URLs, unsafe CSS, placeholders in places they cannot be escaped safely
 *   sanitize-html        a maintained sanitizer with an explicit allow-list (tags, attributes, schemes) is what actually produces the output, so even content the scan
 *                        missed cannot survive
 *   verification         the OUTPUT is scanned again (it must have zero blocking findings, and re-importing it must change nothing)
 *   html-to-text         the plain-text alternative, generated from the sanitized HTML
 *
 * Placeholders are NOT invented here. The only variables are the ones `renderEmailTemplate` fills for a campaign (see template-rules.ts and campaign-dispatch-rules.ts);
 * rendering, escaping and the unsubscribe-URL shape rule stay exactly where they are. `cartItems` and `recoveryUrl` are known to the renderer but only the abandoned-cart
 * and checkout recovery e-mails supply them, so in a campaign they would render empty: an import that uses them is refused.
 *
 * Unsubscribe: a campaign refuses a template without {{unsubscribeUrl}} in both bodies. The import REQUIRES a visible link whose href is exactly {{unsubscribeUrl}}; when
 * the upload has none (or only a hidden one) the standard footer is appended and the report says so. An upload can therefore never remove the unsubscribe link.
 */
import sanitizeHtml from "sanitize-html";
import { convert } from "html-to-text";
import { Parser } from "htmlparser2";
import { scanPlaceholders, TEMPLATE_LIMITS } from "@/lib/email/template-rules";

// ------------------------------------------------------------------------------------------------------------------------------------ public types and limits

export type ImportIssue = { code: string; message: string; detail?: string };

export const IMPORT_LIMITS = { fileBytes: 400_000, maxElements: 5_000, maxDepth: 64, maxLinks: 300, maxImages: 100, maxIssues: 30, subject: 200 } as const;

/** The variables an imported campaign template may use: exactly what the campaign renderer fills (campaign-dispatch-rules.ts: buildCampaignMessage). */
export const IMPORT_PLACEHOLDERS = [
  { name: "firstName", description: "The first word of the recipient's name. Empty if we have no name.", sample: "Sir/Medam" },
  { name: "customerName", description: "The recipient's full name. Empty if we have no name.", sample: "Sir/Medam" },
  { name: "email", description: "The recipient's e-mail address.", sample: "customer@example.com" },
  { name: "storeName", description: "The store name from your store settings.", sample: "Your store" },
  { name: "unsubscribeUrl", description: "The recipient's own unsubscribe link. Use it only as a link target: <a href=\"{{unsubscribeUrl}}\">Unsubscribe</a>.", sample: "(sample link)" },
] as const;
export const IMPORT_PLACEHOLDER_NAMES: readonly string[] = IMPORT_PLACEHOLDERS.map((p) => p.name);
const RECOVERY_ONLY = new Set(["cartItems", "recoveryUrl"]);

export type ImportInfo = {
  placeholders: string[];
  links: { host: string; count: number }[]; linkCount: number;
  images: { host: string; count: number }[]; imageCount: number;
  elements: number; unsubscribeAdded: boolean; suggestedSubject: string | null; htmlChars: number; textChars: number;
};
export type ImportAnalysis =
  | { ok: false; blocking: ImportIssue[]; warnings: ImportIssue[] }
  | { ok: true; html: string; text: string; warnings: ImportIssue[]; info: ImportInfo };

// ---------------------------------------------------------------------------------------------------------------------------------------- upload decoding

const ALLOWED_TYPES = new Set(["", "text/html", "application/xhtml+xml"]);
const MAGIC: [string, number[]][] = [["a ZIP archive", [0x50, 0x4b, 0x03, 0x04]], ["a PDF", [0x25, 0x50, 0x44, 0x46]], ["a PNG image", [0x89, 0x50, 0x4e, 0x47]], ["a JPEG image", [0xff, 0xd8, 0xff]], ["a GIF image", [0x47, 0x49, 0x46, 0x38]], ["a gzip archive", [0x1f, 0x8b]], ["an executable", [0x4d, 0x5a]], ["an executable", [0x7f, 0x45, 0x4c, 0x46]]];
const issue = (code: string, message: string, detail?: string): ImportIssue => ({ code, message, ...(detail ? { detail } : {}) });

/** Checks the raw file (name, declared type, size, content) and returns its text. Never throws. */
export function decodeUploadedHtml(bytes: Uint8Array, meta: { name: unknown; type: unknown; size: unknown }): { ok: true; html: string } | { ok: false; blocking: ImportIssue[] } {
  const fail = (code: string, message: string) => ({ ok: false as const, blocking: [issue(code, message)] });
  const name = typeof meta.name === "string" ? meta.name : "";
  if (!name || name.length > 255 || !/\.html?$/i.test(name)) return fail("file_type", "Upload a file whose name ends in .html or .htm.");
  const type = typeof meta.type === "string" ? meta.type.split(";")[0].trim().toLowerCase() : "";
  if (!ALLOWED_TYPES.has(type)) return fail("file_type", `The file type "${type.slice(0, 60)}" is not accepted. Upload an HTML file.`);
  const declared = typeof meta.size === "number" && Number.isFinite(meta.size) ? meta.size : bytes.length;
  if (declared <= 0 || bytes.length === 0) return fail("file_empty", "The file is empty.");
  if (declared > IMPORT_LIMITS.fileBytes || bytes.length > IMPORT_LIMITS.fileBytes) return fail("file_too_large", `The file is larger than ${Math.round(IMPORT_LIMITS.fileBytes / 1000)} KB. Remove embedded images or unused markup and try again.`);
  for (const [label, sig] of MAGIC) if (sig.every((b, i) => bytes[i] === b)) return fail("file_binary", `This looks like ${label}, not an HTML file.`);
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) return fail("file_encoding", "The file is UTF-16 encoded. Save it as UTF-8 and upload it again.");
  if (bytes.includes(0)) return fail("file_binary", "The file contains binary data and is not a text HTML file.");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes); } catch { return fail("file_encoding", "The file is not valid UTF-8. Save it as UTF-8 and upload it again."); }
  text = text.replace(/^\uFEFF/, "");
  if (!/<\s*[a-z!]/i.test(text)) return fail("file_not_html", "The file does not contain any HTML markup.");
  return { ok: true, html: text };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------- URLs

type UrlKind = "link" | "image";
type UrlCheck = { ok: true; inert?: boolean; unsubscribe?: boolean; host?: string; http?: boolean } | { ok: false; issue: ImportIssue };

const UNSUBSCRIBE_HREF = /^\{\{\s*unsubscribeUrl\s*\}\}$/;
const SQUASH = /[\u0000-\u0020\u007f-\u009f]+/g;
const LINK_SCHEMES = new Set(["https", "http", "mailto", "tel"]);

/**
 * Why a host is refused, or null for an ordinary DNS name. ALL IP address literals are refused (public or private, IPv4 or IPv6): a marketing e-mail should link to a named
 * site, and a literal address hides where a link really goes. `new URL` has already turned decimal (2130706433), hexadecimal (0x7f000001), octal (0177.0.0.1) and short (127.1)
 * forms into dotted IPv4, and wraps IPv6 in brackets; the last-label test also catches anything numeric that is left (no real top-level domain is all digits or 0x-prefixed).
 */
function hostRefusal(host: string): "ip" | "local" | null {
  const h = host.toLowerCase().replace(/\.$/, "");
  const last = h.split(".").pop() ?? "";
  if (h.startsWith("[") || h.includes(":") || /^[0-9.]+$/.test(h) || /^(\d+|0x[0-9a-f]*)$/i.test(last)) return "ip";
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home.arpa") || !h.includes(".")) return "local";
  return null;
}

/** Validates ONE link or image URL. A bare placeholder is allowed only as the exact href {{unsubscribeUrl}}. */
export function checkUrl(raw: string, kind: UrlKind): UrlCheck {
  const value = raw.trim();
  const bad = (code: string, message: string, detail?: string): UrlCheck => ({ ok: false, issue: issue(code, message, detail) });
  if (value === "") return kind === "image" ? bad("image_url_invalid", "An image has an empty src.") : { ok: true, inert: true };
  if (UNSUBSCRIBE_HREF.test(value)) return kind === "link" ? { ok: true, unsubscribe: true } : bad("placeholder_in_url", "A placeholder cannot be an image address.", value.slice(0, 80));
  if (value.includes("{{") || value.includes("}}")) return bad("placeholder_in_url", "Placeholders are not allowed inside web addresses (only a link whose whole address is {{unsubscribeUrl}}).", value.slice(0, 120));
  const squashed = value.replace(SQUASH, "");
  const scheme = /^([a-z][a-z0-9+.\-]*):/i.exec(squashed)?.[1]?.toLowerCase();
  if (!scheme) {
    if (kind === "image") return bad("image_url_invalid", "Images must use a full https:// address (relative paths cannot work in e-mail).", value.slice(0, 120));
    return { ok: true, inert: true }; // relative link, "#", "?x": cannot work in an e-mail; the link is made inert and reported
  }
  if (!LINK_SCHEMES.has(scheme)) return bad("unsafe_url", `The address scheme "${scheme}:" is not allowed.`, value.slice(0, 80));
  if (kind === "image" && scheme !== "https") return bad("image_not_https", scheme === "http" ? "Images must use https://, not http://." : `Images must use https://, not ${scheme}:.`, value.slice(0, 120));
  if (value !== squashed) return bad("url_whitespace", "A web address contains spaces or control characters.", value.slice(0, 120));
  if (scheme === "mailto") return /^mailto:[^\s<>"'{}]{3,254}$/i.test(value) ? { ok: true } : bad("invalid_url", "A mailto: link is malformed.", value.slice(0, 120));
  if (scheme === "tel") return /^tel:[+0-9().\-]{3,30}$/i.test(value) ? { ok: true } : bad("invalid_url", "A tel: link is malformed.", value.slice(0, 120));
  if (value.length > 2048) return bad("url_too_long", "A web address is longer than 2048 characters.", value.slice(0, 80));
  let u: URL;
  try { u = new URL(value); } catch { return bad("invalid_url", "A web address is not valid.", value.slice(0, 120)); }
  if (u.username || u.password) return bad("url_credentials", "Web addresses must not contain a user name or password.", u.host);
  const refusal = hostRefusal(u.hostname);
  if (refusal === "ip") return bad("url_host_invalid", "Web addresses must use a domain name, not an IP address (IPv4, IPv6 and numeric forms such as 2130706433 or 0x7f000001 are not allowed).", u.hostname);
  if (refusal) return bad("url_host_invalid", "Web addresses must point to a public website (not localhost or a private-network name).", u.hostname);
  return { ok: true, host: u.hostname.toLowerCase(), http: scheme === "http" };
}

// -------------------------------------------------------------------------------------------------------------------------------------------------- CSS

const NAMED = "[a-z][a-z0-9-]*";
const SAFE_VALUE = new RegExp(`^(?!.*(?:url|expression|image-set|attr|var|env|element|paint|src|-moz-binding|behavior)\\s*\\()[#a-z0-9\\s.,%()\\-+'"/!:]{0,200}$`, "i");
const NUM = /^-?\d+(\.\d+)?(px|pt|em|rem|%)?$/i;
const BOX = /^(auto|0|-?\d+(\.\d+)?(px|pt|em|rem|%)?)(\s+(auto|0|-?\d+(\.\d+)?(px|pt|em|rem|%)?)){0,3}$/i;
const ENUM = (...v: string[]) => new RegExp(`^(${v.join("|")})(\\s*!important)?$`, "i");
const FREE = SAFE_VALUE;
const STYLE_ALLOW: Record<string, RegExp> = {
  color: FREE, "background-color": FREE, background: FREE, "font-family": FREE, "font-size": FREE, "font-weight": FREE, "font-style": ENUM("normal", "italic", "oblique"), font: FREE,
  "line-height": FREE, "letter-spacing": FREE, "word-spacing": FREE, "text-align": ENUM("left", "right", "center", "justify", "start", "end"), "text-decoration": FREE, "text-transform": ENUM("none", "uppercase", "lowercase", "capitalize"),
  "text-indent": NUM, "vertical-align": ENUM("top", "middle", "bottom", "baseline", "text-top", "text-bottom", "sub", "super"), "white-space": ENUM("normal", "nowrap", "pre", "pre-wrap", "pre-line"), "word-break": ENUM("normal", "break-all", "keep-all", "break-word"), "word-wrap": ENUM("normal", "break-word"), "overflow-wrap": ENUM("normal", "break-word", "anywhere"),
  width: FREE, "max-width": FREE, "min-width": FREE, height: FREE, "max-height": FREE, "min-height": FREE,
  margin: BOX, "margin-top": BOX, "margin-right": BOX, "margin-bottom": BOX, "margin-left": BOX, padding: BOX, "padding-top": BOX, "padding-right": BOX, "padding-bottom": BOX, "padding-left": BOX,
  border: FREE, "border-top": FREE, "border-right": FREE, "border-bottom": FREE, "border-left": FREE, "border-color": FREE, "border-width": FREE, "border-style": FREE, "border-radius": FREE, "border-collapse": ENUM("collapse", "separate"), "border-spacing": FREE,
  display: ENUM("block", "inline", "inline-block", "table", "table-cell", "table-row", "none"), "table-layout": ENUM("auto", "fixed"), float: ENUM("left", "right", "none"), "box-sizing": ENUM("border-box", "content-box"),
  overflow: ENUM("hidden", "visible", "auto"), opacity: /^(0|1|0?\.\d+)$/, "list-style-type": FREE, direction: ENUM("ltr", "rtl"),
  "mso-line-height-rule": ENUM("exactly", "at-least"), "mso-table-lspace": FREE, "mso-table-rspace": FREE,
};
const CSS_DANGER = /expression\s*\(|javascript\s*:|vbscript\s*:|behavior\s*:|-moz-binding|@import|@charset|\\[0-9a-f]{1,6}|<\s*\/?\s*script/i;
const HIDDEN = /display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0(px|pt|em|%)?\s*(;|!|$)|opacity\s*:\s*0(\.0+)?\s*(;|!|$)|(max-)?height\s*:\s*0(px|pt|em)?\s*(;|!|$)|(max-)?width\s*:\s*0(px|pt|em)?\s*(;|!|$)|-9999|text-indent\s*:\s*-/i;

/** Splits a style attribute into declarations (semicolons inside quotes or parentheses do not split). */
function declarations(style: string): [string, string][] {
  const out: [string, string][] = [];
  let depth = 0, quote = "", cur = "";
  const flush = () => { const i = cur.indexOf(":"); if (i > 0) out.push([cur.slice(0, i).trim().toLowerCase(), cur.slice(i + 1).trim()]); cur = ""; };
  for (const ch of style) {
    if (quote) { cur += ch; if (ch === quote) quote = ""; continue; }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "(") depth++; else if (ch === ")") depth = Math.max(0, depth - 1);
    if (ch === ";" && depth === 0) { flush(); continue; }
    cur += ch;
  }
  if (cur.trim()) flush();
  return out;
}

/** Keeps only allow-listed declarations with safe values. `danger` = the style attribute contains something that can run code (rejected by the scan). */
export function filterStyle(style: string): { kept: string; removed: string[]; danger: boolean } {
  const danger = CSS_DANGER.test(style);
  const kept: string[] = [];
  const removed: string[] = [];
  for (const [prop, value] of declarations(style)) {
    const rule = new RegExp(`^${NAMED}$`).test(prop) ? STYLE_ALLOW[prop] : undefined;
    if (rule && value && !CSS_DANGER.test(value) && rule.test(value) && !value.includes("{{")) kept.push(`${prop}:${value.replace(/\s*!important\s*$/i, " !important").replace(/\s+/g, " ")}`);
    else removed.push(prop || "?");
  }
  return { kept: kept.join(";"), removed, danger };
}

// ------------------------------------------------------------------------------------------------------------------------------------------------- scan

const FORBIDDEN: Record<string, string> = {
  script: "scripts", iframe: "iframes", frame: "frames", frameset: "frames", object: "embedded objects", embed: "embedded content", applet: "applets", base: "a <base> element",
  form: "forms", input: "form controls", button: "form controls", select: "form controls", option: "form controls", optgroup: "form controls", textarea: "form controls", fieldset: "form controls",
  svg: "inline SVG", math: "inline MathML", video: "video", audio: "audio", source: "media sources", track: "media tracks", canvas: "canvas", portal: "embedded pages", template: "template elements", noscript: "noscript blocks", dialog: "dialogs",
};
const VOID = new Set(["br", "img", "hr", "meta", "link", "input", "col", "area", "base", "source", "track", "wbr", "embed"]);

type Scan = {
  blocking: ImportIssue[]; warnings: ImportIssue[]; elements: number; title: string | null; hasVisibleUnsubscribe: boolean;
  links: Map<string, number>; images: Map<string, number>; linkCount: number; imageCount: number;
};

class Collector {
  items = new Map<string, ImportIssue & { count: number }>();
  add(i: ImportIssue) { const key = `${i.code}|${i.detail ?? ""}`; const prev = this.items.get(key); if (prev) prev.count++; else this.items.set(key, { ...i, count: 1 }); }
  list(): ImportIssue[] { return [...this.items.values()].slice(0, IMPORT_LIMITS.maxIssues).map(({ count, ...i }) => (count > 1 ? { ...i, message: `${i.message} (${count} times)` } : i)); }
}

/** A strict parse of an HTML document or fragment. Reports (blocking) everything that must never be imported, and (warnings) what will be removed. Writes nothing. */
export function scanHtml(html: string): Scan {
  const blocking = new Collector();
  const warnings = new Collector();
  const links = new Map<string, number>();
  const images = new Map<string, number>();
  const stack: { name: string; hidden: boolean; anchor?: { unsubscribe: boolean; hasContent: boolean } }[] = [];
  let elements = 0, depth = 0, linkCount = 0, imageCount = 0, title = "", inTitle = false, visibleUnsubscribe = false, styleBlocks = 0, conditional = 0, inertLinks = 0, removedCss = 0;
  const removedProps = new Set<string>();

  const parser = new Parser({
    onopentag(name, attribs) {
      elements++; depth++;
      if (elements > IMPORT_LIMITS.maxElements) blocking.add(issue("too_complex", `The document has more than ${IMPORT_LIMITS.maxElements} elements.`));
      if (depth > IMPORT_LIMITS.maxDepth) blocking.add(issue("too_deep", `The document is nested deeper than ${IMPORT_LIMITS.maxDepth} levels.`));
      if (FORBIDDEN[name]) blocking.add(issue("forbidden_element", `${cap(FORBIDDEN[name])} are not allowed in e-mail templates.`, name));
      if (name === "style") styleBlocks++;
      if (name === "img" && !("src" in attribs)) warnings.add(issue("image_removed", "An <img> without a src address was removed."));
      if (name === "link") warnings.add(issue("link_removed", "A <link> element (external stylesheet or resource) was removed.", String(attribs.rel ?? "").slice(0, 40)));
      if (name === "meta" && /refresh/i.test(attribs["http-equiv"] ?? "")) blocking.add(issue("meta_refresh", "A <meta http-equiv=\"refresh\"> redirect is not allowed."));
      const parentHidden = stack.length ? stack[stack.length - 1].hidden : false;
      let hidden = parentHidden || "hidden" in attribs;
      for (const [attr, rawValue] of Object.entries(attribs)) {
        const value = rawValue ?? "";
        if (/^on/i.test(attr)) { blocking.add(issue("event_handler", "Inline event handler attributes (such as onclick) are not allowed.", `${name}[${attr}]`)); continue; }
        if (attr === "srcdoc" || attr === "formaction" || attr === "action") { blocking.add(issue("forbidden_attribute", `The attribute "${attr}" is not allowed.`, `${name}[${attr}]`)); continue; }
        if (attr === "style") {
          const f = filterStyle(value);
          if (f.danger) blocking.add(issue("unsafe_css", "A style contains code-like CSS (expression, javascript:, @import, behavior or escapes).", value.slice(0, 80)));
          if (/\{\{|\}\}/.test(value)) blocking.add(issue("placeholder_in_attribute", "Placeholders are not allowed inside style attributes.", name));
          if (HIDDEN.test(value)) hidden = true;
          if (f.removed.length) { removedCss += f.removed.length; f.removed.forEach((p) => removedProps.add(p)); }
          continue;
        }
        if (name === "a" && attr === "href") {
          linkCount++; const c = checkUrl(value, "link");
          if (!c.ok) blocking.add(c.issue);
          else if (c.inert) { inertLinks++; }
          else if (c.host) { links.set(c.host, (links.get(c.host) ?? 0) + 1); if (c.http) warnings.add(issue("http_link", "A link uses http:// instead of https://.", c.host)); }
          if (linkCount > IMPORT_LIMITS.maxLinks) blocking.add(issue("too_many_links", `The document has more than ${IMPORT_LIMITS.maxLinks} links.`));
          continue;
        }
        if (name === "img" && attr === "src") {
          imageCount++; const c = checkUrl(value, "image");
          if (!c.ok) blocking.add(c.issue); else if (c.host) images.set(c.host, (images.get(c.host) ?? 0) + 1);
          if (imageCount > IMPORT_LIMITS.maxImages) blocking.add(issue("too_many_images", `The document has more than ${IMPORT_LIMITS.maxImages} images.`));
          continue;
        }
        if (attr === "background" || attr === "poster" || attr === "data" || attr === "longdesc" || attr === "srcset" || attr === "cite") {
          const squashed = value.replace(SQUASH, "").toLowerCase();
          if (/^(javascript|vbscript|data|file|blob|about|filesystem):/.test(squashed)) blocking.add(issue("unsafe_url", "An attribute contains an unsafe address.", `${name}[${attr}]`));
          else warnings.add(issue("attribute_removed", attr === "background" ? "Background images (the background attribute) are removed: use an <img> instead." : `The attribute "${attr}" is not supported and was removed.`, `${name}[${attr}]`));
          continue;
        }
        if ((name !== "a" && (attr === "href" || attr === "src")) && FORBIDDEN[name] === undefined) {
          const squashed = value.replace(SQUASH, "").toLowerCase();
          if (/^(javascript|vbscript|data|file|blob|about|filesystem):/.test(squashed)) blocking.add(issue("unsafe_url", "An attribute contains an unsafe address.", `${name}[${attr}]`));
          continue;
        }
        if (/\{\{|\}\}/.test(value) && attr !== "alt" && attr !== "title") blocking.add(issue("placeholder_in_attribute", `Placeholders are only allowed in text, alt and title, not in the "${attr}" attribute.`, `${name}[${attr}]`));
      }
      const frame: (typeof stack)[number] = { name, hidden };
      if (name === "a" && UNSUBSCRIBE_HREF.test((attribs.href ?? "").trim())) frame.anchor = { unsubscribe: true, hasContent: false };
      // An image's alt text is visible content only if the image itself is visible: `hidden` already includes every hidden ancestor and the image's own style.
      if (name === "img" && !hidden && /\S/.test(attribs.alt ?? "")) { for (let i = stack.length - 1; i >= 0; i--) if (stack[i].anchor) { stack[i].anchor!.hasContent = true; break; } }
      if (name === "title") inTitle = true;
      stack.push(frame);
      if (VOID.has(name)) { /* htmlparser2 also emits onclosetag for void elements */ }
    },
    ontext(text) {
      if (inTitle) { title += text; return; }
      if (!/\S/.test(text)) return;
      // Text counts as visible content of the link only when the element that directly holds it is visible (a hidden <span> inside the <a> does not make the link visible).
      if (stack.length && stack[stack.length - 1].hidden) return;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].anchor) { stack[i].anchor!.hasContent = true; break; }
    },
    oncomment(data) { if (/^\s*\[if\b|\[endif\]/i.test(data)) conditional++; },
    onclosetag(name) {
      depth = Math.max(0, depth - 1);
      const frame = stack.pop();
      if (name === "title") inTitle = false;
      if (frame?.anchor && !frame.hidden && frame.anchor.hasContent) visibleUnsubscribe = true;
    },
  }, { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
  parser.write(html);
  parser.end();

  if (styleBlocks) warnings.add(issue("style_removed", `${styleBlocks} <style> block(s) were removed: only inline style attributes are kept (many mail apps ignore <style> blocks anyway).`));
  if (conditional) warnings.add(issue("conditional_comments_removed", `${conditional} Outlook conditional comment(s) were removed.`));
  if (inertLinks) warnings.add(issue("inert_links", `${inertLinks} link(s) had an empty, relative or "#" address and no longer link anywhere.`));
  if (removedCss) warnings.add(issue("css_removed", `${removedCss} CSS declaration(s) were removed as unsupported or unsafe for e-mail (for example url() images, position, scripts).`, [...removedProps].slice(0, 12).join(", ")));
  return { blocking: blocking.list(), warnings: warnings.list(), elements, title: title.replace(/\s+/g, " ").trim() || null, hasVisibleUnsubscribe: visibleUnsubscribe, links, images, linkCount, imageCount };
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// --------------------------------------------------------------------------------------------------------------------------------------------- sanitizing

const ALLOWED_TAGS = ["a", "abbr", "address", "b", "blockquote", "body", "br", "caption", "center", "code", "col", "colgroup", "div", "em", "font", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "li", "ol", "p", "pre", "s", "small", "span", "strike", "strong", "sub", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "u", "ul"];
const ATTR_VALUE: Record<string, RegExp> = {
  align: /^(left|right|center|justify)$/i, valign: /^(top|middle|bottom|baseline)$/i, width: /^\d{1,4}%?$|^auto$/i, height: /^\d{1,4}%?$|^auto$/i, bgcolor: /^#?[0-9a-z]{3,20}$/i, color: /^#?[0-9a-z]{3,20}$/i,
  border: /^\d{1,2}$/, cellpadding: /^\d{1,3}$/, cellspacing: /^\d{1,3}$/, colspan: /^\d{1,2}$/, rowspan: /^\d{1,2}$/, span: /^\d{1,2}$/, size: /^[+-]?\d$/, face: /^[\w ,'"-]{1,100}$/, dir: /^(ltr|rtl|auto)$/i,
  lang: /^[a-z]{2,3}(-[a-z0-9]{2,8}){0,2}$/i, nowrap: /^(nowrap)?$/i, role: /^(presentation|none)$/i, start: /^\d{1,3}$/, type: /^[1aAiI]$|^(disc|circle|square)$/,
};
const ATTR_ALLOWED = ["style", "align", "valign", "width", "height", "bgcolor", "dir", "lang", "title", "role"];

function sanitizeOnce(html: string): string {
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      "*": ATTR_ALLOWED, a: ["href", "target", "rel", ...ATTR_ALLOWED], img: ["src", "alt", "border", ...ATTR_ALLOWED], table: ["border", "cellpadding", "cellspacing", ...ATTR_ALLOWED], td: ["colspan", "rowspan", "nowrap", ...ATTR_ALLOWED], th: ["colspan", "rowspan", "nowrap", ...ATTR_ALLOWED],
      col: ["span", ...ATTR_ALLOWED], colgroup: ["span", ...ATTR_ALLOWED], font: ["color", "face", "size", ...ATTR_ALLOWED], ol: ["start", "type", ...ATTR_ALLOWED], ul: ["type", ...ATTR_ALLOWED], body: ["bgcolor", "style"],
    },
    allowedSchemes: ["https", "http", "mailto", "tel"], allowedSchemesByTag: { img: ["https"] }, allowedSchemesAppliedToAttributes: ["href", "src"], allowProtocolRelative: false,
    exclusiveFilter: (frame) => frame.tag === "img" && !frame.attribs.src,
    disallowedTagsMode: "discard", nonTextTags: ["style", "script", "textarea", "option", "title", "head", "noscript", "template", "svg", "math", "iframe", "object", "frameset"],
    transformTags: {
      "*": (tagName, attribs) => {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(attribs)) {
          if (k === "style") { const f = filterStyle(v); if (f.kept) out.style = f.kept; }
          else if (k === "href") { const c = checkUrl(v, "link"); if (c.ok && !c.inert) out.href = v.trim(); }
          else if (k === "src") { const c = checkUrl(v, "image"); if (c.ok && !c.inert) out.src = v.trim(); }
          else if (k === "alt" || k === "title") out[k] = v.slice(0, 300);
          else if (k === "target" || k === "rel") continue;
          else if (ATTR_VALUE[k]?.test(v)) out[k] = v;
        }
        if (tagName === "a" && out.href && /^https?:/i.test(out.href)) { out.target = "_blank"; out.rel = "noopener noreferrer"; }
        if (tagName === "img" && out.alt === undefined) out.alt = "";
        return { tagName, attribs: out };
      },
    },
  });
}

const FOOTER = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" style="padding:16px;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:18px;color:#6b7280">You are receiving this e-mail because you agreed to receive marketing e-mail from {{storeName}}.<br><a href="{{unsubscribeUrl}}" target="_blank" rel="noopener noreferrer" style="color:#6b7280;text-decoration:underline">Unsubscribe</a></td></tr></table>`;

/** The footer is passed through the same sanitizer as the upload, so what is stored is exactly what importing it again would produce. */
const footerHtml = () => sanitizeOnce(FOOTER);

function assemble(sanitized: string, addFooter: boolean): string {
  const body = /^\s*<body([^>]*)>([\s\S]*)<\/body>\s*$/i.exec(sanitized);
  const attrs = body ? body[1] : "";
  const inner = (body ? body[2] : sanitized).trim();
  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>{{storeName}}</title>\n</head>\n<body${attrs}>\n${inner}${addFooter ? `\n${footerHtml()}` : ""}\n</body>\n</html>`;
}

// ------------------------------------------------------------------------------------------------------------------------------------------------ text

export function htmlToPlainText(html: string): string {
  const text = convert(html, {
    wordwrap: false, preserveNewlines: false,
    selectors: [
      { selector: "a", options: { linkBrackets: ["(", ")"], hideLinkHrefIfSameAsText: true, noAnchorUrl: true } }, { selector: "img", format: "skip" },
      { selector: "table", format: "block" }, { selector: "tr", format: "block" }, { selector: "td", format: "block" }, { selector: "th", format: "block" },
      { selector: "h1", options: { uppercase: false } }, { selector: "h2", options: { uppercase: false } }, { selector: "h3", options: { uppercase: false } }, { selector: "h4", options: { uppercase: false } }, { selector: "h5", options: { uppercase: false } }, { selector: "h6", options: { uppercase: false } },
    ],
  });
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ----------------------------------------------------------------------------------------------------------------------------------------- analysis

/** The whole pipeline for decoded HTML text. Never throws. Returns blocking problems, or the sanitized template, its text alternative and a report. */
export function analyzeImportedHtml(raw: string): ImportAnalysis {
  try { return analyze(raw); } catch {
    return { ok: false, blocking: [issue("import_failed", "The HTML could not be processed safely. Simplify the file and try again.")], warnings: [] };
  }
}

function analyze(raw: unknown): ImportAnalysis {
  if (typeof raw !== "string" || !raw.trim()) return { ok: false, blocking: [issue("file_empty", "There is no HTML to import.")], warnings: [] };
  if (raw.length > IMPORT_LIMITS.fileBytes) return { ok: false, blocking: [issue("file_too_large", `The HTML is longer than ${IMPORT_LIMITS.fileBytes} characters.`)], warnings: [] };
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
  const first = scanHtml(cleaned);
  if (first.blocking.length) return { ok: false, blocking: first.blocking, warnings: first.warnings };

  const sanitized = sanitizeOnce(cleaned);
  let html = assemble(sanitized, false);
  // The scan is repeated on what will be stored: it must be clean, and it decides whether the unsubscribe link is really there and visible.
  let verify = scanHtml(html);
  let unsubscribeAdded = false;
  if (!verify.hasVisibleUnsubscribe) { html = assemble(sanitized, true); unsubscribeAdded = true; verify = scanHtml(html); }
  if (verify.blocking.length || !verify.hasVisibleUnsubscribe) return { ok: false, blocking: [issue("import_failed", "The sanitized HTML did not pass verification. Simplify the file and try again.")], warnings: first.warnings };

  let text = htmlToPlainText(html);
  if (!text.includes("{{unsubscribeUrl}}")) text = `${text}\n\nUnsubscribe: {{unsubscribeUrl}}`.trim();

  const blocking: ImportIssue[] = [];
  const found = new Set<string>();
  for (const [field, body] of [["HTML", html], ["text", text]] as const) {
    const s = scanPlaceholders(body);
    s.variables.forEach((v) => found.add(v));
    for (const p of s.problems) {
      if (p.code === "unsupported_variable") {
        blocking.push(RECOVERY_ONLY.has(p.detail) ? issue("variable_unavailable", `{{${p.detail}}} is only available in abandoned-cart and checkout recovery e-mails, so it would be empty in a campaign.`, p.detail) : issue("unsupported_variable", `Unknown placeholder {{${p.detail}}}. Supported: ${IMPORT_PLACEHOLDER_NAMES.join(", ")}.`, p.detail));
      } else blocking.push(issue("malformed_placeholder", `${p.detail} (found in the ${field}).`));
    }
  }
  for (const v of found) if (RECOVERY_ONLY.has(v)) blocking.push(issue("variable_unavailable", `{{${v}}} is only available in abandoned-cart and checkout recovery e-mails, so it would be empty in a campaign.`, v));
  const dedup = new Map(blocking.map((b) => [`${b.code}|${b.detail ?? b.message}`, b]));
  if (dedup.size) return { ok: false, blocking: [...dedup.values()], warnings: first.warnings };
  if (html.length > TEMPLATE_LIMITS.htmlBody) return { ok: false, blocking: [issue("too_large", `After cleaning, the HTML is ${html.length} characters; the limit is ${TEMPLATE_LIMITS.htmlBody}.`)], warnings: first.warnings };
  if (text.length > TEMPLATE_LIMITS.textBody) return { ok: false, blocking: [issue("too_large", `The text version is longer than ${TEMPLATE_LIMITS.textBody} characters.`)], warnings: first.warnings };

  const warnings = [...first.warnings];
  if (unsubscribeAdded) warnings.push(issue("unsubscribe_added", "The file has no visible unsubscribe link, so the standard unsubscribe footer was added at the end. Every campaign e-mail must carry the recipient's unsubscribe link."));
  const hosts = (m: Map<string, number>) => [...m.entries()].map(([host, count]) => ({ host, count })).sort((a, b) => b.count - a.count || a.host.localeCompare(b.host));
  const suggested = first.title && first.title.length <= IMPORT_LIMITS.subject && !/\{\{|\}\}/.test(first.title) ? first.title : null;
  return { ok: true, html, text, warnings, info: { placeholders: [...found].sort(), links: hosts(first.links), linkCount: first.linkCount, images: hosts(first.images), imageCount: first.imageCount, elements: first.elements, unsubscribeAdded, suggestedSubject: suggested, htmlChars: html.length, textChars: text.length } };
}
