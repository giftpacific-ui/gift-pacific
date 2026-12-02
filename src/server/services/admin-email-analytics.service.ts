import "server-only";
import { prisma } from "@/lib/db/prisma";
import { isRecordId } from "@/lib/email/template-rules";
import { NON_SALE_STATUSES } from "@/lib/accounting";
import {
  MAX_EVENTS_PER_SUBJECT,
  RECOVERY_UTM_CAMPAIGN,
  campaignScope,
  recoveryScope,
  type RecoveryKind,
} from "@/lib/email/tracking";
import {
  EMPTY_COUNTS,
  buildEngagement,
  withRollup,
  type DeliveryInput,
  type EngagementMetrics,
  type Rollup,
  type TrackingCounts,
} from "@/lib/analytics/email-metrics";
import { assertAdminActor } from "@/server/services/advance.service";

type Db = typeof prisma;

/**
 * Admin e-mail analytics (P15). STRICTLY READ-ONLY: this file only reads. It never sends, queues, retries, claims, purges or changes consent, suppression or
 * any recovery state, and it does not import the queue, the gates or the recovery guard. A failure here shows an error on the analytics page and nothing else.
 *
 * Three e-mail types are reported SEPARATELY (never mixed): marketing campaigns, P13 abandoned-cart reminders, P14 incomplete-checkout reminders.
 * Delivery figures come from the delivery rows (EmailCampaignRecipient / RecoveryEmail); engagement figures from EmailTrackingEvent (+ the rollup of purged events);
 * revenue from the first-party OrderAttribution. Bounces and confirmed delivery are NOT available with the current SMTP provider and are never computed.
 */

export const ANALYTICS_PAGE_SIZE = 25;
const deny = {
  ok: false as const,
  message: "You are not authorised to do this.",
};
async function actorOf(db: Db, adminId: unknown): Promise<string | null> {
  try {
    return await assertAdminActor(
      db as unknown as Parameters<typeof assertAdminActor>[0],
      typeof adminId === "string" ? adminId : null,
    );
  } catch {
    return null;
  }
}
const iso = (d: Date | null | undefined) =>
  d instanceof Date && !Number.isNaN(d.getTime()) ? d.toISOString() : null;
const pageOf = (v: unknown) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 1 && n <= 100_000 ? n : 1;
};

export const UNAVAILABLE = {
  confirmedDelivery: null,
  verifiedBounces: null,
  inboxPlacement: null,
} as const;

// ------------------------------------------------------------------------------------------------------------------------------------ building blocks

async function deliveryOf(
  rows: { status: string; _count: { _all: number } }[],
): Promise<DeliveryInput> {
  const by = (s: string) => rows.find((r) => r.status === s)?._count._all ?? 0;
  const recipients = rows.reduce((n, r) => n + r._count._all, 0);
  return {
    recipients,
    queued: by("QUEUED") + by("PENDING"),
    accepted: by("SENT"),
    failed: by("FAILED"),
    skipped: by("SKIPPED"),
  };
}

type EventWhere = {
  scopeKey?: string | { startsWith: string };
  occurredAt?: { gte?: Date; lt?: Date };
};

