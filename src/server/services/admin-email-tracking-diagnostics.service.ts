import "server-only";
import { prisma } from "@/lib/db/prisma";
import { isLoopbackHost } from "@/lib/email/list-unsubscribe";
import { readUnsubscribeBaseUrl } from "@/lib/email/unsubscribe-config";
import { readTrackingConfig } from "@/lib/email/tracking";
import { safeDbErrorCodes } from "@/lib/email/tracking-diagnostics";
import { assertAdminActor } from "@/server/services/advance.service";

type Db = typeof prisma;
type Env = Record<string, string | undefined>;

/**
 * P15d: a READ-ONLY health check of e-mail tracking for an admin. It answers "is tracking configured, what public address will the pixel and links use, are the
 * tracking tables there, and has anything been prepared or recorded" without sending, writing or changing anything.
 *
 * What it returns, and nothing else: fixed status words, booleans, counts, the public HOST of NEXT_PUBLIC_APP_URL (a public value, never the full URL), UTC timestamps
 * of the newest tracked message / event, and fixed-format database error codes. It never reads or returns a secret, a token, DATABASE_URL, a recipient address, a campaign
 * name or a link. Every figure comes from a count / findFirst: there is no write, no raw SQL and no migration here (a source-guard test enforces that).
 */

export type SecretStatus = "valid" | "missing" | "weak" | "reused";
export type TableCheck = { available: boolean; dbCode?: string; sqlState?: string };

export type TrackingDiagnostics = {
  ok: true;
  checkedAt: string;
  config: {
    secret: SecretStatus;
    baseUrl: "valid" | "invalid";
    /** Switches are only meaningful when the secret and the base URL are valid; `null` otherwise. */
    opens: boolean | null;
    clicks: boolean | null;
    recovery: boolean | null;
    /** True when a campaign e-mail sent now would carry the pixel and tracking links (secret + base URL valid, opens or clicks on). */
    trackingActive: boolean;
    environment: "production" | "not-production";
  };
  origin: { host: string | null; https: boolean | null; loopback: boolean | null; publicHttps: boolean };
  tables: { trackedMessage: TableCheck; trackedLink: TableCheck; trackingEvent: TableCheck; trackingRollup: TableCheck; campaignUtmSlugColumn: TableCheck };
  trackedMessages: number | null;
  trackedLinks: number | null;
  events: { open: number | null; click: number | null };
  campaignsWithUtmSlug: number | null;
  lastTrackedMessageAt: string | null;
  lastEventAt: string | null;
};
export type TrackingDiagnosticsResult = TrackingDiagnostics | { ok: false; message: string };

const deny = { ok: false as const, message: "You are not authorised to do this." };

async function check<T>(run: () => Promise<T>): Promise<{ value: T | null; table: TableCheck }> {
  try {
    return { value: await run(), table: { available: true } };
  } catch (error) {
    return { value: null, table: { available: false, ...safeDbErrorCodes(error) } };
  }
}
const iso = (d: unknown) => (d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null);

export async function adminEmailTrackingDiagnostics(adminId: unknown, opts: { db?: Db; env?: Env; now?: Date } = {}): Promise<TrackingDiagnosticsResult> {
  const db = opts.db ?? prisma;
  const env = opts.env ?? process.env;
  let actor: string | null = null;
  try { actor = await assertAdminActor(db as unknown as Parameters<typeof assertAdminActor>[0], typeof adminId === "string" ? adminId : null); } catch { actor = null; }
  if (!actor) return deny;

  const cfg = readTrackingConfig(env);
  const base = readUnsubscribeBaseUrl(env);
  let host: string | null = null, https: boolean | null = null, loopback: boolean | null = null;
  if (base.ok) {
    const u = new URL(base.origin);
    host = u.host; https = u.protocol === "https:"; loopback = isLoopbackHost(u.hostname);
  }
  const secret: SecretStatus = cfg.ok ? "valid" : cfg.reason === "secret_missing" ? "missing" : cfg.reason === "secret_weak" ? "weak" : cfg.reason === "secret_reused" ? "reused" : "valid";

  const messages = await check<number>(() => db.emailTrackedMessage.count());
  const links = await check<number>(() => db.emailTrackedLink.count());
  const opens = await check<number>(() => db.emailTrackingEvent.count({ where: { type: "OPEN" } }));
  const clicks = await check<number>(() => db.emailTrackingEvent.count({ where: { type: "CLICK" } }));
  const rollup = await check<number>(() => db.emailTrackingRollup.count());
  const slug = await check<number>(() => db.emailCampaign.count({ where: { utmSlug: { not: null } } }));
  const lastMessage = await check<{ preparedAt: Date } | null>(() => db.emailTrackedMessage.findFirst({ orderBy: { preparedAt: "desc" }, select: { preparedAt: true } }));
  const lastEvent = await check<{ occurredAt: Date } | null>(() => db.emailTrackingEvent.findFirst({ orderBy: { occurredAt: "desc" }, select: { occurredAt: true } }));

  return {
    ok: true,
    checkedAt: (opts.now ?? new Date()).toISOString(),
    config: {
      secret,
      baseUrl: base.ok ? "valid" : "invalid",
      opens: cfg.ok ? cfg.opens : null,
      clicks: cfg.ok ? cfg.clicks : null,
      recovery: cfg.ok ? cfg.recovery : null,
      trackingActive: cfg.ok && (cfg.opens || cfg.clicks),
      environment: env.NODE_ENV === "production" ? "production" : "not-production",
    },
    origin: { host, https, loopback, publicHttps: base.ok && https === true && loopback === false },
    tables: { trackedMessage: messages.table, trackedLink: links.table, trackingEvent: opens.table.available ? clicks.table : opens.table, trackingRollup: rollup.table, campaignUtmSlugColumn: slug.table },
    trackedMessages: messages.value,
    trackedLinks: links.value,
    events: { open: opens.value, click: clicks.value },
    campaignsWithUtmSlug: slug.value,
    lastTrackedMessageAt: iso(lastMessage.value?.preparedAt),
    lastEventAt: iso(lastEvent.value?.occurredAt),
  };
}
