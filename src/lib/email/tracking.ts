/**
 * E-mail tracking rules (P15). PURE: no database and no network (only `node:crypto`), like recovery-link.ts. Server-side only.
 *
 * What it does, and what it deliberately does not:
 *  - Tokens are HMAC-signed with a DEDICATED secret (EMAIL_TRACKING_SECRET), domain-separated per purpose, so an open token can never be used as a
 *    click token and neither can be replayed as an unsubscribe or recovery token. The token names the recipient/reminder and the link ROW; the
 *    destination is never in the URL, so nothing in a tracking URL can be edited to point somewhere else (no open redirect).
 *  - Only links that point at THIS store (NEXT_PUBLIC_APP_URL origin) are ever wrapped. External links, mailto:, tel:, anchors, unsubscribe links,
 *    sign-in / account / reset / verify / order / api paths and any URL carrying a token-like query parameter are left exactly as written.
 *  - A P13/P14 recovery link is wrapped only when it is exactly the recovery path of that reminder's own kind. Its path and signed token are never altered; only the
 *    fixed utm query (source=email, medium=email, campaign=abandoned-cart|incomplete-checkout, content=h<hash>) is appended so GA4 and the first-party attribution
 *    can credit the visit. The recovery routes forward exactly that allowlisted set (readRecoveryUtm) to the page they already redirect to.
 *  - UTM parameters are added only to eligible store links of campaign e-mail, never over existing utm_* parameters, and never carry a recipient id.
 *  - Nothing here claims a person opened or clicked: see `classifyOrigin` and src/lib/analytics/email-metrics.ts.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { readUnsubscribeBaseUrl } from "@/lib/email/unsubscribe-config";
import { UNSUBSCRIBE_ROUTE_PREFIX } from "@/lib/email/unsubscribe-path";
import { RECOVERY_LINK_PREFIX } from "@/lib/email/recovery-link";
import { CHECKOUT_RECOVERY_LINK_PREFIX } from "@/lib/email/checkout-recovery-link";

type Env = Record<string, string | undefined>;

// ------------------------------------------------------------------------------------------------------------------------------------ scopes

export type RecoveryKind = "ABANDONED_CART" | "INCOMPLETE_CHECKOUT";
export const RECOVERY_KINDS: readonly RecoveryKind[] = ["ABANDONED_CART", "INCOMPLETE_CHECKOUT"];
/** "c:<campaign id>" | "r:ABANDONED_CART" | "r:INCOMPLETE_CHECKOUT". Keeps the three e-mail types apart everywhere. */
export type ScopeKey = string;
export const campaignScope = (campaignId: string): ScopeKey => `c:${campaignId}`;
export const recoveryScope = (kind: RecoveryKind): ScopeKey => `r:${kind}`;
const RECORD_ID = /^[A-Za-z0-9_-]{8,40}$/;

export function parseScope(scope: unknown): { type: "CAMPAIGN"; campaignId: string } | { type: "RECOVERY"; kind: RecoveryKind } | null {
  if (typeof scope !== "string") return null;
  if (scope.startsWith("c:") && RECORD_ID.test(scope.slice(2))) return { type: "CAMPAIGN", campaignId: scope.slice(2) };
  if (scope === "r:ABANDONED_CART" || scope === "r:INCOMPLETE_CHECKOUT") return { type: "RECOVERY", kind: scope.slice(2) as RecoveryKind };
  return null;
}

/** The fixed utm_campaign of a recovery reminder type. A marketing campaign uses its own `utmSlug`. */
export const RECOVERY_UTM_CAMPAIGN: Record<RecoveryKind, string> = { ABANDONED_CART: "abandoned-cart", INCOMPLETE_CHECKOUT: "incomplete-checkout" };

// ------------------------------------------------------------------------------------------------------------------------------------ config

export const TRACKING_SECRET_ENV = "EMAIL_TRACKING_SECRET";
const MIN_SECRET = 32;
const PLACEHOLDERS = new Set(["replace-with-a-long-random-string", "changeme", "secret", "password", "your-secret-here"]);
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

export type TrackingConfig =
  | { ok: true; secret: string; origin: string; nodeEnv: string | undefined; opens: boolean; clicks: boolean; recovery: boolean }
  | { ok: false; reason: "secret_missing" | "secret_weak" | "secret_reused" | "base_url_invalid" };