/** Raw and unique counts of one scope (or all campaign scopes) from the live events. Unique = distinct subjectId, so a person who opens five times counts once. */
async function countEvents(db: Db, where: EventWhere): Promise<TrackingCounts> {
  const groups = await db.emailTrackingEvent.groupBy({
    by: ["type", "origin"],
    where,
    _count: { _all: true },
  });
  const subjects = await db.emailTrackingEvent.groupBy({
    by: ["type", "origin", "subjectId"],
    where,
    _count: { _all: true },
  });
  const c = { ...EMPTY_COUNTS };
  for (const g of groups) {
    const n = g._count._all;
    if (g.type === "OPEN") {
      c.opensRaw += n;
      if (g.origin !== "UNCLASSIFIED") c.opensFlagged += n;
    } else {
      c.clicksRaw += n;
      if (g.origin !== "UNCLASSIFIED") c.clicksFlagged += n;
    }
  }
  const any = { OPEN: new Set<string>(), CLICK: new Set<string>() },
    clean = { OPEN: new Set<string>(), CLICK: new Set<string>() };
  for (const s of subjects) {
    const t = s.type as "OPEN" | "CLICK";
    any[t].add(s.subjectId);
    if (s.origin === "UNCLASSIFIED") clean[t].add(s.subjectId);
  }
  c.opensUniqueAny = any.OPEN.size;
  c.opensUniqueUnflagged = clean.OPEN.size;
  c.clicksUniqueAny = any.CLICK.size;
  c.clicksUniqueUnflagged = clean.CLICK.size;
  // A recipient that reached the storage cap per type has more real requests than we kept: say so instead of presenting its raw count as complete.
  const perSubjectType = new Map<string, number>();
  for (const s of subjects) {
    const k = `${s.type}:${s.subjectId}`;
    perSubjectType.set(k, (perSubjectType.get(k) ?? 0) + s._count._all);
  }
  c.cappedSubjects = new Set(
    [...perSubjectType]
      .filter(([, n]) => n >= MAX_EVENTS_PER_SUBJECT)
      .map(([k]) => k.split(":")[1]),
  ).size;
  return c;
}

async function rollupOf(db: Db, scopeKey: string): Promise<Rollup> {
  const r = await db.emailTrackingRollup.findUnique({ where: { scopeKey } });
  return r
    ? {
        opensRaw: r.opensRaw,
        opensFlagged: r.opensFlagged,
        opensUnique: r.opensUnique,
        opensUniqueAny: r.opensUniqueAny,
        clicksRaw: r.clicksRaw,
        clicksFlagged: r.clicksFlagged,
        clicksUnique: r.clicksUnique,
        clicksUniqueAny: r.clicksUniqueAny,
      }
    : null;
}

export type LinkRow = {
  linkId: string | null;
  destination: string;
  clicksRaw: number;
  clicksUnique: number;
  clicksFlagged: number;
  fromRollup: boolean;
};
export type LinkPage = {
  rows: LinkRow[];
  total: number;
  page: number;
  pageCount: number;
};

/**
 * Link performance of one scope, EVERY tracked link (zero clicks included), 25 per page in the order the links were first seen. Raw clicks and unique clickers are read
 * only for the links on the page; the lifetime totals of purged history come from the rollup, exactly (a message is always purged whole).
 */
async function linkPerformance(
  db: Db,
  scopeKey: string,
  pageInput: unknown,
): Promise<LinkPage> {
  const total = await db.emailTrackedLink.count({ where: { scopeKey } });
  const pageCount = Math.max(1, Math.ceil(total / ANALYTICS_PAGE_SIZE));
  const page = Math.min(pageOf(pageInput), pageCount);
  const links = await db.emailTrackedLink.findMany({
    where: { scopeKey },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    skip: (page - 1) * ANALYTICS_PAGE_SIZE,
    take: ANALYTICS_PAGE_SIZE,
    select: { id: true, destinationHash: true, destination: true },
  });
  const clicks = links.length
    ? await db.emailTrackingEvent.groupBy({
        by: ["linkId", "origin", "subjectId"],
        where: {
          scopeKey,
          type: "CLICK",
          linkId: { in: links.map((l) => l.id) },
        },
        _count: { _all: true },
      })
    : [];
  const roll = await db.emailTrackingRollup.findUnique({ where: { scopeKey } });
  const totals = (roll?.linkTotals ?? {}) as Record<
    string,
    { destination: string; raw: number; flagged?: number; unique: number }
  >;
  const rows: LinkRow[] = links.map((l) => {
    const mine = clicks.filter((g) => g.linkId === l.id);
    const raw = mine.reduce((n, g) => n + g._count._all, 0);
    const flagged = mine
      .filter((g) => g.origin !== "UNCLASSIFIED")
      .reduce((n, g) => n + g._count._all, 0);
    const unique = new Set(
      mine.filter((g) => g.origin === "UNCLASSIFIED").map((g) => g.subjectId),
    ).size;
    const old = totals[l.destinationHash];
    return {
      linkId: l.id,
      destination: l.destination,
      clicksRaw: raw + (old?.raw ?? 0),
      clicksUnique: unique + (old?.unique ?? 0),
      clicksFlagged: flagged + (old?.flagged ?? 0),
      fromRollup: !!old,
    };
  });
  return { rows, total, page, pageCount };
}

