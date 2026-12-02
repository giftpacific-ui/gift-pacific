# P16A — Campaign e-mail deliverability: diagnosis, required actions, and the test

Status: application side investigated and one confirmed defect fixed. **The authentication cause could not be confirmed from the code**: it needs evidence that only your
mailbox and domain hold (see "Evidence still needed"). Nothing below claims, or can promise, Inbox placement.

## 1. What the four sending paths actually send (captured as real MIME through the real services)

| | Admin SMTP test | Template test | Real campaign | Recovery (P13/P14) |
|---|---|---|---|---|
| From | `SMTP_FROM_NAME <SMTP_FROM_EMAIL or SMTP_USER>` | same | same | same |
| Reply-To / Return-Path / List-Id | none set by the app | none | none | none |
| MIME | multipart/alternative (text + html) | same | same | same |
| List-Unsubscribe + -Post (RFC 8058) | **no** | **no** | yes (one https URL) | yes |
| Unsubscribe link in body | no | **sample link, unsubscribes nobody** | real signed link, HTML + text | real, HTML + text |
| HTML | 300-byte `<p>` text, no links/images | full designer document | full designer document | **bare fragment (fixed in P16A)** |
| Links | none | product/CTA links | same + UTM, and (tracking on) click-redirect on the store domain | recovery link + UTM/redirect |
| Open pixel | no | no | yes when `EMAIL_TRACKING_SECRET` is set (default on) | yes |
| Connection | 1 message, 1 login | 1 message, 1 login | **one new TLS+AUTH login per message** | same |

Envelope identity is identical in every path (same From, same Message-ID domain, same MIME tree). The app does not send a structurally different "campaign envelope".

**What differs between the Inbox-reaching tests and the Spam-reaching campaign is therefore: content (marketing HTML, tracked/UTM links, pixel, images), the bulk-mail
headers, the recipients (strangers rather than your own mailbox), and volume/pattern. Neither test was campaign-like**, so "the test reaches Inbox" says nothing about a campaign.

## 2. Findings

Confirmed (code + captured MIME):
1. **Sender identity is the structural risk.** If `SMTP_USER`/From is a `@gmail.com` address, authentication passes for `gmail.com` (Google signs and sends it) while every link,
   image and unsubscribe URL is on your store domain: brand mail from a free-mail account to recipients who have never heard from it. DNS records of your own domain play **no part** in that case.
   If From is a custom-domain alias added via "Send mail as" on a consumer Gmail account, mail is signed/SPF-authenticated for `gmail.com`, not for your domain: DMARC for your domain cannot pass by alignment.
2. **Recovery e-mails (and any hand-written, non-designer template) were sent as HTML fragments** (no doctype/html/head/charset/title). Google asks for HTML formatted to standards. **Fixed** (`src/lib/email/html-document.ts`, applied in the worker after tracking, only to campaign/recovery mail, only when the HTML is not already a document).
3. The existing test e-mails are not campaign-representative (table above). **Addressed** by the campaign-style test (section 5).

Observed, not shown to cause Spam, **not changed** (you asked for evidence-based fixes only):
- From display name `GiftPacific` (env default) vs `Gift Pacific` in subject/body/footer. Set `SMTP_FROM_NAME` to match if you want them consistent.
- The bundled logo `public/img/logo/logo.png` is 8270×1736 px / 458 KB shown at 48 px high. Harmless to authentication; heavy for mobile. Replace with an email-sized file (e.g. 2× the displayed size) when convenient.
- A new SMTP connection + login per message (Gmail may throttle bursts). Not a spam signal by itself; connection reuse would be a queue change and was out of scope.
- No `mailto:` fallback in List-Unsubscribe. Not required: Google's guidance accepts the https one-click pair, which is what is sent. The unsubscribe endpoint is RFC 8058-correct (GET never changes anything; the one-click POST returns 200 without a redirect).

Checked and fine: SMTP over TLS ≥1.2, single From address, text and HTML parity, unsubscribe URL identical in header and both parts, alt text on every image, consent/suppression gate before every campaign/recovery send, bounded queue (defaults 20/batch, 100/hour, 400/day).