const flag = (v: string | undefined) => (v ?? "").trim().toLowerCase() !== "false";

/**
 * The tracking secret + public origin, or why tracking is off. There is NO fallback secret: without EMAIL_TRACKING_SECRET no e-mail carries a pixel or a
 * tracking link (UTM tagging of campaign links does not need it). The secret must not be a copy of any other secret or of a public value.
 * EMAIL_TRACK_OPENS / EMAIL_TRACK_CLICKS / EMAIL_TRACK_RECOVERY = "false" switch that part off (all default on).
 */
export function readTrackingConfig(env: Env = process.env): TrackingConfig {
  const raw = env[TRACKING_SECRET_ENV];
  if (typeof raw !== "string" || raw.trim() === "") return { ok: false, reason: "secret_missing" };
  const secret = raw.trim();
  if (secret.length < MIN_SECRET || CONTROL.test(secret) || PLACEHOLDERS.has(secret.toLowerCase()) || /^(.)\1+$/.test(secret)) return { ok: false, reason: "secret_weak" };
  const others = [env.EMAIL_UNSUBSCRIBE_SECRET, env.AUTH_SECRET, env.CRON_SECRET, env.SMTP_PASS, env.SMTP_PASS?.replace(/\s+/g, ""), ...Object.entries(env).filter(([k]) => k.startsWith("NEXT_PUBLIC_")).map(([, v]) => v)];
  if (others.some((o) => typeof o === "string" && o.trim() !== "" && o.trim() === secret)) return { ok: false, reason: "secret_reused" };
  const base = readUnsubscribeBaseUrl(env);
  if (!base.ok) return { ok: false, reason: "base_url_invalid" };
  return { ok: true, secret, origin: base.origin, nodeEnv: env.NODE_ENV, opens: flag(env.EMAIL_TRACK_OPENS), clicks: flag(env.EMAIL_TRACK_CLICKS), recovery: flag(env.EMAIL_TRACK_RECOVERY) };
}

// ------------------------------------------------------------------------------------------------------------------------------------ tokens

export type TrackingSubject = { code: "r" | "m"; id: string }; // r = campaign recipient, m = recovery e-mail
export type TrackingTokenType = "open" | "click";
const CONTEXT: Record<TrackingTokenType, string> = { open: "giftpacific:email-open:v1", click: "giftpacific:email-click:v1" };
export const TRACKING_ROUTE_PREFIX = { open: "/api/email/t/o/", click: "/api/email/t/c/" } as const;
const TOKEN = /^[A-Za-z0-9_-]{8,200}\.[A-Za-z0-9_-]{43}$/;

const sign = (secret: string, type: TrackingTokenType, payload: string) => createHmac("sha256", secret).update(`${CONTEXT[type]}\n${payload}`).digest("base64url");

export function createTrackingToken(secret: string, type: TrackingTokenType, subject: TrackingSubject, linkId: string | null): string | null {
  if ((subject.code !== "r" && subject.code !== "m") || !RECORD_ID.test(subject.id)) return null;
  if (type === "click" ? !linkId || !RECORD_ID.test(linkId) : linkId !== null) return null;
  const payload = `${subject.code}|${subject.id}|${linkId ?? "-"}`;
  return `${Buffer.from(payload, "utf8").toString("base64url")}.${sign(secret, type, payload)}`;
}

