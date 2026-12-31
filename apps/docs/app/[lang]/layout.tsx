import "../global.css";
import { DocsRootProvider } from "@/components/docs-root-provider";
import { docsLocales, isDocsLocale } from "@/lib/i18n";
import { officialEntityScript } from "@/lib/official-entity";
import { manualAvailability } from "@/lib/source";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";

export const metadata: Metadata = {
  title: { default: "matchwire", template: "%s — matchwire" },
  description: "Self-host matchwire’s open core for internal job postings and community hiring.",
};

// The official entity's JSON-LD (the organization and this documentation
// under the site's `@id`s) is a transcription of constants, serialized once.
// The documentation has one official origin, so every page carries it.
const OFFICIAL_ENTITY_SCRIPT = officialEntityScript("docs");

export default async function RootLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ lang: string }>;
}) {
  const { lang } = await params;
  if (!isDocsLocale(lang)) notFound();
  return (
    <html lang={lang} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        {/* JSON-LD lives in the layout's JSX, the App Router's home for it — never a hand-written <head>. */}
        <script
          type="application/ld+json"
          // biome-ignore lint/security/noDangerouslySetInnerHtml: This embeds JSON.stringify output of constants with `<` escaped (officialEntityScript).
          dangerouslySetInnerHTML={{ __html: OFFICIAL_ENTITY_SCRIPT }}
        />
        <DocsRootProvider locale={lang} availability={manualAvailability}>
          {children}
        </DocsRootProvider>
      </body>
    </html>
  );
}

// A language the build did not list is not rendered, and neither is an
// unlisted value in any page below: each gets the build's one 404
// (docs/decisions/0258).
export const dynamicParams = false;

export function generateStaticParams() {
  return docsLocales.map((lang) => ({ lang }));
}