export type AttributedOrders =
  | {
      available: true;
      orders: number;
      revenue: number;
      recipients: number;
      revenuePerRecipient: number | null;
      conversionRate: number | null;
      basis: string;
    }
  | { available: false; reason: string };

/**
 * First-party attribution: orders whose LAST recorded visit carried utm_medium=email and utm_campaign=<slug> (the order's OrderAttribution, written from the visitor's
 * attribution cookie at checkout). Revenue = Order.total of orders that still count as sales (not cancelled / refunded / failed delivery), the same rule the accounting
 * uses. It is "email-attributed" only: a visitor without the cookie or without consent is not counted, so it is NOT total revenue and not a complete view.
 */
export async function attributedOrdersFor(
  db: Db,
  slug: string,
  recipients: number,
): Promise<AttributedOrders> {
  // EVERY matching attribution is read, in id-ordered pages of 1000 (no cap): a total built from a truncated list would be wrong without saying so.
  const orderIds: string[] = [];
  for (let last = ""; ; ) {
    const page = await db.orderAttribution.findMany({
      where: {
        ...(last ? { id: { gt: last } } : {}),
        lastTouch: { path: ["campaign"], equals: slug },
      },
      orderBy: { id: "asc" },
      take: 1000,
      select: { id: true, orderId: true, lastTouch: true },
    });
    for (const a of page)
      if ((a.lastTouch as { medium?: unknown } | null)?.medium === "email")
        orderIds.push(a.orderId);
    if (page.length < 1000) break;
    last = page[page.length - 1].id;
  }
  const basis = "last-touch utm_medium=email";
  if (orderIds.length === 0)
    return {
      available: true,
      orders: 0,
      revenue: 0,
      recipients,
      revenuePerRecipient: null,
      conversionRate: null,
      basis,
    };
  let sales = 0,
    cents = 0;
  for (let i = 0; i < orderIds.length; i += 1000) {
    const orders = await db.order.findMany({
      where: { id: { in: orderIds.slice(i, i + 1000) } },
      select: { id: true, status: true, total: true },
    });
    for (const o of orders)
      if (!(NON_SALE_STATUSES as readonly string[]).includes(o.status)) {
        sales++;
        cents += Math.round(Number(o.total) * 100);
      }
  }
  const revenue = cents / 100;
  return {
    available: true,
    orders: sales,
    revenue,
    recipients,
    revenuePerRecipient:
      recipients > 0 ? Math.round((revenue / recipients) * 100) / 100 : null,
    conversionRate: recipients > 0 ? sales / recipients : null,
    basis,
  };
}

/**
 * Contacts of this campaign's SENT recipients who unsubscribed at or after `since` (contact level: it cannot prove which e-mail they unsubscribed from). EVERY recipient is
 * read, in id-ordered pages of 2000 (a contact is a recipient of a campaign at most once, so the page counts simply add up).
 */
async function unsubscribedSince(
  db: Db,
  campaignId: string,
  since: Date,
): Promise<number> {
  let n = 0;
  for (let last = ""; ; ) {
    const page = await db.emailCampaignRecipient.findMany({
      where: {
        campaignId,
        status: "SENT",
        ...(last ? { id: { gt: last } } : {}),
      },
      orderBy: { id: "asc" },
      take: 2000,
      select: { id: true, contactId: true },
    });
    for (let i = 0; i < page.length; i += 500) {
      const rows = await db.marketingConsent.findMany({
        where: {
          contactId: { in: page.slice(i, i + 500).map((r) => r.contactId) },
          unsubscribedAt: { gte: since },
        },
        select: { contactId: true },
      });
      n += new Set(rows.map((r) => r.contactId)).size;
    }
    if (page.length < 2000) break;
    last = page[page.length - 1].id;
  }
  return n;
}

