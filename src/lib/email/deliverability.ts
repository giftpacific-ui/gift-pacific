/**
 * P16A: deliverability analysis. PURE: no database, no network, no secrets. Used by the campaign-style deliverability test (scripts/p16-deliverability-test.ts) and its tests.
 *
 * HONESTY RULES (they are the point of this module):
 *  - "SMTP accepted" means only that the SMTP server took the message. It says nothing about the mailbox.
 *  - "Gmail received" is "yes" ONLY when raw headers from the receiving Gmail mailbox were supplied (they carry Google's own Authentication-Results). Otherwise "unknown".
 *  - "Placement" (inbox / spam / promotions ...) is NEVER inferred. Gmail's raw message headers do not say which tab or folder the message is in, so it is reported by the
 *    person who looked at the mailbox, or it stays "unknown".
 *  - SPF / DKIM / DMARC are read from the receiving server's Authentication-Results header; the alignment check below is an approximation (no Public Suffix List).
 *  - Nothing here promises Inbox placement for any recipient. That cannot be guaranteed by any sender.
 */

// ------------------------------------------------------------------------------------------------------------------------------------ MIME parsing

export type MimePart = { contentType: string; headers: Map<string, string[]>; body: string; parts: MimePart[] };

const CRLF_SPLIT = /\r?\n\r?\n/;

function parseHeaderBlock(block: string): Map<string, string[]> {
  const headers = new Map<string, string[]>();
  const lines = block.split(/\r?\n/);
  const unfolded: string[] = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1] += ` ${line.trim()}`;
    else unfolded.push(line);
  }
  for (const l of unfolded) {
    const i = l.indexOf(":");
    if (i <= 0) continue;
    const name = l.slice(0, i).trim().toLowerCase();
    if (!/^[a-z0-9-]+$/.test(name)) continue;
    const list = headers.get(name) ?? [];
    list.push(l.slice(i + 1).trim());
    headers.set(name, list);
  }
  return headers;
}

const first = (h: Map<string, string[]>, name: string) => h.get(name.toLowerCase())?.[0] ?? null;

function decodeQuotedPrintable(s: string): Buffer {
  const joined = s.replace(/=\r?\n/g, "");
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    if (joined[i] === "=" && /^[0-9A-Fa-f]{2}$/.test(joined.slice(i + 1, i + 3))) { bytes.push(parseInt(joined.slice(i + 1, i + 3), 16)); i += 2; }
    else bytes.push(...Buffer.from(joined[i], "utf8"));
  }
  return Buffer.from(bytes);
}

function decodeBody(body: string, encoding: string | null): string {
  const e = (encoding ?? "7bit").trim().toLowerCase();
  if (e === "quoted-printable") return decodeQuotedPrintable(body).toString("utf8");
  if (e === "base64") return Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8");
  return body;
}

/** A small RFC 822 / MIME reader, enough to analyse a message this application built (or one a mailbox exported). Never throws. */
export function parseMime(raw: string, depth = 0): MimePart {
  const text = typeof raw === "string" ? raw : "";
  const split = text.search(CRLF_SPLIT);
  const headerBlock = split === -1 ? text : text.slice(0, split);
  const rest = split === -1 ? "" : text.slice(split).replace(CRLF_SPLIT, "");
  const headers = parseHeaderBlock(headerBlock);
  const contentType = (first(headers, "content-type") ?? "text/plain").trim();
  const boundary = /boundary="?([^";\s]+)"?/i.exec(contentType)?.[1];
  if (/^multipart\//i.test(contentType) && boundary && depth < 6) {
    const delimiter = `--${boundary}`;
    const parts = rest.split(delimiter).slice(1).filter((p) => !p.startsWith("--")).map((p) => parseMime(p.replace(/^\r?\n/, ""), depth + 1));
    return { contentType, headers, body: "", parts };
  }
  return { contentType, headers, body: decodeBody(rest, first(headers, "content-transfer-encoding")), parts: [] };
}

function flatten(part: MimePart): MimePart[] {
  return part.parts.length ? part.parts.flatMap(flatten) : [part];
}
const typeOf = (p: MimePart) => p.contentType.split(";")[0].trim().toLowerCase();

