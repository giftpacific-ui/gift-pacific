# Changelog

Newest first. Earlier phases (P1–P7.2) are described in `HANDOFF_GIFTPACIFIC.md`.

## P16C — Vercel Function trace: exclude local Sharp payload (measurement pending)
- The supplied Windows `.next` trace showed Sharp and its platform-specific `@img/sharp-*` binary in `next-server.js.nft.json`; Sharp was not present in the individual app route NFT traces. No application source imports Sharp directly.
- Added `outputFileTracingExcludes` for both all app routes (`/*`) and the separate Next production-server trace (`next-server`), excluding Sharp and its `@img` binaries/colour package across root `node_modules` symlinks and pnpm virtual-store paths. This targets Vercel Function packaging only; dependencies remain installed for local/self-hosted Next.js.
- No route, database, schema, migration, SMTP, Cloudinary, courier, email, P13/P14 or analytics behaviour was intentionally changed.
- **Not yet verified:** no Linux/Vercel build was available in this environment. The actual Function-size reduction and Vercel image optimization smoke test must be confirmed after deployment. If Vercel's build still includes Sharp, revert the exclusion rather than adding broader guesses.

## P15e — click-tracking fix: store links in other spellings were silently left untracked (live success NOT verified)
- Live evidence (production, after P15d): secret valid, base URL https://giftpacific.com, opens + clicks on, tables available; 4 tracked messages, 0 tracked links, 3 opens, 0 clicks.
- Proven: with links on the exact configured origin the campaign gets its EmailTrackedLink rows (insert + message association work). `classifyLink` compared the origin byte for byte and parsed absolute URLs only, so the SAME store links as `https://www.giftpacific.com/...`, `/products/x`, `//giftpacific.com/...` or `giftpacific.com./...` were classified "external"/"invalid" with no log line: 0 link rows, pixel still added, exactly the live signature. NOT proven: which spelling the stored Royal Elegance template contains (its HTML was not available).
- Fix (`src/lib/email/tracking.ts`, `classifyLink`): a root-relative or protocol-relative href is resolved against the configured origin; an https URL whose host is the configured host with "www." added/removed (or a trailing dot), same port, is accepted and re-pointed at the CONFIGURED origin before it is stored, so every destination still passes the unchanged strict `isSafeDestination`. Unchanged: tokens, `isSafeDestination`, unsubscribe / `/api` / account / order / payment / login / admin paths, token-like query keys, placeholders, credentials, http in production, other subdomains, look-alike hosts, other ports, recovery links (exact origin only, as issued).
- Diagnostics (`email-tracking.service.ts`): `no_trackable_links` is logged when click tracking is on but no link of the HTML was eligible, with the anchor count and per-reason counts only (never a URL).
- Tests: `tests/services/email-click-tracking-p15e.test.ts` (18; 12 fail on the pre-fix classifier). No schema, migration, route, SMTP, queue, GA4 or analytics change.

## P15d — tracking diagnostics (instrumentation only; live tracking NOT verified)
- Why: campaign Email Open / Click stayed at 0 and every failure of the fail-soft tracking path was silent. This adds fixed-code logging and a read-only admin check; it fixes nothing and changes no behaviour.
- Logs (context `email_tracking.diag`, level warn, fields `stage`, `code`, optional `jobId`/`jobKind`, optional `dbCode`/`sqlState`): `prepareTrackedMessage` -> `secret_missing | secret_weak | secret_reused | base_url_invalid | campaign_recipient_missing | campaign_missing | recovery_email_missing | utm_slug_missing | tracked_message_insert_failed | tracked_link_insert_failed`; open/click routes -> `secret_* | base_url_invalid | opens_disabled | token_invalid | unknown_subject | unknown_link | event_write_failed | event_expired`. Normal outcomes (stored, duplicate, cap) log nothing. Never logged: secret, token, address, URL, error message, stack. The existing `prepare_failed` / `record_failed` lines gain only the fixed-format database codes (Prisma `P2xxx`, SQLSTATE).
- Admin: read-only page `/admin/email-marketing/analytics/diagnostics` (link added on the analytics page): secret status word, base-URL validity and public host, switches, table availability, tracked message / link / open / click counts, newest message / event time. Count and findFirst only; no secret, token, DATABASE_URL or recipient data.
- New: `src/lib/email/tracking-diagnostics.ts`, `src/server/services/admin-email-tracking-diagnostics.service.ts`, the diagnostics page, `tests/services/email-tracking-diagnostics-p15d.test.ts` (31). Changed: `email-tracking.service.ts` (log-only), both `api/email/t/*` routes (log-only), the analytics page (one link).
- Unchanged: tracking behaviour, consent/suppression/unsubscribe, SMTP, queue, P13/P14, GA4, campaign analytics, schema, migrations, cron.