/** The subject (and link) a token names, or null for anything forged, truncated, re-typed or malformed. Constant-time signature comparison. */
export function verifyTrackingToken(secret: string, type: TrackingTokenType, token: unknown): { subject: TrackingSubject; linkId: string | null } | null {
  if (typeof token !== "string" || !TOKEN.test(token)) return null;
  const [body, sig] = token.split(".");
  let payload: string;
  try { payload = Buffer.from(body, "base64url").toString("utf8"); } catch { return null; }
  if (Buffer.from(payload, "utf8").toString("base64url") !== body) return null; // not canonical base64url
  const expected = Buffer.from(sign(secret, type, payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const parts = payload.split("|");
  if (parts.length !== 3 || (parts[0] !== "r" && parts[0] !== "m") || !RECORD_ID.test(parts[1])) return null;
  if (type === "click") return RECORD_ID.test(parts[2]) ? { subject: { code: parts[0], id: parts[1] }, linkId: parts[2] } : null;
  return parts[2] === "-" ? { subject: { code: parts[0], id: parts[1] }, linkId: null } : null;
}

export const trackingUrl = (origin: string, type: TrackingTokenType, token: string) => `${origin}${TRACKING_ROUTE_PREFIX[type]}${token}`;

// ------------------------------------------------------------------------------------------------------------------------------------ links

const SENSITIVE_PATH = /^\/(?:api|login|logout|register|signup|sign-in|forgot|reset|verify|auth|oauth|account|admin|orders?|track|invoice|payment)(?:\/|$)/i;
const SENSITIVE_PARAM = /^(?:token|key|code|sig|signature|secret|password|pass|auth|session|otp|hash|reset|access_token|id_token|jwt|nonce)$/i;

export type LinkVerdict =
  | { track: true; kind: "LINK" | "RECOVERY"; url: URL }
  | { track: false; reason: "invalid" | "scheme" | "external" | "credentials" | "unsubscribe" | "tracking" | "recovery_not_allowed" | "sensitive_path" | "sensitive_query" | "placeholder" };

/**
 * P15e: the configured store origin, and the ONE alternative spelling of it that is accepted: the same host with a leading "www." added or removed (and an optional
 * trailing dot), same scheme (https) and same port. `https://www.shop.test/x` is the same site as `https://shop.test/x`. Nothing else is: not another subdomain, not a
 * look-alike (`shop.test.evil.org`, `wwwshop.test`), not another port, not http. The URL is returned re-pointed at the CONFIGURED origin (path, query and fragment intact),
 * so everything stored and everything redirected to is on the configured origin and still passes the strict `isSafeDestination` check unchanged.
 */
function toConfiguredOrigin(u: URL, origin: string): URL | null {
  let o: URL;
  try { o = new URL(origin); } catch { return null; }
  if (o.protocol !== "https:" || u.protocol !== "https:" || u.port !== o.port) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, "");
  const own = o.hostname.toLowerCase();
  if (!(host === own || host === `www.${own}` || `www.${host}` === own)) return null;
  const c = new URL(u.href);
  c.hostname = o.hostname; c.port = o.port;
  return c.origin === o.origin ? c : null; // set on a copy: a path such as //evil.org can never be re-read as a host
}

/** Decides whether ONE href may be wrapped / tagged. `recoveryKind` is set for a P13/P14 reminder and allows exactly that reminder's own recovery path. */
export function classifyLink(rawHref: string, ctx: { origin: string; nodeEnv: string | undefined; recoveryKind?: RecoveryKind | null }): LinkVerdict {
  const href = rawHref.trim();
  if (!href || href.length > 2000 || CONTROL.test(href) || /\s/.test(href)) return { track: false, reason: "invalid" };
  if (href.includes("{{") || href.includes("}}")) return { track: false, reason: "placeholder" };
  if (/^(?:mailto:|tel:|sms:|javascript:|data:|#)/i.test(href)) return { track: false, reason: "scheme" };
  let u: URL;
  try {
    // P15e: a root-relative ("/products/x") or protocol-relative ("//shop.test/x") href is resolved against the configured origin; whatever it resolves to is then judged
    // like any other URL (so "//evil.org/x" and "/\\evil.org" resolve to another host and stay external). A path without a leading slash ("x/y", "../x") is ambiguous: invalid.
    if (href.startsWith("/")) {
      if (href.includes("\\")) return { track: false, reason: "invalid" };
      u = new URL(href, ctx.origin);
    } else u = new URL(href);
  } catch { return { track: false, reason: "invalid" }; }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ctx.nodeEnv !== "production")) return { track: false, reason: "scheme" };
  if (u.origin !== ctx.origin) {
    const sameSite = toConfiguredOrigin(u, ctx.origin);
    if (!sameSite) return { track: false, reason: "external" };
    if (u.username || u.password) return { track: false, reason: "credentials" };
    // A recovery link is only ever tracked exactly as it was issued (on the configured origin); a spelling variant of it is left alone, as before.
    if (u.pathname.startsWith(RECOVERY_LINK_PREFIX) || u.pathname.startsWith(CHECKOUT_RECOVERY_LINK_PREFIX)) return { track: false, reason: "external" };
    u = sameSite;
  }
  if (u.username || u.password) return { track: false, reason: "credentials" };
  if (u.pathname.startsWith(UNSUBSCRIBE_ROUTE_PREFIX)) return { track: false, reason: "unsubscribe" };
  if (u.pathname.startsWith("/api/email/t/")) return { track: false, reason: "tracking" };
  const recoveryPrefix = u.pathname.startsWith(RECOVERY_LINK_PREFIX) ? "ABANDONED_CART" : u.pathname.startsWith(CHECKOUT_RECOVERY_LINK_PREFIX) ? "INCOMPLETE_CHECKOUT" : null;
  if (recoveryPrefix) {
    // A recovery link is tracked only inside its own reminder type, only with no query or fragment (exactly as it was issued) and unchanged.
    return ctx.recoveryKind === recoveryPrefix && !u.search && !u.hash ? { track: true, kind: "RECOVERY", url: u } : { track: false, reason: "recovery_not_allowed" };
  }
  if (SENSITIVE_PATH.test(u.pathname)) return { track: false, reason: "sensitive_path" };
  for (const key of u.searchParams.keys()) if (SENSITIVE_PARAM.test(key)) return { track: false, reason: "sensitive_query" };
  return { track: true, kind: "LINK", url: u };
}

export const destinationHashOf = (url: string): string => createHash("sha256").update(url).digest("hex");

/** Appends utm_source/medium/campaign/content to `url` WITHOUT touching anything that is already there. Returns the url unchanged if it already carries any of those utm keys. */
export function appendUtm(url: URL, p: { campaign: string; content: string }): string {
  const has = ["utm_source", "utm_medium", "utm_campaign"].some((k) => url.searchParams.has(k));
  if (has) return url.href;
  const clean = (v: string) => v.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  const camp = clean(p.campaign);
  if (!camp) return url.href;
  const add = `utm_source=email&utm_medium=email&utm_campaign=${encodeURIComponent(camp)}&utm_content=${encodeURIComponent(clean(p.content))}`;
  const href = url.href;
  const hashAt = href.indexOf("#");
  const head = hashAt === -1 ? href : href.slice(0, hashAt);
  const tail = hashAt === -1 ? "" : href.slice(hashAt);
  return `${head}${head.includes("?") ? (head.endsWith("?") || head.endsWith("&") ? "" : "&") : "?"}${add}${tail}`;
}

/**
 * The utm parameters a recovery redirect may forward, or [] when the request does not carry EXACTLY the set a tracked recovery link carries: source=email, medium=email,
 * the campaign constant of that reminder type, and a utm_content of the form h<8 hex digits>. Nothing else from the request is ever copied (no free-form value, no other
 * key), so forwarding cannot be abused to put arbitrary text into a redirect.
 */
export function readRecoveryUtm(searchParams: URLSearchParams, kind: RecoveryKind): [string, string][] {
  const content = searchParams.get("utm_content") ?? "";
  if (searchParams.get("utm_source") !== "email" || searchParams.get("utm_medium") !== "email" || searchParams.get("utm_campaign") !== RECOVERY_UTM_CAMPAIGN[kind] || !/^h[0-9a-f]{8}$/.test(content)) return [];
  return [["utm_source", "email"], ["utm_medium", "email"], ["utm_campaign", RECOVERY_UTM_CAMPAIGN[kind]], ["utm_content", content]];
}

/** The utm_content of a link: stable, derived from the destination, identical for every recipient and every send. */
export const utmContentOf = (baseHash: string) => `h${baseHash.slice(0, 8)}`;

// ------------------------------------------------------------------------------------------------------------------------------------ HTML / text rewriting

const decodeAttr = (v: string) => v.replace(/&amp;/gi, "&").replace(/&quot;/gi, '"').replace(/&#0*39;|&apos;/gi, "'").replace(/&lt;/gi, "<").replace(/&gt;/gi, ">");
const encodeAttr = (v: string) => v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const ANCHOR = /(<a\b[^>]*?\shref\s*=\s*)("([^"]*)"|'([^']*)')/gi;

/** Calls `fn(decodedHref)` for every `<a href>`; a returned string replaces the href (re-encoded), null keeps the original text byte for byte. */
export function rewriteAnchors(html: string, fn: (href: string) => string | null): string {
  return html.replace(ANCHOR, (whole, head: string, quoted: string, dq: string | undefined, sq: string | undefined) => {
    const next = fn(decodeAttr(dq ?? sq ?? ""));
    return next === null ? whole : `${head}"${encodeAttr(next)}"`;
  });
}

const BARE_URL = /https?:\/\/[^\s<>"'`]+/gi;
/** Same for bare URLs in a plain-text body (trailing sentence punctuation is not part of the URL). */
export function rewriteTextUrls(text: string, fn: (url: string) => string | null): string {
  return text.replace(BARE_URL, (m) => {
    const trail = /[.,;:!?)\]]+$/.exec(m)?.[0] ?? "";
    const core = trail ? m.slice(0, -trail.length) : m;
    const next = fn(core);
    return (next ?? core) + trail;
  });
}