// ------------------------------------------------------------------------------------------------------------------------------------ overview

export type TypeSummary = {
  label: string;
  scope: "MARKETING" | RecoveryKind;
  delivery: DeliveryInput;
  counts: TrackingCounts;
  engagement: EngagementMetrics;
};
export type CampaignRow = {
  id: string;
  name: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  utmSlug: string | null;
  delivery: DeliveryInput;
  counts: TrackingCounts;
  engagement: EngagementMetrics;
};

export type OverviewResult =
  | {
      ok: true;
      totalCampaigns: number;
      unsubscribedContacts: number;
      marketing: TypeSummary;
      abandonedCart: TypeSummary;
      incompleteCheckout: TypeSummary;
      campaigns: CampaignRow[];
      page: number;
      pageCount: number;
      trackingNote: string;
    }
  | { ok: false; message: string };

export async function adminEmailAnalyticsOverview(
  adminId: unknown,
  input: { page?: unknown } = {},
  opts: { db?: Db } = {},
): Promise<OverviewResult> {
  const db = opts.db ?? prisma;
  if (!(await actorOf(db, adminId))) return deny;
  try {
    const page = pageOf(input.page);
    const totalCampaigns = await db.emailCampaign.count();
    const pageCount = Math.max(
      1,
      Math.ceil(totalCampaigns / ANALYTICS_PAGE_SIZE),
    );
    const campaigns = await db.emailCampaign.findMany({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * ANALYTICS_PAGE_SIZE,
      take: ANALYTICS_PAGE_SIZE,
      select: {
        id: true,
        name: true,
        status: true,
        createdAt: true,
        startedAt: true,
        utmSlug: true,
      },
    });

    const rows: CampaignRow[] = [];
    for (const c of campaigns) {
      const [recipients, queued, pending, sent, failed, skipped] =
        await Promise.all([
          db.emailCampaignRecipient.count({ where: { campaignId: c.id } }),
          db.emailCampaignRecipient.count({
            where: { campaignId: c.id, status: "QUEUED" },
          }),
          db.emailCampaignRecipient.count({
            where: { campaignId: c.id, status: "PENDING" },
          }),
          db.emailCampaignRecipient.count({
            where: { campaignId: c.id, status: "SENT" },
          }),
          db.emailCampaignRecipient.count({
            where: { campaignId: c.id, status: "FAILED" },
          }),
          db.emailCampaignRecipient.count({
            where: { campaignId: c.id, status: "SKIPPED" },
          }),
        ]);
      const delivery: DeliveryInput = {
        recipients,
        queued: queued + pending,
        accepted: sent,
        failed,
        skipped,
      };
      const counts = withRollup(
        await countEvents(db, { scopeKey: campaignScope(c.id) }),
        await rollupOf(db, campaignScope(c.id)),
      );
      rows.push({
        id: c.id,
        name: c.name,
        status: c.status,
        createdAt: iso(c.createdAt) as string,
        startedAt: iso(c.startedAt),
        utmSlug: c.utmSlug ?? null,
        delivery,
        counts,
        engagement: buildEngagement(delivery, counts, null),
      });
    }

    const marketingRecipients = await db.emailCampaignRecipient.findMany({
      select: { status: true },
    });
    const marketingStatusCounts = new Map<string, number>();
    for (const { status } of marketingRecipients) {
      marketingStatusCounts.set(
        status,
        (marketingStatusCounts.get(status) ?? 0) + 1,
      );
    }
    const marketingDelivery = await deliveryOf(
      [...marketingStatusCounts].map(([status, count]) => ({
        status,
        _count: { _all: count },
      })),
    );
    const allRollups = await db.emailTrackingRollup.findMany({
      where: { scopeKey: { startsWith: "c:" } },
    });
    const marketingLive = await countEvents(db, {
      scopeKey: { startsWith: "c:" },
    });
    const sum = (
      k:
        | "opensRaw"
        | "opensFlagged"
        | "opensUnique"
        | "opensUniqueAny"
        | "clicksRaw"
        | "clicksFlagged"
        | "clicksUnique"
        | "clicksUniqueAny",
    ) => allRollups.reduce((n, r) => n + (r[k] ?? 0), 0);
    const marketingCounts = withRollup(
      marketingLive,
      allRollups.length
        ? {
            opensRaw: sum("opensRaw"),
            opensFlagged: sum("opensFlagged"),
            opensUnique: sum("opensUnique"),
            opensUniqueAny: sum("opensUniqueAny"),
            clicksRaw: sum("clicksRaw"),
            clicksFlagged: sum("clicksFlagged"),
            clicksUnique: sum("clicksUnique"),
            clicksUniqueAny: sum("clicksUniqueAny"),
          }
        : null,
    );

    const recovery = async (
      kind: RecoveryKind,
      label: string,
    ): Promise<TypeSummary> => {
      const recoveryRows = await db.recoveryEmail.findMany({
        where: { kind },
        select: { status: true },
      });
      const statusCounts = recoveryRows.reduce<Record<string, number>>(
        (counts, row) => {
          counts[row.status] = (counts[row.status] ?? 0) + 1;
          return counts;
        },
        {},
      );
      const delivery = await deliveryOf(
        Object.entries(statusCounts).map(([status, count]) => ({
          status,
          _count: { _all: count },
        })),
      );
      const counts = withRollup(
        await countEvents(db, { scopeKey: recoveryScope(kind) }),
        await rollupOf(db, recoveryScope(kind)),
      );
      return {
        label,
        scope: kind,
        delivery,
        counts,
        engagement: buildEngagement(delivery, counts, null),
      };
    };
    const unsubscribedContacts = (
      await db.marketingConsent.groupBy({
        by: ["contactId"],
        where: { unsubscribedAt: { not: null } },
        _count: { _all: true },
      })
    ).length;

    return {
      ok: true,
      totalCampaigns,
      unsubscribedContacts,
      marketing: {
        label: "Marketing campaigns",
        scope: "MARKETING",
        delivery: marketingDelivery,
        counts: marketingCounts,
        engagement: buildEngagement(marketingDelivery, marketingCounts, null),
      },
      abandonedCart: await recovery(
        "ABANDONED_CART",
        "Abandoned-cart reminders (P13)",
      ),
      incompleteCheckout: await recovery(
        "INCOMPLETE_CHECKOUT",
        "Incomplete-checkout reminders (P14)",
      ),
      campaigns: rows,
      page,
      pageCount,
      trackingNote:
        "Opens and clicks are counted only for e-mails sent after tracking was configured.",
    };
  } catch {
    return {
      ok: false,
      message: "Analytics could not be loaded. E-mail sending is not affected.",
    };
  }
}