## P16B corrections
- Unsubscribe visibility: text or image alt inside a hidden descendant (`display:none`, `opacity:0`, `font-size:0`, zero height, off-screen) no longer makes the unsubscribe link count as visible; hidden state propagates through nested elements, genuinely visible text or alt still counts, and a link with no visible content gets the standard footer. (`src/lib/email/html-import.ts`, scan)
- Host policy: every IP address literal is refused for imported links and images (public and private IPv4, IPv6, decimal / hexadecimal / octal / short numeric forms, trailing-dot and full-width variants); ordinary DNS hostnames, including names containing digits and IDNs, are unaffected.
- Tests: +3 in `tests/unit/html-import-lib.test.ts`, +1 in `tests/services/html-import-p16b.test.ts`. Docs wording updated (`docs/P16B_HTML_IMPORT.md`).
- Unchanged: schema, migrations, renderer, placeholders, consent / suppression / unsubscribe / tracking, P13/P14, queue / worker / cron.

## P16B — import external HTML as an e-mail template
- Admin Templates page: **Import HTML** (`/admin/email-marketing/templates/import`): upload `.html` → server validation + sanitizing → sandboxed preview with sample data and a change/placeholder/link report → name, category, subject → saved as a normal active `EmailTemplate` through the existing template service. Selectable in campaigns, test-sendable, dispatched through the existing queue and SMTP. Details and policy: `docs/P16B_HTML_IMPORT.md`.
- New: `src/lib/email/html-import.ts` (pure), `src/server/services/email-template-import.service.ts`, two admin-only server actions, `html-import-form.tsx`, rate limit `templateImportAdmin`; `sampleValues` / `renderSample` / `storeNameAndOrigin` in the designer service are now exported (no behaviour change).
- Dependencies (pinned): sanitize-html, html-to-text, htmlparser2 (+ types).
- Unchanged: schema, migrations, renderer, snapshot behaviour, consent/suppression/unsubscribe, tracking/UTM, P13/P14, queue/worker/SMTP.
- Tests: `tests/unit/html-import-lib.test.ts` (9), `tests/services/html-import-p16b.test.ts` (9), `tests/services/html-import-actions-p16b.test.ts` (3).

## P16A — campaign e-mail deliverability investigation
- Investigated the four sending paths with real MIME: identical envelope identity; the Inbox-reaching tests carried none of the campaign elements (List-Unsubscribe, UTM, tracking). Full diagnosis, required evidence and DNS/provider decision table: `docs/P16A_DELIVERABILITY.md`. No DNS record is claimed: the domain and headers were not available.
- Fix (confirmed defect): campaign and P13/P14 recovery e-mail that is a bare HTML fragment is now sent as a complete HTML document (`src/lib/email/html-document.ts`, applied in the queue worker after tracking). Complete documents (all designer output) and transactional e-mail are untouched; links, unsubscribe link/headers, UTM and the open pixel are unchanged.
- New: campaign-style deliverability test `pnpm email:deliverability` (real template/campaign/queue/SMTP services on an in-memory database only; seed mailboxes; reports SMTP accepted / Gmail received / placement / SPF / DKIM / DMARC separately) and the pure analysis library `src/lib/email/deliverability.ts`.
- Unchanged: consent, suppression, unsubscribe, queue limits, P13/P14 protections, P15 tracking, SMTP provider, schema and migrations.
- Tests: `tests/unit/deliverability-lib.test.ts` (9), `tests/services/deliverability-p16a.test.ts` (7).