## 3. Google requirements that apply (verified against Google's published guidance)
- All senders to Gmail: SPF **or** DKIM; bulk senders (about 5,000+ messages/day to Gmail): SPF, DKIM **and** DMARC, From aligned with the SPF or DKIM domain, one-click unsubscribe, spam rate kept low (0.3% is the ceiling for mitigation).
- Your app is capped at 400/day by default, below the bulk threshold, so those bulk mandates are not formally what is filing you in Spam; ordinary spam filtering still applies, and authentication/sender reputation still matter for placement.
- Gmail SMTP limits: about 500 messages/day for a personal account, 2,000/day for Workspace. A personal Gmail account is a poor long-term sender for brand marketing.

## 4. Exact DNS / provider actions — **only after the evidence below**
No domain, `SMTP_USER`, `SMTP_FROM_EMAIL` or DNS access was available, so **no DNS record is given here and none should be guessed.** Decision table once you send the evidence:

| What the headers show | What that means | Action (provider change needs your approval) |
|---|---|---|
| `From: …@gmail.com`, SPF/DKIM/DMARC all `pass` for gmail.com | Authentication is fine; DNS cannot help | Identity/reputation problem: move to a branded sender (below), warm up, send only to engaged opted-in contacts |
| `From: …@yourdomain`, `dkim=pass header.i=@gmail.com`, `dmarc=fail` | Consumer Gmail "Send mail as": not aligned; cannot be fixed with DNS on a consumer account | Move the mailbox to Google Workspace on your domain, or approve a transactional ESP |
| Workspace on your domain, DKIM `none`/`fail` | DKIM not enabled for your domain | Admin console → Gmail → Authenticate email: generate the DKIM key and publish the TXT record **Google shows you** (the value is generated per domain); then Start authentication |
| Workspace, SPF `fail`/`none` for your domain | SPF missing or wrong | Publish/merge one SPF TXT for the domain using Google's documented include; verify it in Admin Toolbox |
| No DMARC record | Required for bulk, advisable always | Publish `_dmarc.<yourdomain>` starting at `p=none` with a `rua` mailbox, tighten only after reports are clean |

Also recommended: verify the sending domain in Google Postmaster Tools (spam rate, authentication, compliance), and keep the From name/domain stable.

## 5. Evidence still needed from you (cannot be obtained from the code)
1. The values of `SMTP_USER` and `SMTP_FROM_EMAIL` (not the password) and the store domain.
2. For one campaign e-mail that landed in **Spam** and one SMTP test that reached **Inbox**, in the same Gmail account: ⋮ → **Show original** → copy → save as `.txt`.
3. Run the campaign-style test below to get the A/B/C/D comparison on your real sender.

## 6. The campaign-style deliverability test
```
# send (real SMTP settings from .env; seed mailboxes YOU own; real template/campaign/queue/SMTP code; in-memory database only)
pnpm email:deliverability --to you@gmail.com,other@yahoo.com --i-own-these-mailboxes --confirm-send

# analyze a received message's "Show original" text; placement is what YOU saw in the mailbox
pnpm email:deliverability --analyze received.txt --placement spam
```
Variants: `simple-test` (the fixed SMTP test body), `template-test` (designer HTML, no unsubscribe headers), `campaign` (full real path: consent/suppression gate, List-Unsubscribe, UTM, P15 tracking), `campaign-no-tracking` (same without pixel and redirect links). The first variant that leaves the Inbox shows which element matters. Campaign subjects end in `[P16A-C]` / `[P16A-D]`.

Reported **separately**, never derived from one another: SMTP accepted · Gmail received (only when Gmail's own headers are supplied) · Placement (only as reported by you; Gmail's headers do not contain it) · SPF · DKIM · DMARC (Google's verdicts plus an approximate alignment check).

Safety: runs only against an in-memory database (`assertInMemoryDb` refuses anything else), never the production database; at most 3 seed addresses; refuses to send without `--confirm-send` and `--i-own-these-mailboxes`; consent/suppression are not bypassed (a suppressed seed is not mailed). Links and the unsubscribe token in probe messages are valid in shape but resolve only against that throw-away database.

## 7. Limits of this work
SMTP acceptance was the only thing the application could measure. No Gmail mailbox, header or DNS was available in this environment, so Gmail receipt, placement and SPF/DKIM/DMARC results for your sender are **not** claimed. No sender can guarantee Inbox placement for every recipient.
