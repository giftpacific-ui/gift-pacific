import "server-only";
import { prisma } from "@/lib/db/prisma";
import { consumeRateLimit, RATE_LIMITS, throttledMessage } from "@/lib/rate-limit";
import { analyzeImportedHtml, decodeUploadedHtml, IMPORT_PLACEHOLDERS, type ImportInfo, type ImportIssue } from "@/lib/email/html-import";
import { cleanSubject, isTemplateCategory, renderEmailTemplate, scanPlaceholders, SUPPORTED_TEMPLATE_VARIABLES, TEMPLATE_CATEGORIES, type FieldError } from "@/lib/email/template-rules";
import { createEmailTemplate } from "@/server/services/email-template.service";
import { sampleValues, storeNameAndOrigin } from "@/server/services/email-template-designer.service";
import { assertAdminActor, recordAudit } from "@/server/services/advance.service";

type Db = typeof prisma;
type Env = Record<string, string | undefined>;
type Tx = Parameters<typeof assertAdminActor>[0];
type Opts = { db?: Db; env?: Env };

/**
 * P16B: admin import of an external HTML file as an e-mail template. A THIN layer: the HTML is cleaned by src/lib/email/html-import.ts, the template is created ONLY through
 * the existing createEmailTemplate (same EmailTemplate table, same name / category / subject / placeholder / unsafe-HTML rules, active on creation), and the preview and the
 * test e-mail reuse the existing renderer and sample data. No campaign, recipient, consent, queue job or SMTP message is created here. Campaigns keep taking their own snapshot.
 */

/** What the browser hands over: a File works as is. */
export type HtmlUploadFile = { name: string; type: string; size: number; arrayBuffer(): Promise<ArrayBuffer> };
export type ImportFailure = { ok: false; code: string; message: string; blocking?: ImportIssue[]; warnings?: ImportIssue[]; errors?: FieldError[] };
const fail = (code: string, message: string, extra: Partial<ImportFailure> = {}): ImportFailure => ({ ok: false, code, message, ...extra });
const FORBIDDEN = fail("forbidden", "You are not authorised to do this.");

async function admin(db: Db, adminId: unknown): Promise<string | null> {
  try { return await assertAdminActor(db as unknown as Tx, typeof adminId === "string" ? adminId : null); } catch { return null; }
}
const audit = (db: Db, actorId: string, action: string, entityId: string | null, detail: Record<string, unknown>) =>
  recordAudit(db as unknown as Parameters<typeof recordAudit>[0], { actorId, action, entityType: "EmailTemplate", entityId, detail }).catch(() => undefined);

const isFile = (v: unknown): v is HtmlUploadFile => !!v && typeof v === "object" && typeof (v as HtmlUploadFile).arrayBuffer === "function" && typeof (v as HtmlUploadFile).name === "string";

/** The preview CSP is added to the PREVIEW document only (never stored, never sent): no script, no frames, no forms, images over https only, inline styles only. */
const PREVIEW_CSP = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https:; style-src 'unsafe-inline'">`;

export type ImportPreview = {
  ok: true;
  /** The cleaned template exactly as it would be stored (still containing {{placeholders}}). */
  html: string; text: string;
  /** The same template filled with SAMPLE customer data, for the sandboxed preview. */
  previewHtml: string; previewText: string; previewSubject: string | null;
  suggestedSubject: string | null; warnings: ImportIssue[]; info: ImportInfo;
  placeholders: readonly { name: string; description: string; sample: string }[];
};