## P15 fix — recovery attribution survives login
- Bug: for a logged-out P13/P14 customer the recovery routes put the validated utm on the `/login` URL, where nothing reads it (`/login` is untracked and the login form / OAuth only carry `redirect`), so attribution was lost after sign-in.
- Fix (two route files only): the exact `readRecoveryUtm` allowlist is now appended inside the post-login redirect path, `/login?redirect=/cart/recover/<token>?utm_source=…&utm_medium=…&utm_campaign=…&utm_content=…`. `/login` itself gets only `redirect`. Password login and Google/Facebook OAuth already carry the full redirect path (the OAuth state cookie is signed), so the recovery route sees the utm again after login and forwards the same four to `/cart`.
- Unchanged: signed tokens and verification, consent/unsubscribe, ownership checks, P14 send-claim concurrency, analytics privacy rules (`/login` still untracked), schema and migrations.
- Tests: new `tests/services/recovery-login-utm-p15.test.ts` (7); the P13/P14 source-guard assertions on the routes were updated from "two utm loops" to "one utm loop + one URLSearchParams(utm) in the redirect".

## P7.3.5 — Build type-error fixes (typecheck on the user's machine)
- Fixed 5 TypeScript errors that stopped `pnpm build`. All were in older code (not P7.3); behaviour is unchanged, types only:
  - `src/features/admin/courier-diagnostics.tsx`: the connection-test result `{ success, message }` is mapped to the `{ ok, message }` shape the state expects.
  - `src/server/services/courier-cod.service.ts`: `outcome: { in: [...] as string[] }` (a readonly tuple from `as const` is not accepted by Prisma).
  - `src/server/services/courier.service.ts`: `shipmentWhere()` is typed `Prisma.OrderWhereInput` and no longer uses `as const`.
  - `src/server/services/fraud-report.service.ts` and `fraud-review.service.ts`: order status lists typed `OrderStatus[]`.
- Not run here (no network / `node_modules`): `tsc`, lint, build. Re-run `pnpm typecheck && pnpm lint && pnpm build`; if another error appears, send it.

## P7.3.4 — Final audit & delivery
- Audited P7.3.1-P7.3.3: Gmail SMTP config, admin test e-mail, queue/retry, credential exposure, authorization. No issues found; **no source code changed**.
- Verified: 65/65 P7.3 tests pass (unit + service). **Not verified here:** `typecheck`, `lint`, `build`, Postgres migration, live Gmail (sandbox had no network or `node_modules`). Run `pnpm install && pnpm typecheck && pnpm lint && pnpm build` before deploying.
- Updated: `HANDOFF_GIFTPACIFIC.md` (audit result, exact setup steps), this changelog.

## P7.3.3 — E-mail queue foundation
- Inspected: the project had no generic job queue or worker process. It does have a proven PostgreSQL pattern (`TrackingEventLog`: unique key, claim, backoff, stale-claim recovery) driven by an external scheduler with `Bearer CRON_SECRET` (`/api/tracking/retry`, `/api/courier/reconcile`), plus `RateLimitBucket`, `after()` and the single send function `sendSmtpMail()`. All reused; **no Redis, no new dependency**.
- Added: `EmailJob` table + `EmailJobStatus` (`PENDING | PROCESSING | SENT | FAILED`), migration `20261128000000_email_queue_p733` (additive; rollback in the file).
- Added: `src/server/services/email-queue.service.ts`: `enqueueEmail` (one e-mail, best-effort `after()` kick), `enqueueEmails` (bulk: inserts only, never waits for SMTP, max 5,000 per call), `deliverEmailJob`, `processEmailQueue`.
- Added: `src/lib/email/queue-policy.ts` (pure: retry backoff, failure classes, send limits, de-duplication key, input validation).
- Added: `POST|GET /api/email/queue` (Bearer `CRON_SECRET`; counts-only response).
- Retry: temporary failures retry after 1 min, 5 min, 30 min, 2 h, then FAILED (5 attempts). A refused recipient fails at once. A broken SMTP setup (login/TLS/not configured) pauses the queue for 30 min without using up attempts. Jobs queued over 7 days expire unsent.
- Duplicates: unique `dedupeKey` (hash of kind + caller-chosen parts, case-insensitive, no raw address); `createMany skipDuplicates`.
- Limits: per run (20), per hour (100), per day (400), configurable via `EMAIL_QUEUE_*`; individual e-mails drain before bulk.
- Privacy/logging: body removed once SENT (or expired); SENT rows purged after 30 days, FAILED after 60. Logs and stored errors hold only job id, kind, fixed error code and attempt number.
- Tests: `tests/unit/email-queue-policy.test.ts` (8), `tests/services/email-queue.test.ts` (29). Test harness: `emailJob` table added to `tests/setup/fake-db.ts`.
- Changed: `.env.example` (queue block), `prisma/schema.prisma`, docs.
- Not added: nothing enqueues e-mail yet (the admin SMTP test e-mail still sends directly, by design), no campaign UI, no bulk selection, no abandoned-cart automation, no admin screen for failed jobs, no templates.