// ------------------------------------------------------------------------------------------------------------------------------------ domains

const SECOND_LEVEL = new Set(["com", "co", "org", "net", "gov", "edu", "ac"]);
/** Approximate organisational domain (last two labels, or three for com.bd / co.uk style suffixes). No Public Suffix List: good enough for alignment hints, not authoritative. */
export function orgDomain(host: string | null | undefined): string | null {
  if (!host) return null;
  const labels = host.trim().toLowerCase().replace(/^\.+|\.+$/g, "").split(".").filter(Boolean);
  if (labels.length < 2) return labels[0] ?? null;
  const tld = labels[labels.length - 1];
  const sld = labels[labels.length - 2];
  return tld.length === 2 && SECOND_LEVEL.has(sld) && labels.length >= 3 ? labels.slice(-3).join(".") : labels.slice(-2).join(".");
}
const hostOf = (url: string): string | null => { try { return new URL(url).hostname.toLowerCase(); } catch { return null; } };
const FREEMAIL = new Set(["gmail.com", "googlemail.com"]);
const addressesIn = (value: string) => [...value.matchAll(/[A-Za-z0-9._%+'-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)].map((m) => ({ address: m[0].toLowerCase(), domain: m[1].toLowerCase() }));

// ------------------------------------------------------------------------------------------------------------------------------------ message assessment

export type Severity = "ok" | "info" | "warn";
export type Finding = { id: string; severity: Severity; message: string };
export type MessageFacts = {
  from: string | null; fromDomain: string | null; replyTo: string | null; returnPath: string | null; messageIdDomain: string | null; subject: string | null;
  structure: string[]; hasListUnsubscribe: boolean; hasListUnsubscribePost: boolean; unsubscribeUrl: string | null;
  htmlBytes: number; textBytes: number; htmlLinkCount: number; textUrlCount: number; trackedClickLinks: number; openPixels: number; imageCount: number; linkHosts: string[]; imageHosts: string[];
};

const URL_RE = /https?:\/\/[^\s<>"')]+/gi;

/** Facts and findings for ONE raw message. `info` is neutral, `warn` is something that departs from Google's published sender guidelines or is a defect; nothing here is a spam-score. */
export function assessMessage(raw: string): { facts: MessageFacts; findings: Finding[] } {
  const root = parseMime(raw);
  const leaves = flatten(root);
  const htmlPart = leaves.find((p) => typeOf(p) === "text/html") ?? null;
  const textPart = leaves.find((p) => typeOf(p) === "text/plain") ?? null;
  const html = htmlPart?.body ?? "";
  const text = textPart?.body ?? "";
  const fromRaw = first(root.headers, "from");
  const fromAddrs = fromRaw ? addressesIn(fromRaw) : [];
  const fromDomain = fromAddrs[0]?.domain ?? null;
  const listUnsub = first(root.headers, "list-unsubscribe");
  const listPost = first(root.headers, "list-unsubscribe-post");
  const unsubscribeUrl = listUnsub ? (/<(https:\/\/[^>\s]+)>/i.exec(listUnsub)?.[1] ?? null) : null;
  const hrefs = [...html.matchAll(/<a\b[^>]*?\shref\s*=\s*"([^"]*)"/gi)].map((m) => m[1].replace(/&amp;/g, "&"));
  const imgTags = [...html.matchAll(/<img\b[^>]*>/gi)].map((m) => m[0]);
  const imgSrcs = imgTags.map((t) => /\ssrc\s*=\s*"([^"]*)"/i.exec(t)?.[1] ?? "");
  const pixels = imgTags.filter((t) => /\swidth="1"/i.test(t) && /\sheight="1"/i.test(t)).length;
  const textUrls = text.match(URL_RE) ?? [];
  const mid = first(root.headers, "message-id");
  const facts: MessageFacts = {
    from: fromRaw, fromDomain, replyTo: first(root.headers, "reply-to"), returnPath: first(root.headers, "return-path"),
    messageIdDomain: mid ? (/@([^>\s]+)>?/.exec(mid)?.[1]?.toLowerCase() ?? null) : null, subject: first(root.headers, "subject"),
    structure: [typeOf(root), ...(root.parts.length ? root.parts.map(typeOf) : [])], hasListUnsubscribe: listUnsub !== null, hasListUnsubscribePost: listPost !== null, unsubscribeUrl,
    htmlBytes: Buffer.byteLength(html), textBytes: Buffer.byteLength(text), htmlLinkCount: hrefs.length, textUrlCount: textUrls.length,
    trackedClickLinks: hrefs.filter((h) => h.includes("/api/email/t/c/")).length, openPixels: pixels, imageCount: imgTags.length,
    linkHosts: [...new Set(hrefs.map(hostOf).filter((h): h is string => !!h))], imageHosts: [...new Set(imgSrcs.map(hostOf).filter((h): h is string => !!h))],
  };

  const f: Finding[] = [];
  const add = (id: string, severity: Severity, message: string) => f.push({ id, severity, message });

  // structure
  if (htmlPart && textPart && typeOf(root) === "multipart/alternative") add("structure", "ok", "multipart/alternative with both a text/plain and a text/html part.");
  else add("structure", "warn", `Expected multipart/alternative with text/plain + text/html, found: ${facts.structure.join(", ")}.`);

  // sender identity
  if (fromAddrs.length === 1) add("from.single", "ok", `From has exactly one address (${fromAddrs[0].address}).`);
  else add("from.single", "warn", `From must carry exactly one address; found ${fromAddrs.length}.`);
  add("reply-to", "info", facts.replyTo ? `Reply-To is set (${facts.replyTo}).` : "No Reply-To header: replies go to the From address.");
  if (fromDomain && facts.messageIdDomain && orgDomain(facts.messageIdDomain) !== orgDomain(fromDomain)) add("message-id", "info", `Message-ID domain (${facts.messageIdDomain}) differs from the From domain (${fromDomain}).`);
  const contentHosts = [...new Set([...facts.linkHosts, ...facts.imageHosts])];
  const ownHosts = contentHosts.filter((h) => orgDomain(h) !== orgDomain(fromDomain));
  if (fromDomain && FREEMAIL.has(fromDomain) && facts.linkHosts.length > 0 && facts.linkHosts.some((h) => !FREEMAIL.has(orgDomain(h) ?? ""))) {
    add("identity.freemail", "warn", `The message is sent From a consumer Gmail address (${fromDomain}) but its links point to other domains (${facts.linkHosts.join(", ")}). Authentication will pass for gmail.com, not for your brand domain, and receivers see a brand sent from a free-mail account.`);
  } else if (fromDomain && facts.linkHosts.length > 0 && !facts.linkHosts.some((h) => orgDomain(h) === orgDomain(fromDomain))) {
    add("identity.mismatch", "warn", `None of the links share the From domain (${fromDomain}); links go to ${facts.linkHosts.join(", ")}.`);
  } else add("identity.consistent", "ok", ownHosts.length ? `Links include the From domain; other hosts used: ${ownHosts.join(", ")}.` : "Links and images are on the From domain.");

  // unsubscribe
  if (!facts.hasListUnsubscribe) add("list-unsubscribe", "info", "No List-Unsubscribe header (expected for a transactional or test message; REQUIRED for marketing e-mail).");
  else {
    const okPost = /^\s*List-Unsubscribe=One-Click\s*$/.test(listPost ?? "");
    const okUrl = unsubscribeUrl !== null && /^<https:\/\/[^<>\s,]+>$/.test((listUnsub ?? "").trim());
    add("list-unsubscribe", okPost && okUrl ? "ok" : "warn", okPost && okUrl ? "List-Unsubscribe (one https URL) and List-Unsubscribe-Post: List-Unsubscribe=One-Click are present." : "List-Unsubscribe / List-Unsubscribe-Post are present but not in the RFC 8058 one-click shape.");
    if (unsubscribeUrl) {
      const inHtml = html.includes(unsubscribeUrl) || html.includes(unsubscribeUrl.replace(/&/g, "&amp;"));
      add("unsubscribe.link", inHtml && text.includes(unsubscribeUrl) ? "ok" : "warn", inHtml && text.includes(unsubscribeUrl) ? "The same unsubscribe URL is a visible link in both the HTML and the text part." : "The header's unsubscribe URL is missing from the HTML part or the text part.");
    }
  }

  // HTML standards and parity
  if (htmlPart) {
    const standards = /<!doctype\s+html/i.test(html) && /<html[\s>]/i.test(html) && /<head[\s>]/i.test(html) && /<meta[^>]+charset/i.test(html) && /<title[\s>]/i.test(html) && /<body[\s>]/i.test(html);
    add("html.standards", standards ? "ok" : "warn", standards ? "HTML is a complete document (doctype, html, head, charset, title, body)." : "HTML is a fragment: Google asks for messages formatted according to HTML standards (doctype, html, head with charset and title, body).");
    const missingAlt = imgTags.filter((t) => !/\salt\s*=/i.test(t)).length;
    add("html.alt", missingAlt === 0 ? "ok" : "warn", missingAlt === 0 ? "Every image has an alt attribute." : `${missingAlt} image(s) have no alt attribute.`);
    if (facts.htmlLinkCount > 0 && facts.textUrlCount === 0) add("parity", "warn", "The HTML part has links but the text part contains no URL.");
    else add("parity", "ok", `HTML has ${facts.htmlLinkCount} link(s); the text part has ${facts.textUrlCount} URL(s).`);
  }
  if (facts.trackedClickLinks > 0 || facts.openPixels > 0) add("tracking", "info", `P15 tracking present: ${facts.trackedClickLinks} click-redirect link(s) and ${facts.openPixels} open pixel(s).`);
  else add("tracking", "info", "No open pixel and no click-redirect links.");
  add("size", "info", `HTML ${facts.htmlBytes} bytes, text ${facts.textBytes} bytes, ${facts.imageCount} image(s).`);
  return { facts, findings: f };
}

// ------------------------------------------------------------------------------------------------------------------------------------ authentication results

export type Verdict = "pass" | "fail" | "softfail" | "neutral" | "none" | "temperror" | "permerror" | "policy" | "unknown" | "not_provided";
export type AuthSummary = {
  provided: boolean;
  /** Who produced the verdicts (the authserv-id of the topmost Authentication-Results header), e.g. mx.google.com. */
  authServer: string | null;
  fromDomain: string | null; returnPathDomain: string | null; replyTo: string | null;
  spf: { verdict: Verdict; domain: string | null; aligned: boolean | null };
  dkim: { verdict: Verdict; domains: string[]; aligned: boolean | null };
  dmarc: { verdict: Verdict; policy: string | null };
  notes: string[];
};

const VERDICTS = new Set<Verdict>(["pass", "fail", "softfail", "neutral", "none", "temperror", "permerror", "policy"]);
const asVerdict = (v: string | undefined): Verdict => (v && VERDICTS.has(v.toLowerCase() as Verdict) ? (v.toLowerCase() as Verdict) : v ? "unknown" : "not_provided");

/** Reads SPF / DKIM / DMARC from the topmost Authentication-Results header of a raw message ("Show original" text or an .eml). Anything missing is "not_provided", never guessed. */
export function parseAuthentication(rawHeaders: string): AuthSummary {
  const h = parseMime(rawHeaders).headers;
  const ar = h.get("authentication-results") ?? [];
  const top = ar[0] ?? "";
  const notes: string[] = [];
  const fromDomain = (first(h, "from") ? addressesIn(first(h, "from") as string)[0]?.domain : null) ?? null;
  const returnPath = first(h, "return-path");
  const returnPathDomain = returnPath ? (addressesIn(returnPath)[0]?.domain ?? null) : null;
  const token = (name: string) => new RegExp(`(?:^|[;\\s])${name}=([a-z]+)`, "i").exec(top)?.[1];
  const spfVerdict = asVerdict(token("spf"));
  const dkimVerdict = asVerdict(token("dkim"));
  const dmarcVerdict = asVerdict(token("dmarc"));
  const mailfrom = /smtp\.mailfrom=([^;\s)]+)/i.exec(top)?.[1] ?? null;
  const spfDomain = (mailfrom ? mailfrom.split("@").pop() : null)?.toLowerCase() ?? returnPathDomain;
  const dkimDomains = [...new Set([...top.matchAll(/header\.(?:d|i)=@?([^;\s)]+)/gi)].map((m) => m[1].split("@").pop()!.toLowerCase()).concat((h.get("dkim-signature") ?? []).map((s) => /\sd=([^;\s]+)/i.exec(` ${s}`)?.[1]?.toLowerCase()).filter((d): d is string => !!d)))];
  const spfAligned = spfDomain && fromDomain ? orgDomain(spfDomain) === orgDomain(fromDomain) : null;
  const dkimAligned = dkimDomains.length && fromDomain ? dkimDomains.some((d) => orgDomain(d) === orgDomain(fromDomain)) : null;
  const policy = /dmarc=[a-z]+\s*\(([^)]*)\)/i.exec(top)?.[1] ?? null;
  const provided = ar.length > 0;
  if (!provided) notes.push("No Authentication-Results header was supplied: SPF / DKIM / DMARC cannot be reported. Paste the full headers from the RECEIVING mailbox (Gmail: ⋮ → Show original).");
  else if (!/google\.com|gmail\.com/i.test(top.split(";")[0] ?? "")) notes.push(`The verdicts come from "${top.split(";")[0]?.trim() || "an unknown server"}", not from Gmail.`);
  if (dmarcVerdict === "pass" && spfAligned === false && dkimAligned === false) notes.push("DMARC says pass although neither SPF nor DKIM looks aligned by this module's approximate domain comparison; trust the receiver's verdict.");
  if (provided && fromDomain && FREEMAIL.has(fromDomain)) notes.push("From is a consumer Gmail address: authentication passes for gmail.com (Google signs and sends it), so DNS records of your own domain play no part in these verdicts.");
  if (provided && fromDomain && !FREEMAIL.has(fromDomain) && dkimAligned === false) notes.push(`No DKIM signature for the From domain (${fromDomain}) was found: if the message is signed only by another domain (for example gmail.com), DMARC for ${fromDomain} can only pass through SPF alignment, which Gmail SMTP does not provide for a custom domain.`);
  return {
    provided, authServer: top ? (top.split(";")[0]?.trim() || null) : null, fromDomain, returnPathDomain, replyTo: first(h, "reply-to"),
    spf: { verdict: provided ? spfVerdict : "not_provided", domain: spfDomain, aligned: provided ? spfAligned : null },
    dkim: { verdict: provided ? dkimVerdict : "not_provided", domains: dkimDomains, aligned: provided ? dkimAligned : null },
    dmarc: { verdict: provided ? dmarcVerdict : "not_provided", policy },
    notes,
  };
}

