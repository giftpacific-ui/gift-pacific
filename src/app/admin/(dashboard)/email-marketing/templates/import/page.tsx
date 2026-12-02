import type { Metadata } from "next";
import Link from "next/link";
import { requireAdmin } from "@/lib/auth/current-user";
import { Button } from "@/components/ui/button";
import { TEMPLATE_CATEGORIES } from "@/lib/email/template-rules";
import { IMPORT_PLACEHOLDERS } from "@/lib/email/html-import";
import { HtmlImportForm } from "@/features/admin/email-templates/html-import-form";

export const metadata: Metadata = { title: "Import HTML template · Email marketing · Admin" };

export default async function ImportHtmlTemplatePage() {
  await requireAdmin();
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="font-heading text-2xl">Import an HTML e-mail</h1>
          <p className="max-w-2xl text-sm text-muted-foreground">Upload an e-mail designed elsewhere. It is cleaned on the server, shown to you with sample customer data, and saved as a normal active template you can pick when creating a campaign.</p>
        </div>
        <Button asChild variant="ghost"><Link href="/admin/email-marketing/templates">Back to templates</Link></Button>
      </div>
      <HtmlImportForm categories={TEMPLATE_CATEGORIES} placeholders={IMPORT_PLACEHOLDERS.map((p) => ({ name: p.name, description: p.description, sample: p.sample }))} />
    </div>
  );
}