## P7.3.2 — Admin SMTP test email
- Added: "E-mail (SMTP)" panel on the existing **Admin → Store settings** page (`src/features/admin/smtp-settings-panel.tsx`): sender name, sender e-mail, server/encryption, masked login, "password set" flag, connection status badge, **Check connection** and **Send test email** (recipient input, pre-filled with the signed-in admin's address) with real success/failure feedback.
- Added: `sendSmtpMail()` in `src/lib/email/smtp.ts` (the single send function; one validated recipient, TLS required, closes the connection, fixed error codes/messages), `validateRecipientEmail()`/`maskEmail()` in `src/lib/email/config.ts`.
- Added: `src/server/services/admin-smtp.service.ts` (status DTO built field by field, connection check, test e-mail, audit event `SMTP_TEST_EMAIL` with masked recipient) and `src/server/actions/admin-smtp.actions.ts` (`requireAdmin()` first).
- Added: rate limits `smtpTestEmailAdmin` (10/hour/admin) and `smtpCheckAdmin` (30/hour/admin); new failure codes `recipient_rejected`, `send_rejected`; SMTP 530 now maps to `auth_failed`.
- Tests: `tests/services/smtp-admin.test.ts` (16).
- Changed: settings page (one panel added; existing settings form untouched), `.env.example` comment, docs.
- No schema change / migration. No new dependency beyond P7.3.1's `nodemailer` (still: run `pnpm install`).
- Not added: e-mail templates, queue, order/customer e-mails, editing SMTP settings from the UI (credentials stay in the server environment).

## P7.3.1 — Gmail SMTP audit & configuration
- Added: `src/lib/email/config.ts` (SMTP env parsing/validation, secret-free summaries), `src/lib/email/smtp.ts` (the single Nodemailer transport factory + safe connection verification), `scripts/verify-smtp.ts` (`pnpm smtp:verify`), tests `tests/unit/smtp-config.test.ts`.
- Added dependencies: `nodemailer`, `@types/nodemailer` (lockfile NOT regenerated: run `pnpm install`).
- Changed: `.env.example` (SMTP_* block), `src/lib/production-checks.ts` (warns on invalid SMTP settings, by variable name only), `package.json` (script + deps), docs.
- Not added: any e-mail sending, campaigns, templates, queue or admin UI.

## P7.2 — Incomplete checkout recovery
- See `HANDOFF_GIFTPACIFIC.md` → P7.2.

## Event-driven e-mail sending (Vercel Hobby)
- Send now queues the campaign and then sends ONE bounded batch (max 20, never past the hourly/daily limits or the request time budget) inside the same request; the rest stays Pending. New "Continue sending" button for a SENDING campaign.
- Abandoned-cart reminders: admin selects carts on /admin/abandoned-carts and clicks "Send reminders" (consent, suppression, unsubscribe link and headers enforced; one reminder per abandonment).
- New Email marketing > Send queue page: Pending / Failed filters and multi-select Retry (bounded, one extra attempt per click, never SENT, never locked).
- No cron, timer, after() or background work was added. Pages hosting these actions declare `maxDuration = 60`.
