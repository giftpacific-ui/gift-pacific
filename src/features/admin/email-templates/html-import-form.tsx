"use client";

import { useRef, useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertTriangle, FileUp, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { importHtmlTemplateAction, previewHtmlImportAction } from "@/server/actions/admin-email-template.actions";
import { EmailPreview } from "@/features/admin/email-templates/email-preview";

// Browser code never imports lib/email: these are the plain shapes the server actions return.
type ImportIssue = { code: string; message: string; detail?: string };
type FieldError = { field: string; code: string; message: string };
type Placeholder = { name: string; description: string; sample: string };
type Preview = { html: string; text: string; previewHtml: string; previewText: string; previewSubject: string | null; suggestedSubject: string | null; warnings: ImportIssue[]; info: { placeholders: string[]; links: { host: string; count: number }[]; linkCount: number; images: { host: string; count: number }[]; imageCount: number; unsubscribeAdded: boolean; htmlChars: number; textChars: number } };

const box = "rounded-md border p-3 text-sm";

/**
 * Admin > Email templates > Import HTML. Step 1 uploads the file and shows what the SERVER made of it (cleaned, sample data filled in, in a sandboxed iframe: the uploaded HTML is
 * never run in this page). Step 2 asks for the name, category and subject and saves through the existing template service. Everything shown here is text rendered by React
 * (escaped); the only HTML is the preview, which goes into the sandbox="" iframe of EmailPreview.
 */
export function HtmlImportForm({ categories, placeholders }: { categories: readonly string[]; placeholders: readonly Placeholder[] }) {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [fileName, setFileName] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [problem, setProblem] = useState<{ message: string; blocking?: ImportIssue[] } | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState(categories[0] ?? "MARKETING");
  const [subject, setSubject] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldError[]>([]);
  const [saved, setSaved] = useState<{ id: string; name: string } | null>(null);
  const [pending, start] = useTransition();

  const err = (field: string) => fieldErrors.filter((e) => e.field === field).map((e) => e.message);

  function onPreview(e: React.FormEvent) {
    e.preventDefault();
    const file = fileRef.current?.files?.[0];
    setProblem(null); setPreview(null); setFieldErrors([]); setSaved(null);
    if (!file) { setProblem({ message: "Choose an HTML file first." }); return; }
    const fd = new FormData();
    fd.set("file", file);
    start(async () => {
      const res = await previewHtmlImportAction(fd);
      if (!res.success) { setProblem({ message: res.message, blocking: res.blocking }); return; }
      setPreview(res.preview);
      if (!subject && res.preview.suggestedSubject) setSubject(res.preview.suggestedSubject);
      if (!name) setName(file.name.replace(/\.html?$/i, "").replace(/[_-]+/g, " ").trim().slice(0, 120));
    });
  }

  function onSave(e: React.FormEvent) {
    e.preventDefault();
    if (!preview) return;
    setFieldErrors([]); setProblem(null);
    start(async () => {
      const res = await importHtmlTemplateAction({ name, category, subject, html: preview.html });
      if (!res.success) { setFieldErrors(res.errors ?? []); setProblem({ message: res.message, blocking: res.blocking }); return; }
      setSaved({ id: res.id, name: res.name });
      router.push(`/admin/email-marketing/templates/${res.id}/preview`);
    });
  }

  function onRefreshSubject() {
    const file = fileRef.current?.files?.[0];
    if (!file || !subject.trim()) return;
    const fd = new FormData();
    fd.set("file", file); fd.set("subject", subject);
    start(async () => {
      const res = await previewHtmlImportAction(fd);
      if (!res.success) { setFieldErrors(res.errors ?? []); setProblem({ message: res.message, blocking: res.blocking }); return; }
      setFieldErrors([]); setProblem(null); setPreview(res.preview);
    });
  }

  return (
    <div className="space-y-6">
      <section aria-labelledby="ph" className={`${box} bg-muted/30`}>
        <h2 id="ph" className="font-medium">Placeholders you can use</h2>
        <p className="mt-1 text-muted-foreground">Write them as <code>{"{{ name }}"}</code> in the text of your HTML (and the subject). Each recipient gets their own values. Anything else is refused before saving.</p>
        <ul className="mt-2 grid gap-1 sm:grid-cols-2">
          {placeholders.map((p) => (
            <li key={p.name}><code className="rounded bg-muted px-1">{`{{${p.name}}}`}</code> <span className="text-muted-foreground">{p.description}</span></li>
          ))}
        </ul>
        <p className="mt-2 text-muted-foreground">Every campaign e-mail must carry the recipient&apos;s unsubscribe link. If your file has no visible <code>{'<a href="{{unsubscribeUrl}}">'}</code> link, the standard unsubscribe footer is added for you.</p>
      </section>

      <form onSubmit={onPreview} className="space-y-3" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="html-file">HTML file (.html or .htm, up to 400 KB, UTF-8)</Label>
          <Input id="html-file" ref={fileRef} type="file" accept=".html,.htm,text/html" onChange={(e) => { setFileName(e.target.files?.[0]?.name ?? ""); setPreview(null); setProblem(null); setSaved(null); }} />
        </div>
        <Button type="submit" disabled={pending || !fileName}><FileUp /> {pending && !preview ? "Checking…" : "Upload and preview"}</Button>
        <p className="text-xs text-muted-foreground">The file is checked and cleaned on the server. Scripts, forms, iframes, event handlers and unsafe links are rejected; the file is never run.</p>
      </form>

      {problem && (
        <div role="alert" className={`${box} border-destructive/40 bg-destructive/10 text-destructive`}>
          <p className="font-medium">{problem.message}</p>
          {problem.blocking && problem.blocking.length > 0 && (
            <ul className="mt-2 list-disc space-y-1 pl-5">{problem.blocking.map((b, i) => <li key={`${b.code}-${i}`}>{b.message}{b.detail ? <> <code className="rounded bg-background/60 px-1 text-foreground">{b.detail}</code></> : null}</li>)}</ul>
          )}
        </div>
      )}

      {preview && (
        <div className="space-y-6">
          <div className={`${box} border-success/40 bg-success/10`}><ShieldCheck className="mr-1 inline size-4" aria-hidden /> The file passed the safety checks. {preview.info.htmlChars.toLocaleString("en-US")} characters of HTML, {preview.info.linkCount} link(s), {preview.info.imageCount} image(s).</div>

          {preview.warnings.length > 0 && (
            <div role="status" className={`${box} border-amber-500/40 bg-amber-500/10`}>
              <p className="font-medium"><AlertTriangle className="mr-1 inline size-4" aria-hidden /> Changes made to your file</p>
              <ul className="mt-1 list-disc space-y-1 pl-5">{preview.warnings.map((w, i) => <li key={`${w.code}-${i}`}>{w.message}{w.detail ? <> <code className="rounded bg-muted px-1">{w.detail}</code></> : null}</li>)}</ul>
            </div>
          )}

          <div className="grid gap-3 text-sm sm:grid-cols-3">
            <div className={box}><p className="font-medium">Placeholders found</p><p className="text-muted-foreground">{preview.info.placeholders.length ? preview.info.placeholders.map((p) => `{{${p}}}`).join(", ") : "None"}</p></div>
            <div className={box}><p className="font-medium">Link destinations</p><p className="text-muted-foreground">{preview.info.links.length ? preview.info.links.map((l) => `${l.host} (${l.count})`).join(", ") : "None"}</p></div>
            <div className={box}><p className="font-medium">Image hosts</p><p className="text-muted-foreground">{preview.info.images.length ? preview.info.images.map((l) => `${l.host} (${l.count})`).join(", ") : "None"}</p></div>
          </div>

          <EmailPreview html={preview.previewHtml} subject={preview.previewSubject} />

          <details className={box}>
            <summary className="cursor-pointer font-medium">Plain-text version (generated from your HTML)</summary>
            <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap text-xs">{preview.text}</pre>
          </details>

          <form onSubmit={onSave} className="space-y-4" noValidate>
            <h2 className="font-heading text-lg">Save as a template</h2>
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="imp-name">Template name</Label>
                <Input id="imp-name" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} aria-invalid={err("name").length > 0} />
                {err("name").map((m) => <p key={m} className="text-sm text-destructive">{m}</p>)}
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="imp-cat">Category</Label>
                <select id="imp-cat" value={category} onChange={(e) => setCategory(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
                  {categories.map((c) => <option key={c} value={c}>{c.charAt(0) + c.slice(1).toLowerCase()}</option>)}
                </select>
                {err("category").map((m) => <p key={m} className="text-sm text-destructive">{m}</p>)}
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="imp-subject">Subject line</Label>
              <Input id="imp-subject" value={subject} maxLength={200} onChange={(e) => setSubject(e.target.value)} onBlur={onRefreshSubject} aria-invalid={err("subject").length > 0} />
              <p className="text-xs text-muted-foreground">Placeholders such as {"{{firstName}}"} work here too. {"{{unsubscribeUrl}}"} does not.</p>
              {err("subject").map((m) => <p key={m} className="text-sm text-destructive">{m}</p>)}
            </div>
            <Button type="submit" disabled={pending || !name.trim() || !subject.trim() || !!saved}>{pending ? "Saving…" : "Save template"}</Button>
            {saved && <p role="status" className="text-sm">Saved “{saved.name}”. <Link className="underline" href={`/admin/email-marketing/templates/${saved.id}/preview`}>Open it to send a test e-mail</Link>.</p>}
          </form>
        </div>
      )}
    </div>
  );
}
