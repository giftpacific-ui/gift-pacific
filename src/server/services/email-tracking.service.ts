import "server-only";
import { randomBytes } from "node:crypto";
import { prisma } from "@/lib/db/prisma";
import { CAMPAIGN_JOB_KIND } from "@/lib/email/campaign-dispatch-rules";
import { RECOVERY_JOB_KIND } from "@/lib/email/recovery-rules";
import { INCOMPLETE_CHECKOUT_JOB_KIND } from "@/lib/email/incomplete-checkout-recovery-rules";
import { readUnsubscribeBaseUrl } from "@/lib/email/unsubscribe-config";
import {
  MAX_EVENTS_PER_SUBJECT, RECOVERY_UTM_CAMPAIGN, appendUtm, campaignScope, classifyLink, classifyOrigin, createTrackingToken, destinationHashOf, insertPixel, makeUtmSlug, parseScope,
  readTrackingConfig, recoveryScope, rewriteAnchors, rewriteTextUrls, trackingUrl, utmContentOf, type RecoveryKind, type TrackingSubject,
} from "@/lib/email/tracking";
import { logServerWarning } from "@/lib/logger";
import { LINK_REASONS, logTrackingDiagnostic, safeDbErrorCodes } from "@/lib/email/tracking-diagnostics";

type Db = typeof prisma;
type Env = Record<string, string | undefined>;

/**
 * E-mail tracking, server side (P15). Two entry points and one housekeeping function, and NOTHING here can stop an e-mail or a visitor:
 *
 *  - prepareTrackedMessage: called by the EXISTING queue worker right after the pre-send gate has passed and before SMTP. It adds UTM parameters (campaign e-mail),
 *    wraps eligible store links and appends the open pixel. It never throws and returns null on any problem, in which case the message is sent exactly as queued.
 *    It reads and writes only tracking tables (and EmailCampaign.utmSlug); consent, suppression, unsubscribe, the P13/P14 locks and claims are not touched.
 *  - recordTrackingEvent: called by the open/click routes. Best effort; a failure is logged with a fixed code and the route still answers normally.
 *  - markTrackedMessageSent: called by the worker right after SMTP acceptance; stamps the database clock on the tracked message only.
 *  - purgeOldTrackingEvents: called from the queue's existing housekeeping (no new cron). 400-day retention, whole messages at a time, exact rollup in the same transaction.
 */

export const TRACKING_RETENTION_DAYS = 400;
/** Messages rolled up and purged per housekeeping call (a backlog drains over successive runs). Each message is purged WHOLE: all its events at once. */
export const PURGE_BATCH_MESSAGES = 200;

const newId = () => `ev${randomBytes(12).toString("base64url")}`;

// ---------------------------------------------------------------------------------------------------------------------------- campaign utm slug

