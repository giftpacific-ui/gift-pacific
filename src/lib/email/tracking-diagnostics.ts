/**
 * P15d: fixed diagnostic reason codes for e-mail tracking, and the ONE function that logs them.
 *
 * Why this exists: tracking is deliberately fail-soft (an e-mail is never stopped by analytics), which also made every failure silent. These codes say WHY a message
 * went out untracked, or why a pixel / click request stored nothing.
 *
 * What may be logged, and nothing else: a stage, one code from the closed lists below, the job kind label, the internal job id (a random id, never an address),
 * two fixed-format database error codes (a Prisma code such as "P2022" and a 5-character SQLSTATE such as "42P01"). Never the secret, a token, a recipient address,
 * a URL, a path, an error message or a stack. `logTrackingDiagnostic` accepts nothing else by construction: unknown codes and malformed extras are dropped, not logged.
 * It never throws.
 */
import { logServerWarning } from "@/lib/logger";

export const PREPARE_REASONS = [
  "secret_missing", "secret_weak", "secret_reused", "base_url_invalid",
  "campaign_recipient_missing", "campaign_missing", "recovery_email_missing", "utm_slug_missing",
  "tracked_message_insert_failed", "tracked_link_insert_failed",
  /** P15e: click tracking is on but not one link of the HTML body was eligible (the counts say why). Informational: a campaign with no store links logs it too. */
  "no_trackable_links",
] as const;
export type PrepareReason = (typeof PREPARE_REASONS)[number];

export const ROUTE_REASONS = [
  "secret_missing", "secret_weak", "secret_reused", "base_url_invalid", "opens_disabled",
  "token_invalid", "unknown_subject", "unknown_link", "event_write_failed", "event_expired",
] as const;
export type RouteReason = (typeof ROUTE_REASONS)[number];

export type DiagnosticStage = "prepare" | "open" | "click";

const ALLOWED: Record<DiagnosticStage, readonly string[]> = { prepare: PREPARE_REASONS, open: ROUTE_REASONS, click: ROUTE_REASONS };
const JOB_ID = /^[A-Za-z0-9_-]{8,40}$/;
const JOB_KIND = /^[a-z][a-z0-9-]{1,40}$/;
const PRISMA_CODE = /^P\d{4}$/;
const SQLSTATE = /^[0-9A-Z]{5}$/;

/** The only parts of a database error that are safe to log: fixed-format codes. The message, the meta text and the stack are never read. */
export function safeDbErrorCodes(error: unknown): { dbCode?: string; sqlState?: string } {
  const out: { dbCode?: string; sqlState?: string } = {};
  try {
    const e = error as { code?: unknown; meta?: { code?: unknown } } | null | undefined;
    if (typeof e?.code === "string" && PRISMA_CODE.test(e.code)) out.dbCode = e.code;
    const state = e?.meta?.code;
    if (typeof state === "string" && SQLSTATE.test(state)) out.sqlState = state;
  } catch {
    // nothing safe to report
  }
  return out;
}

/** The closed set of reasons a link can be left alone (mirrors `LinkVerdict` in tracking.ts), so a count can be logged without ever logging a URL. */
export const LINK_REASONS = ["invalid", "scheme", "external", "credentials", "unsubscribe", "tracking", "recovery_not_allowed", "sensitive_path", "sensitive_query", "placeholder"] as const;

export type DiagnosticExtra = { jobId?: string; jobKind?: string; error?: unknown; /** Number of `<a href>` in the HTML body, and how many were left alone per reason. Numbers only. */ anchors?: number; excluded?: Partial<Record<(typeof LINK_REASONS)[number], number>> };

/** Logs one fixed diagnostic line (level warn, context "email_tracking.diag"). Returns whether a line was written. */
export function logTrackingDiagnostic(stage: DiagnosticStage, code: string, extra: DiagnosticExtra = {}): boolean {
  try {
    if (!ALLOWED[stage].includes(code)) return false;
    const fields: Record<string, string> = { stage, code };
    if (typeof extra.jobId === "string" && JOB_ID.test(extra.jobId)) fields.jobId = extra.jobId;
    if (typeof extra.jobKind === "string" && JOB_KIND.test(extra.jobKind)) fields.jobKind = extra.jobKind;
    if (extra.error !== undefined) Object.assign(fields, safeDbErrorCodes(extra.error));
    if (typeof extra.anchors === "number" && Number.isInteger(extra.anchors) && extra.anchors >= 0 && extra.anchors <= 100000) fields.anchors = String(extra.anchors);
    if (extra.excluded) {
      const parts = LINK_REASONS.flatMap((r) => { const n = extra.excluded?.[r]; return typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 100000 ? [`${r}=${n}`] : []; });
      if (parts.length) fields.excluded = parts.join(",");
    }
    logServerWarning("email_tracking.diag", `Tracking diagnostic: ${stage} ${code}`, fields);
    return true;
  } catch {
    return false;
  }
}

/** Maps a `recordTrackingEvent` outcome to the route reason worth logging, or null for normal outcomes (stored, duplicate within a minute, per-recipient cap). */
export function routeReasonForOutcome(reason: string): RouteReason | null {
  switch (reason) {
    case "unknown_subject": return "unknown_subject";
    case "unknown_link": return "unknown_link";
    case "error": return "event_write_failed";
    case "expired": return "event_expired";
    default: return null;
  }
}