// ------------------------------------------------------------------------------------------------------------------------------------ one campaign / one recovery type

export type Ga4Snapshot = {
  metrics: unknown;
  rangeFrom: string;
  rangeTo: string;
  fetchedAt: string;
} | null;
export type ReportResult =
  | {
      ok: true;
      title: string;
      scopeKey: string;
      kind: "CAMPAIGN" | RecoveryKind;
      status: string | null;
      utmSlug: string | null;
      utmCampaign: string | null;
      delivery: DeliveryInput;
      counts: TrackingCounts;
      engagement: EngagementMetrics;
      unsubscribedSince: number | null;
      links: LinkPage;
      trackedMessages: number;
      attributed: AttributedOrders;
      ga4: Ga4Snapshot;
      startedAt: string | null;
    }
  | { ok: false; message: string };

async function snapshotOf(db: Db, scopeKey: string): Promise<Ga4Snapshot> {
  const s = await db.emailGa4Snapshot.findUnique({ where: { scopeKey } });
  return s
    ? {
        metrics: s.metrics,
        rangeFrom: iso(s.rangeFrom) as string,
        rangeTo: iso(s.rangeTo) as string,
        fetchedAt: iso(s.fetchedAt) as string,
      }
    : null;
}

export async function adminCampaignAnalytics(
  adminId: unknown,
  campaignId: unknown,
  opts: { db?: Db; linksPage?: unknown } = {},
): Promise<ReportResult> {
  const db = opts.db ?? prisma;
  if (!(await actorOf(db, adminId))) return deny;
  if (!isRecordId(campaignId))
    return { ok: false, message: "Campaign not found." };
  try {
    const c = await db.emailCampaign.findUnique({
      where: { id: campaignId },
      select: {
        id: true,
        name: true,
        status: true,
        utmSlug: true,
        startedAt: true,
      },
    });
    if (!c) return { ok: false, message: "Campaign not found." };
    const scopeKey = campaignScope(c.id);
    const recipientStatuses = await db.emailCampaignRecipient.findMany({
      where: { campaignId: c.id },
      select: { status: true },
    });
    const statusCounts = new Map<string, number>();
    for (const { status } of recipientStatuses)
      statusCounts.set(status, (statusCounts.get(status) ?? 0) + 1);
    const delivery = await deliveryOf(
      [...statusCounts].map(([status, count]) => ({
        status,
        _count: { _all: count },
      })),
    );
    const counts = withRollup(
      await countEvents(db, { scopeKey }),
      await rollupOf(db, scopeKey),
    );
    const unsub = c.startedAt
      ? await unsubscribedSince(db, c.id, c.startedAt)
      : null;
    return {
      ok: true,
      title: c.name,
      scopeKey,
      kind: "CAMPAIGN",
      status: c.status,
      utmSlug: c.utmSlug ?? null,
      utmCampaign: c.utmSlug ?? null,
      delivery,
      counts,
      engagement: buildEngagement(delivery, counts, unsub),
      unsubscribedSince: unsub,
      links: await linkPerformance(db, scopeKey, opts.linksPage),
      trackedMessages: await db.emailTrackedMessage.count({
        where: { scopeKey },
      }),
      attributed: c.utmSlug
        ? await attributedOrdersFor(db, c.utmSlug, delivery.accepted)
        : {
            available: false,
            reason:
              "No e-mail of this campaign has been sent with tracking yet, so it has no utm_campaign.",
          },
      ga4: await snapshotOf(db, scopeKey),
      startedAt: iso(c.startedAt),
    };
  } catch {
    return {
      ok: false,
      message: "Analytics could not be loaded. E-mail sending is not affected.",
    };
  }
}