// ------------------------------------------------------------------------------------------------------------------------------------ the five separate results

export type Placement = "inbox" | "spam" | "promotions" | "updates" | "other" | "unknown";
export const PLACEMENTS: readonly Placement[] = ["inbox", "spam", "promotions", "updates", "other", "unknown"];

export type StageReport = {
  smtpAccepted: { value: "yes" | "no" | "not_attempted"; note: string };
  gmailReceived: { value: "yes" | "unknown"; note: string };
  placement: { value: Placement; note: string };
  auth: AuthSummary;
  notes: string[];
};

/** Assembles the separate results. Never merges them and never upgrades one from another (accepted does not mean received; received does not mean inbox). */
export function buildStageReport(input: { smtp?: "accepted" | "rejected" | null; headersText?: string | null; placement?: Placement | null }): StageReport {
  const auth = parseAuthentication(input.headersText ?? "");
  const fromGmail = auth.provided && /google\.com|gmail\.com/i.test(auth.authServer ?? "");
  const placement: Placement = input.placement && PLACEMENTS.includes(input.placement) ? input.placement : "unknown";
  return {
    smtpAccepted: input.smtp === "accepted" ? { value: "yes", note: "The SMTP server took the message. This is NOT evidence of delivery to a mailbox." } : input.smtp === "rejected" ? { value: "no", note: "The SMTP server refused the message." } : { value: "not_attempted", note: "No SMTP result was supplied." },
    gmailReceived: fromGmail ? { value: "yes", note: "Raw headers carrying Google's Authentication-Results were supplied, so the message reached Gmail." } : { value: "unknown", note: "Not proven: supply the raw headers from the receiving Gmail mailbox." },
    placement: { value: placement, note: placement === "unknown" ? "Not inferred. Gmail's raw headers do not say which tab or folder holds the message: report it after looking at the mailbox." : "Reported by the person who checked the mailbox." },
    auth,
    notes: ["No sender can guarantee Inbox placement for every recipient; placement is per recipient and per time, and depends on reputation, engagement and content."],
  };
}

