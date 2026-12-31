import { DocsLayout } from "fumadocs-ui/layouts/docs";
import type { ReactNode } from "react";
import { baseOptions } from "@/app/layout.config";
import { isDocsLocale } from "@/lib/i18n";
import { localeAvailability, source } from "@/lib/source";
import { notFound } from "next/navigation";

export default async function Layout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ lang: string }>;
}) {
  const { lang } = await params;
  if (!isDocsLocale(lang) || !localeAvailability.some((entry) => entry.locale === lang)) notFound();
  return (
    <DocsLayout tree={source.getPageTree(lang)} {...baseOptions(lang)}>
      {children}
    </DocsLayout>
  );
}