export async function adminRecoveryAnalytics(
  adminId: unknown,
  kindInput: unknown,
  opts: { db?: Db; linksPage?: unknown } = {},
): Promise<ReportResult> {
  const db = opts.db ?? prisma;
  if (!(await actorOf(db, adminId))) return deny;
  const kind: RecoveryKind | null =
    kindInput === "ABANDONED_CART" || kindInput === "INCOMPLETE_CHECKOUT"
      ? kindInput
      : null;
  if (!kind) return { ok: false, message: "Unknown e-mail type." };
  try {
    const scopeKey = recoveryScope(kind);
    const recoveryEmails = await db.recoveryEmail.findMany({
      where: { kind },
      select: { status: true },
    });
    const recoveryCounts = new Map<string, number>();
    for (const email of recoveryEmails) {
      recoveryCounts.set(
        email.status,
        (recoveryCounts.get(email.status) ?? 0) + 1,
      );
    }
    const delivery = await deliveryOf(
      [...recoveryCounts].map(([status, count]) => ({
        status,
        _count: { _all: count },
      })),
    );
    const counts = withRollup(
      await countEvents(db, { scopeKey }),
      await rollupOf(db, scopeKey),
    );
    // Attribution exists only for visits through TRACKED recovery links (they carry the fixed utm set that the recovery route forwards): the denominator is therefore the
    // e-mails that were sent WITH tracking, not every reminder ever sent. A reminder sent before tracking was configured, or with tracking switched off, cannot be attributed.
    const trackedMessages = await db.emailTrackedMessage.count({
      where: { scopeKey },
    });
    const attributed: AttributedOrders =
      trackedMessages > 0
        ? await attributedOrdersFor(
            db,
            RECOVERY_UTM_CAMPAIGN[kind],
            trackedMessages,
          )
        : {
            available: false,
            reason:
              "No reminder of this type has been sent with tracking yet (EMAIL_TRACKING_SECRET and click tracking must be on). Visits that start from an untracked recovery link cannot be attributed.",
          };
    return {
      ok: true,
      title:
        kind === "ABANDONED_CART"
          ? "Abandoned-cart reminders (P13)"
          : "Incomplete-checkout reminders (P14)",
      scopeKey,
      kind,
      status: null,
      utmSlug: null,
      utmCampaign: RECOVERY_UTM_CAMPAIGN[kind],
      delivery,
      counts,
      engagement: buildEngagement(delivery, counts, null),
      unsubscribedSince: null,
      links: await linkPerformance(db, scopeKey, opts.linksPage),
      trackedMessages,
      attributed,
      ga4: await snapshotOf(db, scopeKey),
      startedAt: null,
    };
  } catch {
    return {
      ok: false,
      message: "Analytics could not be loaded. E-mail sending is not affected.",
    };
  }
}