// ------------------------------------------------------------------------------------------------------------------------------------ script arguments

export const MAX_SEED_ADDRESSES = 3;
export const VARIANTS = ["simple-test", "template-test", "campaign", "campaign-no-tracking"] as const;
export type Variant = (typeof VARIANTS)[number];

export type DeliverabilityArgs =
  | { ok: true; mode: "send"; to: string[]; variants: Variant[]; designFile: string | null }
  | { ok: true; mode: "analyze"; file: string; placement: Placement }
  | { ok: false; message: string };

const SEED = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]+$/;

/** Strict argument parsing. Sending needs explicit seed addresses (at most 3), `--confirm-send` and `--i-own-these-mailboxes`; nothing is sent by default. */
export function parseDeliverabilityArgs(argv: string[]): DeliverabilityArgs {
  const flags = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) return { ok: false, message: `Unexpected argument "${a}".` };
    const eq = a.indexOf("=");
    const k = a.slice(2, eq === -1 ? undefined : eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    if (inline !== undefined) flags.set(k, inline);
    else if (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--")) flags.set(k, argv[++i]);
    else flags.set(k, true);
  }
  const known = new Set(["to", "variants", "confirm-send", "i-own-these-mailboxes", "analyze", "placement", "design"]);
  for (const k of flags.keys()) if (!known.has(k)) return { ok: false, message: `Unknown option --${k}.` };
  const analyze = flags.get("analyze");
  if (analyze !== undefined) {
    if (typeof analyze !== "string" || !analyze) return { ok: false, message: "--analyze needs a file with the raw headers (Gmail: Show original → Copy to clipboard → save as a .txt file)." };
    const p = flags.get("placement");
    if (p !== undefined && (typeof p !== "string" || !PLACEMENTS.includes(p as Placement))) return { ok: false, message: `--placement must be one of: ${PLACEMENTS.join(", ")}.` };
    return { ok: true, mode: "analyze", file: analyze, placement: (p as Placement | undefined) ?? "unknown" };
  }
  const toRaw = flags.get("to");
  if (typeof toRaw !== "string") return { ok: false, message: `--to is required: 1 to ${MAX_SEED_ADDRESSES} seed mailboxes that you own, comma separated.` };
  const to = [...new Set(toRaw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
  if (to.length < 1 || to.length > MAX_SEED_ADDRESSES) return { ok: false, message: `Give between 1 and ${MAX_SEED_ADDRESSES} different seed addresses.` };
  const bad = to.find((a) => !SEED.test(a) || a.length > 254);
  if (bad) return { ok: false, message: `"${bad}" is not a valid e-mail address.` };
  if (flags.get("i-own-these-mailboxes") !== true) return { ok: false, message: "Add --i-own-these-mailboxes to confirm every --to address is your own mailbox (this tool sends only to seed mailboxes you control)." };
  if (flags.get("confirm-send") !== true) return { ok: false, message: "Add --confirm-send to actually send. Without it nothing is sent." };
  const vRaw = flags.get("variants");
  let variants: Variant[] = [...VARIANTS];
  if (vRaw !== undefined) {
    if (typeof vRaw !== "string") return { ok: false, message: `--variants needs a list: ${VARIANTS.join(", ")}.` };
    const list = vRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const unknown = list.find((v) => !VARIANTS.includes(v as Variant));
    if (unknown || list.length === 0) return { ok: false, message: `Unknown variant "${unknown ?? ""}". Choose from: ${VARIANTS.join(", ")}.` };
    variants = [...new Set(list)] as Variant[];
  }
  const design = flags.get("design");
  if (design !== undefined && (typeof design !== "string" || !design)) return { ok: false, message: "--design needs the path of a saved design JSON file." };
  return { ok: true, mode: "send", to, variants, designFile: (design as string | undefined) ?? null };
}