/** The open-tracking pixel, inserted before </body> (or appended). 1x1, no display:none (some clients skip hidden images and filters penalise it). */
export function insertPixel(html: string, pixelUrl: string): string {
  const img = `<img src="${encodeAttr(pixelUrl)}" width="1" height="1" alt="" border="0" style="display:block;border:0;width:1px;height:1px;">`;
  const at = html.search(/<\/body\s*>/i);
  return at === -1 ? html + img : html.slice(0, at) + img + html.slice(at);
}

// ------------------------------------------------------------------------------------------------------------------------------------ origin

export type EventOrigin = "UNCLASSIFIED" | "LIKELY_PROXY" | "LIKELY_AUTOMATED";
const PROXY_UA = /googleimageproxy|ggpht\.com|yahoomailproxy|yahoo! slurp|via\s+ggpht/i;
const AUTOMATED_UA = /bot\b|crawler|spider|scanner|preview|headless|python-requests|python-urllib|curl\/|wget\/|libwww|go-http-client|java\/|httpclient|apache-http|node-fetch|axios\/|proofpoint|mimecast|barracuda|safelinks|symantec|trendmicro|fireeye|forcepoint|urlscan|slackbot|facebookexternalhit|whatsapp|telegrambot|linkedinbot|twitterbot/i;
/** A request within this many seconds of the SMTP acceptance is labelled automated. The comparison is made INSIDE PostgreSQL on its own clock (see recordTrackingEvent), never here. */
export const AUTOMATED_WITHIN_SECONDS = 3;

