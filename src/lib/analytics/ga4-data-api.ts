/**
 * GA4 Data API client (P15), READ-ONLY. Reports campaign-level website figures for e-mail traffic: sessions, product views, add-to-cart, begin-checkout, purchases and
 * revenue, filtered by utm_medium=email and the campaign's utm_campaign. No dependency: the service-account JWT is signed with node:crypto and the REST API is called
 * with fetch. It only READS GA4; it cannot create events, so it can never duplicate a purchase, and it does not touch the site's GA4 tag or consent mode.
 *
 * Credentials come ONLY from server environment variables (never NEXT_PUBLIC_*): GA4_PROPERTY_ID, GA4_SERVICE_ACCOUNT_EMAIL, GA4_SERVICE_ACCOUNT_PRIVATE_KEY.
 * They are never logged and never part of an error message: failures are fixed codes. No personal data is sent: only the campaign slug and date range.
 *
 * UNVERIFIED against a live property: the dimension/metric names below follow the GA4 Data API (v1beta) documentation as known when this was written. Check the first
 * real report in GA4 (Admin > Property > Data API quota / a manual exploration of the same campaign) before relying on the numbers.
 */
import { createSign } from "node:crypto";

type Env = Record<string, string | undefined>;
export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export type Ga4Config = { ok: true; propertyId: string; clientEmail: string; privateKey: string } | { ok: false; reason: "not_configured" };

export function readGa4DataConfig(env: Env = process.env): Ga4Config {
  const propertyId = (env.GA4_PROPERTY_ID ?? "").trim();
  const clientEmail = (env.GA4_SERVICE_ACCOUNT_EMAIL ?? "").trim();
  const key = (env.GA4_SERVICE_ACCOUNT_PRIVATE_KEY ?? "").trim().replace(/\\n/g, "\n");
  if (!/^\d{4,15}$/.test(propertyId) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clientEmail) || !key.includes("BEGIN PRIVATE KEY")) return { ok: false, reason: "not_configured" };
  return { ok: true, propertyId, clientEmail, privateKey: key };
}

export type Ga4Failure = "not_configured" | "auth_failed" | "forbidden" | "quota" | "request_failed" | "bad_response";
export class Ga4Error extends Error { constructor(readonly code: Ga4Failure) { super(code); } }

const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const b64 = (v: string | Buffer) => Buffer.from(v).toString("base64url");

async function accessToken(cfg: Extract<Ga4Config, { ok: true }>, fetchImpl: Fetch, nowSeconds: number): Promise<string> {
  const header = b64(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64(JSON.stringify({ iss: cfg.clientEmail, scope: SCOPE, aud: TOKEN_URL, iat: nowSeconds, exp: nowSeconds + 3000 }));
  let signature: string;
  try { signature = createSign("RSA-SHA256").update(`${header}.${claims}`).sign(cfg.privateKey).toString("base64url"); } catch { throw new Ga4Error("auth_failed"); }
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${header}.${claims}.${signature}`, signal: AbortSignal.timeout(15_000),
  });
  const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null;
  if (!res.ok || typeof body?.access_token !== "string") throw new Ga4Error("auth_failed");
  return body.access_token;
}

type Row = { dimensionValues?: { value?: string }[]; metricValues?: { value?: string }[] };
async function runReport(cfg: Extract<Ga4Config, { ok: true }>, token: string, body: unknown, fetchImpl: Fetch): Promise<Row[]> {
  const res = await fetchImpl(`https://analyticsdata.googleapis.com/v1beta/properties/${cfg.propertyId}:runReport`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401) throw new Ga4Error("auth_failed");
  if (res.status === 403) throw new Ga4Error("forbidden");
  if (res.status === 429) throw new Ga4Error("quota");
  if (!res.ok) throw new Ga4Error("request_failed");
  const json = (await res.json().catch(() => null)) as { rows?: unknown } | null;
  if (!json || (json.rows !== undefined && !Array.isArray(json.rows))) throw new Ga4Error("bad_response");
  return (json.rows ?? []) as Row[];
}

const num = (v: string | undefined) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
export const FUNNEL_EVENTS = ["view_item", "add_to_cart", "begin_checkout", "purchase"] as const;

export type Ga4CampaignMetrics = {
  sessions: number; transactions: number; purchaseRevenue: number;
  events: Record<(typeof FUNNEL_EVENTS)[number], { count: number; users: number }>;
  note: string;
};

/** Campaign-level report for utm_medium=email + utm_campaign=<campaign>, between two YYYY-MM-DD dates (inclusive). */
export async function fetchCampaignMetrics(input: { campaign: string; startDate: string; endDate: string; env?: Env; fetch?: Fetch; nowSeconds?: number }): Promise<Ga4CampaignMetrics> {
  const cfg = readGa4DataConfig(input.env);
  if (!cfg.ok) throw new Ga4Error("not_configured");
  const fetchImpl: Fetch = input.fetch ?? ((url, init) => fetch(url, init) as never);
  const token = await accessToken(cfg, fetchImpl, input.nowSeconds ?? Math.floor(Date.now() / 1000));
  const dateRanges = [{ startDate: input.startDate, endDate: input.endDate }];
  const campaignFilter = [
    { filter: { fieldName: "sessionCampaignName", stringFilter: { matchType: "EXACT", value: input.campaign, caseSensitive: true } } },
    { filter: { fieldName: "sessionMedium", stringFilter: { matchType: "EXACT", value: "email", caseSensitive: true } } },
  ];
  const sessions = await runReport(cfg, token, {
    dateRanges, dimensions: [{ name: "sessionCampaignName" }], metrics: [{ name: "sessions" }, { name: "transactions" }, { name: "purchaseRevenue" }],
    dimensionFilter: { andGroup: { expressions: campaignFilter } }, limit: 10,
  }, fetchImpl);
  const events = await runReport(cfg, token, {
    dateRanges, dimensions: [{ name: "eventName" }], metrics: [{ name: "eventCount" }, { name: "totalUsers" }],
    dimensionFilter: { andGroup: { expressions: [...campaignFilter, { filter: { fieldName: "eventName", inListFilter: { values: [...FUNNEL_EVENTS] } } }] } }, limit: 20,
  }, fetchImpl);

  const out: Ga4CampaignMetrics = {
    sessions: 0, transactions: 0, purchaseRevenue: 0,
    events: { view_item: { count: 0, users: 0 }, add_to_cart: { count: 0, users: 0 }, begin_checkout: { count: 0, users: 0 }, purchase: { count: 0, users: 0 } },
    note: "GA4 figures: session-based attribution, subject to GA4 processing delay, thresholding and the visitors' analytics consent. Revenue is in the GA4 property's currency.",
  };
  for (const r of sessions) { out.sessions += num(r.metricValues?.[0]?.value); out.transactions += num(r.metricValues?.[1]?.value); out.purchaseRevenue += num(r.metricValues?.[2]?.value); }
  for (const r of events) {
    const name = r.dimensionValues?.[0]?.value as (typeof FUNNEL_EVENTS)[number] | undefined;
    if (name && (FUNNEL_EVENTS as readonly string[]).includes(name)) { out.events[name].count += num(r.metricValues?.[0]?.value); out.events[name].users += num(r.metricValues?.[1]?.value); }
  }
  out.purchaseRevenue = Math.round(out.purchaseRevenue * 100) / 100;
  return out;
}