function subjectProblems(subject: unknown): { ok: true; value: string } | { ok: false; errors: FieldError[] } {
  const s = cleanSubject(subject);
  if (!s.ok) return { ok: false, errors: [s.error] };
  const value = s.value as string;
  const scan = scanPlaceholders(value);
  const errors: FieldError[] = [];
  for (const p of scan.problems) errors.push({ field: "subject", code: p.code, message: p.code === "unsupported_variable" ? `Unknown placeholder {{${p.detail}}} in the subject. Supported: ${SUPPORTED_TEMPLATE_VARIABLES.filter((v) => v !== "cartItems" && v !== "recoveryUrl").join(", ")}.` : p.detail });
  if (scan.variables.includes("unsubscribeUrl")) errors.push({ field: "subject", code: "unsubscribe_url_in_subject", message: "{{unsubscribeUrl}} must not be used in the subject." });
  for (const v of scan.variables) if (v === "cartItems" || v === "recoveryUrl") errors.push({ field: "subject", code: "variable_unavailable", message: `{{${v}}} is only available in recovery e-mails.` });
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

async function previewOf(db: Db, env: Env, analysis: Extract<ReturnType<typeof analyzeImportedHtml>, { ok: true }>, subject: string | null): Promise<ImportPreview | ImportFailure> {
  const ctx = await storeNameAndOrigin(db, env);
  if ("ok" in ctx) return fail(ctx.code, ctx.message);
  const values = sampleValues(ctx.storeName, ctx.origin);
  const rendered = renderEmailTemplate({ subject: subject ?? "Preview", textBody: analysis.text, htmlBody: analysis.html }, values);
  if (!rendered.ok) return fail("invalid_template", rendered.errors[0]?.message ?? "The template is not valid.", { errors: rendered.errors });
  const previewHtml = (rendered.htmlBody ?? "").replace(/<head>/i, `<head>\n${PREVIEW_CSP}`);
  return { ok: true, html: analysis.html, text: analysis.text, previewHtml, previewText: rendered.textBody, previewSubject: subject ? rendered.subject : null, suggestedSubject: analysis.info.suggestedSubject, warnings: analysis.warnings, info: analysis.info, placeholders: IMPORT_PLACEHOLDERS };
}

/**
 * Reads, validates and cleans an uploaded file (or re-cleans HTML the browser sends back) and returns the rendered preview. Writes nothing and sends nothing.
 * Input from the browser is never trusted: HTML sent back is cleaned again here exactly like a file.
 */
export async function adminPreviewHtmlImport(adminId: unknown, input: { file?: unknown; html?: unknown; subject?: unknown }, opts: Opts = {}): Promise<ImportPreview | ImportFailure> {
  const db = opts.db ?? prisma;
  const env = opts.env ?? process.env;
  const actor = await admin(db, adminId);
  if (!actor) return FORBIDDEN;
  const limit = await consumeRateLimit(RATE_LIMITS.templateImportAdmin, [actor]);
  if (!limit.ok) return fail("throttled", throttledMessage(limit));

  let raw: string;
  if (input.file !== undefined && input.file !== null) {
    if (!isFile(input.file)) return fail("file_missing", "Choose an HTML file to upload.");
    const f = input.file;
    if (typeof f.size === "number" && f.size > 400_000 * 4) return fail("file_too_large", "The file is far too large to import.", { blocking: [{ code: "file_too_large", message: "The file is far too large to import." }] }); // never even read a huge body
    const decoded = decodeUploadedHtml(new Uint8Array(await f.arrayBuffer()), { name: f.name, type: f.type, size: f.size });
    if (!decoded.ok) return fail(decoded.blocking[0].code, decoded.blocking[0].message, { blocking: decoded.blocking });
    raw = decoded.html;
  } else if (typeof input.html === "string") raw = input.html;
  else return fail("file_missing", "Choose an HTML file to upload.");

  const analysis = analyzeImportedHtml(raw);
  if (!analysis.ok) return fail("rejected", "This HTML cannot be imported. Fix the problems below and upload it again.", { blocking: analysis.blocking, warnings: analysis.warnings });

  let subject: string | null = null;
  if (typeof input.subject === "string" && input.subject.trim()) {
    const s = subjectProblems(input.subject);
    if (!s.ok) return fail("invalid_input", s.errors[0].message, { errors: s.errors });
    subject = s.value;
  }
  return previewOf(db, env, analysis, subject);
}

export type ImportInput = { name?: unknown; category?: unknown; subject?: unknown; html?: unknown };

/**
 * Saves the imported HTML as a normal, ACTIVE e-mail template through the existing template service. The HTML is cleaned again here (so a tampered request cannot store anything
 * the importer would refuse), the text alternative is regenerated, and the subject is checked for unknown placeholders BEFORE anything is stored.
 */
export async function adminImportEmailTemplate(adminId: unknown, input: ImportInput, opts: Opts = {}): Promise<{ ok: true; id: string; name: string; warnings: ImportIssue[]; unsubscribeAdded: boolean } | ImportFailure> {
  const db = opts.db ?? prisma;
  const actor = await admin(db, adminId);
  if (!actor) return FORBIDDEN;
  const obj = input && typeof input === "object" && !Array.isArray(input) ? input : null;
  if (!obj) return fail("invalid_input", "Template details are required.");
  const limit = await consumeRateLimit(RATE_LIMITS.templateImportAdmin, [actor]);
  if (!limit.ok) return fail("throttled", throttledMessage(limit));

  const errors: FieldError[] = [];
  if (!isTemplateCategory(obj.category)) errors.push({ field: "category", code: "invalid_category", message: `Category must be one of: ${TEMPLATE_CATEGORIES.join(", ")}.` });
  const subject = subjectProblems(obj.subject);
  if (!subject.ok) errors.push(...subject.errors);
  if (typeof obj.html !== "string") errors.push({ field: "html", code: "required", message: "Upload and preview an HTML file first." });
  const analysis = typeof obj.html === "string" ? analyzeImportedHtml(obj.html) : null;
  if (analysis && !analysis.ok) return fail("rejected", "This HTML cannot be imported.", { blocking: analysis.blocking, warnings: analysis.warnings });
  if (errors.length || !analysis || !analysis.ok || !subject.ok) return fail("invalid_input", errors[0]?.message ?? "Invalid input.", { errors });

  const created = await createEmailTemplate({ name: obj.name, category: obj.category, subject: subject.value, textBody: analysis.text, htmlBody: analysis.html }, { db, actorId: actor });
  if (!created.ok) return fail(created.reason, created.message, "errors" in created ? { errors: created.errors } : {});
  await audit(db, actor, "EMAIL_TEMPLATE_IMPORTED", created.template.id, { source: "html-upload", htmlChars: analysis.info.htmlChars, warnings: analysis.warnings.length, unsubscribeAdded: analysis.info.unsubscribeAdded });
  return { ok: true, id: created.template.id, name: created.template.name, warnings: analysis.warnings, unsubscribeAdded: analysis.info.unsubscribeAdded };
}