/**
 * A heuristic LABEL for a request from its user agent, never a verdict on a person. Known proxy and scanner signatures are flagged. Apple Mail Privacy Protection
 * prefetches through Apple's proxy with an ordinary user agent and cannot be identified here, so its opens stay UNCLASSIFIED and make open counts too high. A missing
 * user agent is treated as automated. The "within 3 seconds of sending" rule is NOT applied here: it needs two timestamps, and both are database-clock values, so it
 * runs in the event INSERT (an application clock, which may differ by minutes between the Local PC and Vercel, never takes part in classification).
 */
export function classifyOrigin(input: { userAgent: string | null | undefined }): EventOrigin {
  const ua = (input.userAgent ?? "").trim();
  if (!ua) return "LIKELY_AUTOMATED";
  if (PROXY_UA.test(ua)) return "LIKELY_PROXY";
  if (AUTOMATED_UA.test(ua)) return "LIKELY_AUTOMATED";
  return "UNCLASSIFIED";
}

/** 1x1 transparent GIF. */
export const TRANSPARENT_GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

/** A readable, stable slug for a campaign's utm_campaign: the cleaned name plus the tail of its id (unique, and the name can change later without affecting it). */
export function makeUtmSlug(name: string, campaignId: string): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  const tail = campaignId.replace(/[^a-z0-9]/gi, "").toLowerCase().slice(-8);
  return `${base || "campaign"}-${tail}`;
}

/**
 * The last check before a click redirect: https (http only outside production), THIS store's origin, no credentials. It runs even though the destination
 * came from our own signed link row, so a corrupted or tampered row can never turn the redirect into an open redirect.
 */
export function isSafeDestination(destination: unknown, ctx: { origin: string; nodeEnv: string | undefined }): destination is string {
  if (typeof destination !== "string" || destination.length === 0 || destination.length > 2200 || CONTROL.test(destination) || /\s/.test(destination)) return false;
  let u: URL;
  try { u = new URL(destination); } catch { return false; }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && ctx.nodeEnv !== "production")) return false;
  return u.origin === ctx.origin && !u.username && !u.password;
}

/** Raw events stored per recipient per type (open / click): a bot hammering a pixel cannot grow the table without bound. A recipient that reaches it is reported as "capped". */
export const MAX_EVENTS_PER_SUBJECT = 200;
