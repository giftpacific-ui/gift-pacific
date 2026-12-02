/**
 * Metric formulas for e-mail analytics (P15). PURE. Every rate states its denominator, a rate with no denominator is `null` (shown as "—", never 0%),
 * raw events and unique recipients are different numbers, and nothing here produces a delivered, bounced or "human" figure.
 */
export type TrackingCounts = {
  opensRaw: number; // every stored OPEN event (dedupe collapses repeats inside one minute)
  opensFlagged: number; // of those, flagged as a proxy prefetch or an automated request
  opensUniqueAny: number; // distinct recipients with at least one OPEN event of any origin
  opensUniqueUnflagged: number; // distinct recipients with at least one UNCLASSIFIED OPEN
  clicksRaw: number;
  clicksFlagged: number;
  clicksUniqueAny: number;
  clicksUniqueUnflagged: number;
  /** Recipients whose raw events hit the per-recipient storage cap (200 per type): their raw counts are cut off, which the page must say. Unique counts are not affected. */
  cappedSubjects: number;
};

export const EMPTY_COUNTS: TrackingCounts = { opensRaw: 0, opensFlagged: 0, opensUniqueAny: 0, opensUniqueUnflagged: 0, clicksRaw: 0, clicksFlagged: 0, clicksUniqueAny: 0, clicksUniqueUnflagged: 0, cappedSubjects: 0 };

/** A fraction in 0..1, or null when the denominator is not a positive number. */
export function rate(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0 || numerator < 0) return null;
  return numerator / denominator;
}
export const formatRate = (r: number | null): string => (r === null ? "—" : `${(r * 100).toFixed(1)}%`);

export type Rollup = { opensRaw: number; opensFlagged: number; opensUnique: number; opensUniqueAny: number; clicksRaw: number; clicksFlagged: number; clicksUnique: number; clicksUniqueAny: number } | null;

/** Live counts + the lifetime rollup of purged events. Unique figures add up EXACTLY because a message is always purged whole and can take no event afterwards (see purgeOldTrackingEvents). */
export function withRollup(live: TrackingCounts, rollup: Rollup): TrackingCounts {
  if (!rollup) return live;
  return {
    opensRaw: live.opensRaw + rollup.opensRaw, opensFlagged: live.opensFlagged + rollup.opensFlagged,
    opensUniqueAny: live.opensUniqueAny + rollup.opensUniqueAny, opensUniqueUnflagged: live.opensUniqueUnflagged + rollup.opensUnique,
    clicksRaw: live.clicksRaw + rollup.clicksRaw, clicksFlagged: live.clicksFlagged + rollup.clicksFlagged,
    clicksUniqueAny: live.clicksUniqueAny + rollup.clicksUniqueAny, clicksUniqueUnflagged: live.clicksUniqueUnflagged + rollup.clicksUnique,
    cappedSubjects: live.cappedSubjects,
  };
}

export type DeliveryInput = { recipients: number; queued: number; accepted: number; failed: number; skipped: number };

export type EngagementMetrics = {
  /** unique recipients with an unclassified open / SMTP accepted */
  openRate: number | null;
  /** unique recipients with an unclassified click / SMTP accepted (click-through rate) */
  clickRate: number | null;
  /** unique recipients with an unclassified click / unique recipients with an unclassified open. Opens are under-counted (blocked images) and over-counted (prefetch), so this is indicative only. */
  clickToOpenRate: number | null;
  /** SMTP accepted / (accepted + failed): how many send attempts the SMTP server accepted. NOT delivery. */
  smtpAcceptanceRate: number | null;
  /** contacts unsubscribed since the send / SMTP accepted. See the page: contact-level, not proof the unsubscribe came from this e-mail. */
  unsubscribeRate: number | null;
};

export function buildEngagement(delivery: DeliveryInput, counts: TrackingCounts, unsubscribedSince: number | null): EngagementMetrics {
  return {
    openRate: rate(counts.opensUniqueUnflagged, delivery.accepted),
    clickRate: rate(counts.clicksUniqueUnflagged, delivery.accepted),
    clickToOpenRate: rate(counts.clicksUniqueUnflagged, counts.opensUniqueUnflagged),
    smtpAcceptanceRate: rate(delivery.accepted, delivery.accepted + delivery.failed),
    unsubscribeRate: unsubscribedSince === null ? null : rate(unsubscribedSince, delivery.accepted),
  };
}

/** The wording shown beside every metric. One place, so the page, the tests and the setup guide cannot drift apart. */
export const METRIC_DEFINITIONS = {
  smtpAccepted: "The SMTP server accepted the message for that recipient. It does NOT mean the message reached the inbox, and it is not confirmed delivery.",
  confirmedDelivery: "Not available: Gmail SMTP does not report delivery. Only a provider that sends delivery events can supply it.",
  verifiedBounces: "Not available: Gmail SMTP exposes no bounce events or webhook. A failed SMTP attempt is NOT a bounce and is never counted as one.",
  inboxPlacement: "Not measurable here. Only seed-inbox tests show inbox vs spam placement.",
  rawOpens: "Every stored open request (repeats within one minute count once). A request is not proof that a person read the e-mail.",
  uniqueOpens: "Distinct recipients with at least one open request that is not flagged as a mail-provider proxy or an automated request. Image blocking hides real opens; Apple Mail Privacy Protection and some scanners create opens nobody made and cannot be identified.",
  rawClicks: "Every stored click on a tracked link (repeats within one minute count once).",
  uniqueClicks: "Distinct recipients with at least one click that is not flagged as automated. Security scanners that follow links can still produce clicks.",
  openRate: "Unique opens ÷ SMTP accepted.",
  clickRate: "Unique clickers ÷ SMTP accepted.",
  clickToOpenRate: "Unique clickers ÷ unique openers. Indicative only: opens are both under- and over-counted.",
  unsubscribes: "Contacts of this audience who unsubscribed after the e-mail was sent. It is contact-level: it does not prove the unsubscribe came from this e-mail.",
  attributedOrders: "Orders whose last recorded visit came from this campaign's links (utm_medium=email, utm_campaign=its slug), from the browser attribution cookie. It depends on the visitor's cookie/consent and is not total revenue.",
} as const;
