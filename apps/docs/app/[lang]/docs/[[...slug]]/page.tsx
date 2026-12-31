import { McpToolPage, mcpToolMetadata } from "@/components/mcp-tool-page";
import { TocColumnMark } from "@/components/toc-column-mark";
import { type DocsLocale, isDocsLocale, nativePageUrl } from "@/lib/i18n";
import { mcpGroups, mcpLabels } from "@/lib/mcp-page-model";
import { mcpTools, toolAt } from "@/lib/mcp-tools";
import { localeAvailability, metadataAlternates, source } from "@/lib/source";
import { getMDXComponents } from "@/mdx-components";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/page";
import { notFound } from "next/navigation";

// Every page under /docs: the manual pages, each from its .mdx source, and
// one page per MCP tool in each language at /docs/mcp/<name>. One route serves both
// kinds, because a path has one page route (docs/decisions/0258).

/** The language and segments of a page the site serves, or the built 404. */
function served(lang: string, requested: string[]) {
  if (!isDocsLocale(lang) || !nativePageUrl(localeAvailability, lang, requested)) notFound();
  return { lang, slugs: requested };
}

function manualPage(lang: DocsLocale, slugs: string[]) {
  const page = source.getPage(slugs, lang);
  if (!page) throw new Error(`docs availability drift: ${lang}/${slugs.join("/")}`);
  return page;
}

export default async function Page(props: { params: Promise<{ lang: string; slug?: string[] }> }) {
  const { lang: asked, slug: requested = [] } = await props.params;
  const { lang, slugs } = served(asked, requested);
  const tool = toolAt(lang, slugs);
  if (tool) return <McpToolPage lang={lang} tool={tool} />;
  const page = manualPage(lang, slugs);

  const MDXContent = page.data.body;
  // The generated groups follow the authored headings in the reference.
  const toc = [...page.data.toc];
  if (slugs.length === 1 && slugs[0] === "mcp") {
    for (const { id, heading } of mcpGroups(mcpTools[lang], mcpLabels[lang])) {
      toc.push({ title: heading, url: `#${id}`, depth: 2 });
    }
  }

  return (
    <>
      {page.data.full ? null : <TocColumnMark />}
      <DocsPage toc={toc} full={page.data.full}>
        <DocsTitle>{page.data.title}</DocsTitle>
        <DocsDescription>{page.data.description}</DocsDescription>
        <DocsBody>
          <MDXContent components={getMDXComponents(lang)} />
        </DocsBody>
      </DocsPage>
    </>
  );
}

// The language layout closes this already; said here as well, so this shape
// stays closed by its own line (docs/decisions/0258).
export const dynamicParams = false;

export function generateStaticParams() {
  return localeAvailability.flatMap(({ locale: lang, pages }) =>
    Object.keys(pages).map((key) => ({ lang, slug: key ? key.split("/") : [] })),
  );
}

export async function generateMetadata(props: {
  params: Promise<{ lang: string; slug?: string[] }>;
}) {
  const { lang: asked, slug: requested = [] } = await props.params;
  const { lang, slugs } = served(asked, requested);
  const tool = toolAt(lang, slugs);
  if (tool) return mcpToolMetadata(lang, tool);
  const page = manualPage(lang, slugs);

  return {
    title: page.data.title,
    description: page.data.description,
    alternates: metadataAlternates(lang, slugs),
  };
}
