import "server-only";
import { prisma } from "@/lib/db/prisma";
import { Ga4Error, fetchCampaignMetrics, readGa4DataConfig, type Fetch } from "@/lib/analytics/ga4-data-api";
import { RECOVERY_UTM_CAMPAIGN, parseScope } from "@/lib/email/tracking";
import { assertAdminActor } from "@/server/services/advance.service";
import { logServerWarning } from "@/lib/logger";

type Db = typeof prisma;

export const GA4_MESSAGES: Record<string, string> = {
  not_configured: "GA4 reporting is not configured: set GA4_PROPERTY_ID, GA4_SERVICE_ACCOUNT_EMAIL and GA4_SERVICE_ACCOUNT_PRIVATE_KEY on the server.",
  auth_failed: "Google rejected the service-account credentials. Check GA4_SERVICE_ACCOUNT_EMAIL and GA4_SERVICE_ACCOUNT_PRIVATE_KEY.",
  forbidden: "The service account has no access to this GA4 property. Add its e-mail as a Viewer in GA4 > Admin > Property access management, and enable the Google Analytics Data API.",
  quota: "Google Analytics reporting is rate-limited right now. Try again later.",
  request_failed: "Google Analytics could not be reached. Try again later.",
  bad_response: "Google Analytics returned an unexpected answer. Nothing was saved.",
  no_campaign: "Nothing to report yet: no e-mail with a utm_campaign has been sent for this (a campaign needs a tracked send; a reminder type needs a reminder sent with tracking).",
  invalid: "Unknown campaign or e-mail type.",
  forbidden_admin: "You are not authorised to do this.",
};

const day = (d: Date) => d.toISOString().slice(0, 10);

/**
 * "Refresh from GA4": fetches the campaign-level report once, on an admin's click, and stores the aggregates (no personal data) as the scope's latest snapshot.
 * It runs only on demand: there is no schedule, and it never touches sending, recovery, the queue or the website's tracking.
 */
export async function adminRefreshGa4Snapshot(adminId: unknown, scopeInput: unknown, opts: { db?: Db; env?: Record<string, string | undefined>; fetch?: Fetch; now?: Date } = {}): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const db = opts.db ?? prisma;
  const now = opts.now ?? new Date();
  let actor: string | null = null;
  try { actor = await assertAdminActor(db as unknown as Parameters<typeof assertAdminActor>[0], typeof adminId === "string" ? adminId : null); } catch { actor = null; }
  if (!actor) return { ok: false, code: "forbidden_admin", message: GA4_MESSAGES.forbidden_admin };
  const scope = parseScope(scopeInput);
  if (!scope) return { ok: false, code: "invalid", message: GA4_MESSAGES.invalid };
  if (!readGa4DataConfig(opts.env).ok) return { ok: false, code: "not_configured", message: GA4_MESSAGES.not_configured };

  let campaign: string, start: Date;
  if (scope.type === "CAMPAIGN") {
    const c = await db.emailCampaign.findUnique({ where: { id: scope.campaignId }, select: { utmSlug: true, startedAt: true, createdAt: true } });
    if (!c) return { ok: false, code: "invalid", message: GA4_MESSAGES.invalid };
    if (!c.utmSlug) return { ok: false, code: "no_campaign", message: GA4_MESSAGES.no_campaign };
    campaign = c.utmSlug; start = c.startedAt ?? c.createdAt;
  } else {
    // From the first reminder of this type that was sent WITH tracking (the earliest day its links could carry utm parameters): no fixed look-back window.
    const first = await db.emailTrackedMessage.findFirst({ where: { scopeKey: `r:${scope.kind}` }, orderBy: { preparedAt: "asc" }, select: { preparedAt: true } });
    if (!first) return { ok: false, code: "no_campaign", message: GA4_MESSAGES.no_campaign };
    campaign = RECOVERY_UTM_CAMPAIGN[scope.kind]; start = first.preparedAt;
  }
  const startDate = day(start), endDate = day(now);
  try {
    const metrics = await fetchCampaignMetrics({ campaign, startDate, endDate, ...(opts.env ? { env: opts.env } : {}), ...(opts.fetch ? { fetch: opts.fetch } : {}) });
    const key = typeof scopeInput === "string" ? scopeInput : "";
    await db.emailGa4Snapshot.upsert({
      where: { scopeKey: key }, update: { metrics: metrics as never, rangeFrom: start, rangeTo: now, fetchedAt: now },
      create: { scopeKey: key, metrics: metrics as never, rangeFrom: start, rangeTo: now, fetchedAt: now },
    });
    return { ok: true };
  } catch (error) {
    const code = error instanceof Ga4Error ? error.code : "request_failed";
    logServerWarning("email_ga4.refresh_failed", "GA4 report could not be refreshed", { code });
    return { ok: false, code, message: GA4_MESSAGES[code] ?? GA4_MESSAGES.request_failed };
  }
}
