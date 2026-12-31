import { readFileSync } from "node:fs";
import { type DocsLocale, docsOrigin, sitemapFromAvailability } from "@/lib/i18n";
import { mcpTools, toolAt } from "@/lib/mcp-tools";
import { type PageSource, pageVersions } from "@/lib/page-versions";
import { schemaRows } from "@/lib/schema-contracts";
import { localeAvailability, source } from "@/lib/source";

// The version of every page the sitemap lists, fixed at build: what a reader
// compares between two deployments to learn which pages changed. Machine
// output, so it is unindexed in every environment and absent from the sitemap.
export const dynamic = "force-static";

function pageSource(locale: DocsLocale, key: string): PageSource {
  const slugs = key === "" ? [] : key.split("/");
  const page = source.getPage(slugs, locale);
  if (page) {
    if (page.absolutePath === undefined)
      throw new Error(`page versions: no source file for ${locale}/${key}`);
    return { kind: "manual", mdx: readFileSync(/* turbopackIgnore: true */ page.absolutePath) };
  }
  const tool = toolAt(locale, slugs);
  if (!tool) throw new Error(`docs availability drift: ${locale}/${key}`);
  return { kind: "tool", tool };
}

export function GET() {
  const document = pageVersions({
    origin: docsOrigin,
    urls: sitemapFromAvailability(localeAvailability).map((entry) => entry.url),
    pages: localeAvailability.flatMap(({ locale, pages }) =>
      Object.entries(pages).map(([key, path]) => ({
        url: new URL(path, docsOrigin).href,
        locale,
        source: pageSource(locale, key),
      })),
    ),
    tools: mcpTools,
    schemas: schemaRows(),
  });
  return Response.json(document, { headers: { "X-Robots-Tag": "noindex" } });
}