/** The campaign's stable utm_campaign, assigned once (`utmSlug IS NULL` guard) and never changed. Returns null when it cannot be read or assigned. */
async function ensureUtmSlug(db: Db, campaign: { id: string; name: string; utmSlug: string | null }): Promise<string | null> {
  if (campaign.utmSlug) return campaign.utmSlug;
  const slug = makeUtmSlug(campaign.name, campaign.id);
  try {
    await db.emailCampaign.updateMany({ where: { id: campaign.id, utmSlug: null }, data: { utmSlug: slug } });
    const row = await db.emailCampaign.findUnique({ where: { id: campaign.id }, select: { utmSlug: true } });
    return row?.utmSlug ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------- prepare (worker)

export type PreparedMessage = { html?: string; text: string };

/**
 * UTM + tracking links + pixel for ONE job that already passed its gate. `null` = leave the message exactly as queued (not a marketing/recovery job, tracking not
 * configured for it, or anything went wrong).
 */
export async function prepareTrackedMessage(job: { id: string; kind: string; text: string; html?: string | null }, opts: { db?: Db; env?: Env } = {}): Promise<PreparedMessage | null> {
  try {
    const db = opts.db ?? prisma;
    const env = opts.env ?? process.env;
    const isCampaign = job.kind === CAMPAIGN_JOB_KIND;
    const isRecovery = job.kind === RECOVERY_JOB_KIND || job.kind === INCOMPLETE_CHECKOUT_JOB_KIND;
    if (!isCampaign && !isRecovery) return null; // transactional e-mail is never touched

    // P15d: every early exit below says why (fixed code only; see lib/email/tracking-diagnostics.ts). Behaviour is unchanged.
    const diag = (code: Parameters<typeof logTrackingDiagnostic>[1], error?: unknown, links?: { anchors: number; excluded: Partial<Record<(typeof LINK_REASONS)[number], number>> }) => { logTrackingDiagnostic("prepare", code, { jobId: job.id, jobKind: job.kind, ...(error !== undefined ? { error } : {}), ...(links ?? {}) }); };
    const base = readUnsubscribeBaseUrl(env);
    if (!base.ok) { diag("base_url_invalid"); return null; }
    const cfg = readTrackingConfig(env);
    const trackingOn = cfg.ok;
    if (!cfg.ok) diag(cfg.reason); // secret_missing | secret_weak | secret_reused (UTM tagging of campaign links still happens; no pixel and no tracking links)

    let scopeKey: string, utmCampaign: string | null, subject: TrackingSubject, campaignId: string | null = null, recoveryKind: RecoveryKind | null = null;
    if (isCampaign) {
      const recipient = await db.emailCampaignRecipient.findFirst({ where: { emailJobId: job.id }, select: { id: true, campaignId: true } });
      if (!recipient) { diag("campaign_recipient_missing"); return null; }
      const campaign = await db.emailCampaign.findUnique({ where: { id: recipient.campaignId }, select: { id: true, name: true, utmSlug: true } });
      if (!campaign) { diag("campaign_missing"); return null; }
      utmCampaign = await ensureUtmSlug(db, campaign);
      if (!utmCampaign) { diag("utm_slug_missing"); return null; } // no stable slug = no tagging and no tracking for this e-mail (it is simply sent as queued)
      scopeKey = campaignScope(campaign.id); campaignId = campaign.id; subject = { code: "r", id: recipient.id };
    } else {
      const rec = await db.recoveryEmail.findFirst({ where: { emailJobId: job.id }, select: { id: true, kind: true } });
      if (!rec || (rec.kind !== "ABANDONED_CART" && rec.kind !== "INCOMPLETE_CHECKOUT")) { diag("recovery_email_missing"); return null; }
      recoveryKind = rec.kind;
      if (!(trackingOn && cfg.recovery)) return null; // recovery e-mail changes ONLY when tracking is configured and enabled for it
      utmCampaign = RECOVERY_UTM_CAMPAIGN[rec.kind];
      scopeKey = recoveryScope(rec.kind); subject = { code: "m", id: rec.id };
    }

    const ctx = { origin: base.origin, nodeEnv: env.NODE_ENV, recoveryKind };
    let clicksOn = trackingOn && cfg.clicks;
    let opensOn = trackingOn && cfg.opens;

    // 0. Stamp the message with the DATABASE clock. Without that row no pixel and no tracking link is added (the e-mail still carries its UTM parameters).
    if (clicksOn || opensOn) {
      try {
        await db.$executeRaw`
          INSERT INTO "EmailTrackedMessage" ("subjectId", "scopeKey", "recipientId", "recoveryEmailId", "preparedAt")
          VALUES (${subject.id}::text, ${scopeKey}::text, ${subject.code === "r" ? subject.id : null}::text, ${subject.code === "m" ? subject.id : null}::text, (clock_timestamp() AT TIME ZONE 'UTC'))
          ON CONFLICT ("subjectId") DO NOTHING`;
      } catch (error) {
        clicksOn = false; opensOn = false;
        diag("tracked_message_insert_failed", error);
      }
    }

    // 1. Collect the eligible links of the HTML body (the unit of tracking).
    type Found = { href: string; kind: "LINK" | "RECOVERY"; hash: string; destination: string };
    const found = new Map<string, Found>();
    const excluded: Partial<Record<(typeof LINK_REASONS)[number], number>> = {}; // P15e: counts per fixed reason, for the "no trackable links" diagnostic; never a URL
    let tallying = false;
    const inspect = (rawHref: string): Found | null => {
      const v = classifyLink(rawHref, ctx);
      if (!v.track) { if (tallying) excluded[v.reason] = (excluded[v.reason] ?? 0) + 1; return null; }
      const hash = destinationHashOf(v.url.href);
      // Every tracked store link, a recovery link included, carries the fixed utm set (never over an existing one). A recovery link's path and signed token are
      // untouched; the recovery routes forward exactly this allowlisted query to the page they already redirect to (see readRecoveryUtm).
      const destination = appendUtm(v.url, { campaign: utmCampaign as string, content: utmContentOf(hash) });
      return { href: rawHref, kind: v.kind, hash, destination };
    };
    const html = job.html ?? null;
    let anchors = 0;
    if (html) { tallying = true; rewriteAnchors(html, (href) => { anchors++; const f = inspect(href); if (f) found.set(f.hash, f); return null; }); tallying = false; }
    if (html && clicksOn && found.size === 0) diag("no_trackable_links", undefined, { anchors, excluded });

    // 2. Persist the links (best effort) and read their ids back. Only links with a persisted row are ever wrapped.
    const linkIds = new Map<string, string>();
    if (clicksOn && found.size > 0) {
      try {
        const rows = [...found.values()].map((f) => ({ scopeKey, campaignId, destinationHash: f.hash, destination: f.destination }));
        await db.emailTrackedLink.createMany({ data: rows, skipDuplicates: true });
        const saved = await db.emailTrackedLink.findMany({ where: { scopeKey, destinationHash: { in: [...found.keys()] } }, select: { id: true, destinationHash: true } });
        for (const l of saved) linkIds.set(l.destinationHash, l.id);
      } catch (error) {
        linkIds.clear();
        diag("tracked_link_insert_failed", error);
      }
    }

    // 3. Rewrite the HTML: tracking link where a link row exists; otherwise (campaign / non-recovery links) the UTM-tagged URL; otherwise untouched.
    let outHtml: string | undefined;
    if (html) {
      outHtml = rewriteAnchors(html, (href) => {
        const f = inspect(href);
        if (!f) return null;
        const id = linkIds.get(f.hash);
        if (id && cfg.ok) {
          const token = createTrackingToken(cfg.secret, "click", subject, id);
          if (token) return trackingUrl(cfg.origin, "click", token);
        }
        return f.destination;
      });
      if (opensOn && cfg.ok) {
        const token = createTrackingToken(cfg.secret, "open", subject, null);
        if (token) outHtml = insertPixel(outHtml, trackingUrl(cfg.origin, "open", token));
      }
    }

    // 4. Plain text: UTM only (a text link cannot be wrapped without changing what the reader sees; clicks from a text-only client are therefore not counted, but the
    //    visit is still attributed). Unsubscribe links are never changed.
    const outText = rewriteTextUrls(job.text, (url) => { const f = inspect(url); return f ? f.destination : null; });
    return { ...(outHtml !== undefined ? { html: outHtml } : {}), text: outText };
  } catch (error) {
    // P15d: add only the fixed-format database codes (e.g. P2021/P2022 or SQLSTATE 42P01/42703 = a table/column that is not there, i.e. migrations not applied).
    logServerWarning("email_tracking.prepare_failed", "Tracking could not be applied; the e-mail is sent as queued", { code: "prepare_failed", ...safeDbErrorCodes(error) });
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------------- sent stamp (worker)

/**
 * Stamps `sentAt` on the tracked message of this job with the DATABASE clock, right after the SMTP server accepted it. That is the reference for "a request within 3
 * seconds of sending is automated". Best effort and isolated: it touches only EmailTrackedMessage, never the delivery rows, and never throws.
 */
export async function markTrackedMessageSent(jobId: string, opts: { db?: Db } = {}): Promise<void> {
  try {
    const db = opts.db ?? prisma;
    await db.$executeRaw`
      UPDATE "EmailTrackedMessage" SET "sentAt" = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE "sentAt" IS NULL
        AND ("recipientId" IN (SELECT r."id" FROM "EmailCampaignRecipient" r WHERE r."emailJobId" = ${jobId}::text)
          OR "recoveryEmailId" IN (SELECT r."id" FROM "RecoveryEmail" r WHERE r."emailJobId" = ${jobId}::text))`;
  } catch {
    // The label then falls back to the preparation time; nothing else is affected.
  }
}

// ---------------------------------------------------------------------------------------------------------------------------- record (routes)

export type RecordOutcome =
  | { recorded: true; destination: string | null }
  | { recorded: false; reason: "invalid_token" | "unknown_subject" | "unknown_link" | "capped" | "duplicate" | "expired" | "error"; destination?: string | null };

/**
 * Stores ONE open or click. The token must already be verified by the route. EVERY time comes from the DATABASE clock, none from the application: the event time, the
 * one-minute duplicate bucket, the "message still young enough to track" test and the "within 3 seconds of sending = automated" label are all computed inside the INSERT,
 * which is `ON CONFLICT DO NOTHING`, so a retry, a double-click or a scanner burst inside a minute is stored once. Never throws.
 * For a click the destination to redirect to is returned even when nothing was stored (a failed analytics write must not strand the visitor).
 *
 * Events are accepted until 399 days 23 hours after the message was prepared, and a message is purged (whole) only after 400 days: the hour in between means an event
 * can never arrive for a message that is being purged, so the lifetime unique counts stay exact.
 */
export async function recordTrackingEvent(input: { type: "open" | "click"; subject: TrackingSubject; linkId: string | null; userAgent: string | null; db?: Db }): Promise<RecordOutcome> {
  const db = input.db ?? prisma;
  let destination: string | null = null;
  try {
    const msg = await db.emailTrackedMessage.findUnique({ where: { subjectId: input.subject.id }, select: { subjectId: true, scopeKey: true, recipientId: true, recoveryEmailId: true } });
    if (!msg || (input.subject.code === "r" ? msg.recipientId !== input.subject.id : msg.recoveryEmailId !== input.subject.id)) return { recorded: false, reason: "unknown_subject" };
    if (input.type === "click") {
      const link = input.linkId ? await db.emailTrackedLink.findUnique({ where: { id: input.linkId }, select: { id: true, scopeKey: true, destination: true } }) : null;
      if (!link || link.scopeKey !== msg.scopeKey) return { recorded: false, reason: "unknown_link" };
      destination = link.destination;
    }
    const type = input.type === "click" ? "CLICK" : "OPEN";
    const live = await db.$queryRaw<{ live: boolean }[]>`
      SELECT ((clock_timestamp() AT TIME ZONE 'UTC') < m."preparedAt" + interval '399 days 23 hours') AS "live" FROM "EmailTrackedMessage" m WHERE m."subjectId" = ${input.subject.id}::text`;
    if (!live[0]?.live) return { recorded: false, reason: "expired", destination };
    const n = await db.emailTrackingEvent.count({ where: { subjectId: input.subject.id, type } });
    if (n >= MAX_EVENTS_PER_SUBJECT) return { recorded: false, reason: "capped", destination };

    const origin = classifyOrigin({ userAgent: input.userAgent });
    const keyPrefix = `${type}:${input.subject.id}:${input.linkId ?? "-"}`;
    const inserted = await db.$executeRaw`
      INSERT INTO "EmailTrackingEvent" ("id", "type", "scopeKey", "recipientId", "recoveryEmailId", "subjectId", "linkId", "origin", "occurredAt", "dedupeKey")
      SELECT ${newId()}::text, ${type}::"EmailTrackingEventType", m."scopeKey", m."recipientId", m."recoveryEmailId", m."subjectId", ${input.linkId}::text,
             (CASE WHEN p."o" = 'UNCLASSIFIED' AND (clock_timestamp() AT TIME ZONE 'UTC') - COALESCE(m."sentAt", m."preparedAt") < interval '3 seconds' THEN 'LIKELY_AUTOMATED' ELSE p."o" END)::"EmailEventOrigin",
             (clock_timestamp() AT TIME ZONE 'UTC'), ${keyPrefix}::text || ':' || (floor(extract(epoch FROM clock_timestamp()) / 60))::bigint::text
      FROM "EmailTrackedMessage" m CROSS JOIN (SELECT ${origin}::text AS "o") p
      WHERE m."subjectId" = ${input.subject.id}::text AND (clock_timestamp() AT TIME ZONE 'UTC') < m."preparedAt" + interval '399 days 23 hours'
      ON CONFLICT ("dedupeKey") DO NOTHING`;
    return inserted === 1 ? { recorded: true, destination } : { recorded: false, reason: "duplicate", destination };
  } catch (error) {
    logServerWarning("email_tracking.record_failed", "A tracking event could not be stored", { code: "record_failed", ...safeDbErrorCodes(error) });
    return { recorded: false, reason: "error", destination };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------- retention (housekeeping)

/**
 * 400-day retention, with an EXACT rollup. The unit of purging is the MESSAGE, never a batch of events: a message that was prepared more than 400 days ago (database
 * clock) is claimed in one statement (`purgedAt`, concurrent purges cannot both get it), ALL of its events are read, added to the per-scope rollup and deleted in the same
 * transaction. Since an event can no longer be stored for such a message (see recordTrackingEvent), every message is counted exactly once, so the rollup's raw totals AND its
 * unique-recipient counts (and per-link unique clickers) add up exactly, however many batches the purge takes. At most 200 messages per call; a backlog drains over the
 * queue's next housekeeping runs (there is no separate cron). Never throws.
 */
export async function purgeOldTrackingEvents(opts: { db?: Db; batchMessages?: number } = {}): Promise<{ purged: number; messages: number }> {
  const db = opts.db ?? prisma;
  const batch = Math.max(1, Math.min(opts.batchMessages ?? PURGE_BATCH_MESSAGES, 1000));
  try {
    return await db.$transaction(async (tx) => {
      const claimed = await tx.$queryRaw<{ subjectId: string; scopeKey: string; preparedAt: Date }[]>`
        UPDATE "EmailTrackedMessage" SET "purgedAt" = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE "purgedAt" IS NULL AND "subjectId" IN (
          SELECT m."subjectId" FROM "EmailTrackedMessage" m
          WHERE m."purgedAt" IS NULL AND m."preparedAt" < (clock_timestamp() AT TIME ZONE 'UTC') - interval '400 days'
          ORDER BY m."preparedAt" ASC LIMIT ${batch})
        RETURNING "subjectId", "scopeKey", "preparedAt"`;
      if (claimed.length === 0) return { purged: 0, messages: 0 };
      const ids = claimed.map((c) => c.subjectId);
      const old = await tx.emailTrackingEvent.findMany({ where: { subjectId: { in: ids } }, select: { id: true, type: true, scopeKey: true, subjectId: true, linkId: true, origin: true } });
      const linkIds = [...new Set(old.map((e) => e.linkId).filter((x): x is string => !!x))];
      const links = linkIds.length ? await tx.emailTrackedLink.findMany({ where: { id: { in: linkIds } }, select: { id: true, destinationHash: true, destination: true } }) : [];
      const linkById = new Map(links.map((l) => [l.id, l]));

      type Acc = { opensRaw: number; opensFlagged: number; opensUnique: Set<string>; opensAny: Set<string>; clicksRaw: number; clicksFlagged: number; clicksUnique: Set<string>; clicksAny: Set<string>; links: Map<string, { destination: string; raw: number; flagged: number; unique: Set<string> }>; until: Date };
      const byScope = new Map<string, Acc>();
      const acc = (scopeKey: string, until: Date) => { const a = byScope.get(scopeKey) ?? { opensRaw: 0, opensFlagged: 0, opensUnique: new Set<string>(), opensAny: new Set<string>(), clicksRaw: 0, clicksFlagged: 0, clicksUnique: new Set<string>(), clicksAny: new Set<string>(), links: new Map(), until }; if (until > a.until) a.until = until; byScope.set(scopeKey, a); return a; };
      for (const c of claimed) acc(c.scopeKey, new Date(c.preparedAt));
      for (const e of old) {
        const a = acc(e.scopeKey, new Date(0));
        const flagged = e.origin !== "UNCLASSIFIED";
        if (e.type === "OPEN") { a.opensRaw++; a.opensAny.add(e.subjectId); if (flagged) a.opensFlagged++; else a.opensUnique.add(e.subjectId); }
        else {
          a.clicksRaw++; a.clicksAny.add(e.subjectId); if (flagged) a.clicksFlagged++; else a.clicksUnique.add(e.subjectId);
          const l = e.linkId ? linkById.get(e.linkId) : null;
          if (l) { const t = a.links.get(l.destinationHash) ?? { destination: l.destination, raw: 0, flagged: 0, unique: new Set<string>() }; t.raw++; if (flagged) t.flagged++; else t.unique.add(e.subjectId); a.links.set(l.destinationHash, t); }
        }
      }
      for (const [scopeKey, a] of byScope) {
        const existing = await tx.emailTrackingRollup.findUnique({ where: { scopeKey } });
        const totals = (existing?.linkTotals ?? {}) as Record<string, { destination: string; raw: number; flagged?: number; unique: number }>;
        for (const [hash, t] of a.links) { const prev = totals[hash]; totals[hash] = { destination: t.destination, raw: (prev?.raw ?? 0) + t.raw, flagged: (prev?.flagged ?? 0) + t.flagged, unique: (prev?.unique ?? 0) + t.unique.size }; }
        const data = {
          opensRaw: (existing?.opensRaw ?? 0) + a.opensRaw, opensFlagged: (existing?.opensFlagged ?? 0) + a.opensFlagged, opensUnique: (existing?.opensUnique ?? 0) + a.opensUnique.size, opensUniqueAny: (existing?.opensUniqueAny ?? 0) + a.opensAny.size,
          clicksRaw: (existing?.clicksRaw ?? 0) + a.clicksRaw, clicksFlagged: (existing?.clicksFlagged ?? 0) + a.clicksFlagged, clicksUnique: (existing?.clicksUnique ?? 0) + a.clicksUnique.size, clicksUniqueAny: (existing?.clicksUniqueAny ?? 0) + a.clicksAny.size,
          linkTotals: totals as never, coveredUntil: existing && existing.coveredUntil > a.until ? existing.coveredUntil : a.until,
        };
        if (existing) await tx.emailTrackingRollup.update({ where: { scopeKey }, data });
        else await tx.emailTrackingRollup.create({ data: { scopeKey, ...data } });
      }
      if (old.length) await tx.emailTrackingEvent.deleteMany({ where: { subjectId: { in: ids } } });
      return { purged: old.length, messages: claimed.length };
    });
  } catch {
    logServerWarning("email_tracking.purge_failed", "Old tracking events could not be purged", { code: "purge_failed" });
    return { purged: 0, messages: 0 };
  }
}

export { parseScope, MAX_EVENTS_PER_SUBJECT };
