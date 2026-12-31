import { McpToolReference } from "@/components/mcp-tool-reference";
import { SchemaReference } from "@/components/schema-reference";
import type { DocsLocale } from "@/lib/i18n";
import { resolveDocsHref } from "@/lib/source";
import defaultMdxComponents from "fumadocs-ui/mdx";
import type { MDXComponents } from "mdx/types";

export function getMDXComponents(locale: DocsLocale): MDXComponents {
  const Anchor = defaultMdxComponents.a;
  return {
    ...defaultMdxComponents,
    a: ({ href = "", ...props }) => <Anchor href={resolveDocsHref(href, locale)} {...props} />,
    // The /docs/mcp reference body is generated from contract snapshots.
    McpToolReference: () => <McpToolReference lang={locale} />,
    SchemaReference,
  };
}
