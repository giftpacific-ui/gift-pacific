# P16B — Import external HTML as an e-mail template

Admin → Email marketing → Templates → **Import HTML** (`/admin/email-marketing/templates/import`).

## Workflow
1. Choose a `.html` / `.htm` file (UTF-8, up to 400 KB). The server reads and checks it; it is never run.
2. A preview is shown, rendered with the existing SAMPLE customer data inside the existing sandboxed iframe, with a report: changes made to the file, placeholders found, link destinations, image hosts, and the generated plain-text version.
3. Enter template name, category and subject. Saving goes through the existing `createEmailTemplate` service: a normal **active** `EmailTemplate` row (no new table). It appears in the Templates list, can be chosen when creating a campaign, can be test-sent with the existing "Send test email", and is dispatched by the existing campaign dispatch, queue and SMTP code.

## Placeholders (exactly what the campaign renderer fills; nothing new)
`{{firstName}}`, `{{customerName}}`, `{{email}}`, `{{storeName}}`, `{{unsubscribeUrl}}`. Values are HTML-escaped by the existing renderer and never expanded twice. `firstName` / `customerName` are empty when the contact has no name.
Unknown placeholders, malformed ones (`{{{x}}`), and the recovery-only `{{cartItems}}` / `{{recoveryUrl}}` (no data source in campaigns) are reported and the file is refused. Placeholders are allowed in text, `alt` and `title`; in a URL only as the whole link `href="{{unsubscribeUrl}}"`; never in style or other attributes. The subject is checked the same way (and may not contain `{{unsubscribeUrl}}`).

## Safety policy
Rejected (the file is refused with the exact reasons): scripts; inline event handlers; iframes/frames; forms and form controls; object/embed/applet/svg/math/video/audio/canvas/base/noscript; `meta refresh`; `javascript:`/`vbscript:`/`data:`/`file:`/other schemes (including entity- and whitespace-obfuscated); relative, protocol-relative, `http://` or `cid:` images; links/images whose host is any IP address literal (IPv4 or IPv6, public or private, including decimal, hexadecimal and octal forms such as `2130706433` or `0x7f000001`), localhost / `.local` / `.internal` / single-label names, URLs with credentials or over 2048 characters; code-like CSS (`expression`, `@import`, `behavior`, escapes); more than 5,000 elements, 64 levels, 300 links or 100 images; files over 400 KB, binary, UTF-16 or non-UTF-8.
Removed with a warning: `<style>` blocks, Outlook conditional comments, `<link>`, `background` attributes, CSS properties outside the allow-list or with `url()`, links with empty/relative/`#` targets, images without `src`.
Kept: table layouts, safe inline CSS, https images, https/http/mailto/tel links (`target`/`rel` added for web links), alt text.
Sanitizing is done by `sanitize-html` (maintained) with an explicit allow-list after a strict `htmlparser2` scan; the OUTPUT is scanned again and must be clean and idempotent. The result is stored as a complete HTML document; the plain-text alternative is generated with `html-to-text`.
Stored XSS in the admin: the preview HTML is cleaned, then shown only in the existing `sandbox=""` iframe, and additionally carries a restrictive CSP meta (preview only, never stored or sent); every report string is rendered as escaped text.

## Unsubscribe cannot be bypassed
A campaign refuses a template without `{{unsubscribeUrl}}`. The import requires a VISIBLE link whose href is exactly `{{unsubscribeUrl}}` (a link hidden by `display:none`, `opacity:0`, `font-size:0`, zero height or off-screen text does not count, and neither does a link whose only text or image alt sits inside a hidden child or hidden ancestor). If there is none, the standard unsubscribe footer is appended and the report says so. The check is made on what will be stored, and again on the server at save time.

## Unchanged
EmailTemplate model and migrations, template service validation, renderer and escaping, campaign snapshot behaviour (editing a template never changes an existing campaign), consent / suppression / unsubscribe, P15 tracking and UTM, P16A document wrapping, P13/P14, the queue, worker and SMTP engine. No new queue, worker or cron. Audit action `EMAIL_TEMPLATE_IMPORTED` is a plain string. New rate limit: 60 import previews/saves per admin per hour.

## Dependencies (exact pins, all older than 14 days)
`sanitize-html` 2.18.2, `html-to-text` 10.0.1, `htmlparser2` 12.0.0, dev: `@types/sanitize-html` 2.16.2, `@types/html-to-text` 9.0.4.