// ------------------------------------------------------------------------------------------------------------------------------------ recipient history

export type HistoryFilter = {
  source?: unknown;
  campaignId?: unknown;
  status?: unknown;
  from?: unknown;
  to?: unknown;
  q?: unknown;
  page?: unknown;
};
export type HistoryRow = {
  id: string;
  email: string;
  typeLabel: string;
  status: string;
  queuedAt: string | null;
  sentAt: string | null;
  failureReason: string | null;
  skipReason: string | null;
  opens: {
    raw: number;
    flagged: number;
    first: string | null;
    last: string | null;
  };
  clicks: {
    raw: number;
    flagged: number;
    first: string | null;
    last: string | null;
  };
  unsubscribedAt: string | null;
};
export type HistoryResult =
  | {
      ok: true;
      rows: HistoryRow[];
      total: number;
      page: number;
      pageCount: number;
      source: string;
      bounce: "not_available";
    }
  | { ok: false; message: string };

const STATUSES = ["PENDING", "QUEUED", "SENT", "FAILED", "SKIPPED"] as const;
const parseDay = (v: unknown, end: boolean): Date | null => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T${end ? "23:59:59.999" : "00:00:00.000"}Z`);
  return Number.isNaN(d.getTime()) ? null : d;
};

/**
 * Recipient-level delivery history for one source (all campaigns / one campaign / P13 / P14), 25 per page. Status and created-date filters; e-mail search (all matching
 * contacts). `bounce` is always "not_available": there is no verifiable bounce source, and a failed SMTP attempt is shown as FAILED with its error code, never as a bounce.
 */
export async function adminRecipientHistory(
  adminId: unknown,
  input: HistoryFilter,
  opts: { db?: Db } = {},
): Promise<HistoryResult> {
  const db = opts.db ?? prisma;
  if (!(await actorOf(db, adminId))) return deny;
  try {
    const source =
      input.source === "ABANDONED_CART" ||
      input.source === "INCOMPLETE_CHECKOUT"
        ? input.source
        : "CAMPAIGNS";
    const page = pageOf(input.page);
    const where: Record<string, unknown> = {};
    if (
      typeof input.status === "string" &&
      (STATUSES as readonly string[]).includes(input.status)
    )
      where.status = input.status;
    const from = parseDay(input.from, false),
      to = parseDay(input.to, true);
    if (from || to)
      where.createdAt = {
        ...(from ? { gte: from } : {}),
        ...(to ? { lte: to } : {}),
      };
    if (source === "CAMPAIGNS" && isRecordId(input.campaignId))
      where.campaignId = input.campaignId;
    if (source !== "CAMPAIGNS") where.kind = source;

    // The e-mail search is a relation filter in the same query as everything else: it matches EVERY contact, there is no pre-fetched, truncated id list.
    const q = typeof input.q === "string" ? input.q.trim().slice(0, 200) : "";
    if (q) where.contact = { email: { contains: q, mode: "insensitive" } };

    const model =
      source === "CAMPAIGNS" ? db.emailCampaignRecipient : db.recoveryEmail;
    const total = await (
      model as unknown as { count(a: unknown): Promise<number> }
    ).count({ where });
    const list = await (
      model as unknown as {
        findMany(a: unknown): Promise<Record<string, unknown>[]>;
      }
    ).findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * ANALYTICS_PAGE_SIZE,
      take: ANALYTICS_PAGE_SIZE,
      select: {
        id: true,
        contactId: true,
        status: true,
        queuedAt: true,
        sentAt: true,
        errorCode: true,
        skipReason: true,
        ...(source === "CAMPAIGNS" ? { campaignId: true } : { kind: true }),
      },
    });
    const ids = list.map((r) => r.id as string);
    const contactIds = [...new Set(list.map((r) => r.contactId as string))];
    const contacts = contactIds.length
      ? await db.emailContact.findMany({
          where: { id: { in: contactIds } },
          select: { id: true, email: true },
        })
      : [];
    const emailOf = new Map(contacts.map((c) => [c.id, c.email]));
    const events = ids.length
      ? await db.emailTrackingEvent.findMany({
          where: { subjectId: { in: ids } },
          select: {
            subjectId: true,
            type: true,
            origin: true,
            occurredAt: true,
          },
        })
      : []; // no row limit: the rows of one page's 25 recipients are bounded by the per-recipient storage cap
    const consents = contactIds.length
      ? await db.marketingConsent.findMany({
          where: {
            contactId: { in: contactIds },
            unsubscribedAt: { not: null },
          },
          select: { contactId: true, unsubscribedAt: true },
        })
      : [];
    const campaignNames = new Map<string, string>();
    if (source === "CAMPAIGNS") {
      const cids = [...new Set(list.map((r) => r.campaignId as string))];
      for (const c of cids.length
        ? await db.emailCampaign.findMany({
            where: { id: { in: cids } },
            select: { id: true, name: true },
          })
        : [])
        campaignNames.set(c.id, c.name);
    }
    const stat = (subject: string, type: "OPEN" | "CLICK") => {
      const mine = events
        .filter((e) => e.subjectId === subject && e.type === type)
        .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
      return {
        raw: mine.length,
        flagged: mine.filter((e) => e.origin !== "UNCLASSIFIED").length,
        first: iso(mine[0]?.occurredAt),
        last: iso(mine[mine.length - 1]?.occurredAt),
      };
    };
    const rows: HistoryRow[] = list.map((r) => {
      const sentAt = r.sentAt as Date | null;
      const unsub = consents
        .filter(
          (k) =>
            k.contactId === r.contactId &&
            k.unsubscribedAt &&
            (!sentAt || k.unsubscribedAt >= sentAt),
        )
        .map((k) => k.unsubscribedAt as Date)
        .sort((a, b) => a.getTime() - b.getTime())[0];
      return {
        id: r.id as string,
        email: emailOf.get(r.contactId as string) ?? "—",
        typeLabel:
          source === "CAMPAIGNS"
            ? (campaignNames.get(r.campaignId as string) ?? "Campaign")
            : source === "ABANDONED_CART"
              ? "Abandoned cart (P13)"
              : "Incomplete checkout (P14)",
        status: r.status as string,
        queuedAt: iso(r.queuedAt as Date | null),
        sentAt: iso(sentAt),
        failureReason:
          (r.status === "FAILED" ? (r.errorCode as string | null) : null) ??
          null,
        skipReason: (r.skipReason as string | null) ?? null,
        opens: stat(r.id as string, "OPEN"),
        clicks: stat(r.id as string, "CLICK"),
        unsubscribedAt: iso(unsub),
      };
    });
    return {
      ok: true,
      rows,
      total,
      page,
      pageCount: Math.max(1, Math.ceil(total / ANALYTICS_PAGE_SIZE)),
      source,
      bounce: "not_available",
    };
  } catch {
    return {
      ok: false,
      message: "Analytics could not be loaded. E-mail sending is not affected.",
    };
  }
}
