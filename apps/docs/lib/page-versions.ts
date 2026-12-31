import { createHash } from "node:crypto";
import type { SchemaRow } from "./schema-contracts.ts";
import type { DocsLocale } from "./i18n.ts";
import {
  type McpToolSurface,
  type McpLabels,
  isReadTool,
  mcpLabels,
  proposalNote,
  mcpGroups,
} from "./mcp-page-model.ts";

// A page's version is a digest of what its body is written from, and of
// nothing else: the shared layout, the components, the scripts a build names
// differently every time, the other pages and the other languages are not
// inputs. Two builds that serve the same body for a page name the same
// version for it, so a reader of `/api/page-versions` sees a page change
// exactly when its own source did. Erasable syntax only: the plain-Node test
// lane imports this file directly.

/**
 * What an MDX component that draws GENERATED content into a page body draws
 * it from. Every component `mdx-components.tsx` adds to Fumadocs's own set is
 * declared here (a test pins the two sets to each other): a page that uses
 * one takes the component's input into its version beside its own MDX.
 */
type BodyInput = (
  tools: readonly McpToolSurface[],
  labels: McpLabels,
  schemas: readonly SchemaRow[],
) => string;
export const GENERATED_BODY_INPUTS: Record<string, BodyInput> = {
  SchemaReference: (_tools, _labels, schemas) => JSON.stringify(schemas),
  McpToolReference: (tools, labels) =>
    JSON.stringify(
      mcpGroups(tools, labels).map(({ heading, mark, rows }) => [
        heading,
        rows.map(({ name, title, description }) => [
          name,
          title,
          description,
          mark,
          proposalNote(name, labels),
        ]),
      ]),
    ),
};

/** The declared components `mdx` uses as a JSX tag, in declaration order. */
export function generatedComponentsUsed(mdx: string): string[] {
  return Object.keys(GENERATED_BODY_INPUTS).filter((name) =>
    new RegExp(`<${name}(?![A-Za-z0-9_$.:-])`).test(mdx),
  );
}

/** What one served page is written from. */
export type PageSource =
  | { kind: "manual"; mdx: Uint8Array }
  | { kind: "tool"; tool: McpToolSurface };

function digest(kind: string, parts: readonly Uint8Array[]): string {
  const hash = createHash("sha256").update(`${kind}\n`);
  // Each part is framed by its length, so no two part lists share a stream.
  for (const part of parts) hash.update(`${part.byteLength}\n`).update(part);
  return hash.digest("hex");
}

const bytes = (text: string) => new TextEncoder().encode(text);

/**
 * The version of one page: 64 hex characters. A manual page is its MDX file's
 * bytes, plus the input of each generated component it uses; a tool page is
 * that tool's visible fields and the labels around them.
 */
export function pageVersion(
  source: PageSource,
  tools: readonly McpToolSurface[],
  labels: McpLabels = mcpLabels.en,
  schemas: readonly SchemaRow[] = [],
): string {
  if (source.kind === "tool") {
    const { name, title, description, inputSchema, outputSchema } = source.tool;
    const kind = isReadTool(source.tool) ? "read" : "write";
    const content = [name, title, description, inputSchema, outputSchema, kind, labels[kind]];
    const headings = [
      labels.input,
      labels.output,
      labels.back,
      labels.index,
      proposalNote(name, labels),
    ];
    return digest("tool", [bytes(JSON.stringify(content)), bytes(JSON.stringify(headings))]);
  }
  const used = generatedComponentsUsed(new TextDecoder().decode(source.mdx));
  return digest("manual", [
    source.mdx,
    ...used.flatMap((name) => {
      const input = GENERATED_BODY_INPUTS[name] as BodyInput;
      return [bytes(name), bytes(input(tools, labels, schemas))];
    }),
  ]);
}

export interface PageVersions {
  origin: string;
  pages: Record<string, string>;
}

/**
 * The version of every served page, keyed by its canonical URL. `urls` is the
 * sitemap's own list: a page list that names another set — one more, one
 * fewer, one twice — is refused, so this document can never describe a
 * different site than the sitemap does.
 */
export function pageVersions(input: {
  origin: string;
  urls: readonly string[];
  pages: readonly { url: string; locale: DocsLocale; source: PageSource }[];
  schemas: readonly SchemaRow[];
  tools: Record<DocsLocale, readonly McpToolSurface[]>;
}): PageVersions {
  const pages: Record<string, string> = {};
  for (const { url, source, locale } of [...input.pages].sort((a, b) => (a.url < b.url ? -1 : 1))) {
    if (url in pages) throw new Error(`page versions: ${url} is listed twice`);
    pages[url] = pageVersion(source, input.tools[locale], mcpLabels[locale], input.schemas);
  }
  const expected = [...input.urls].sort();
  if (
    new Set(expected).size !== expected.length ||
    expected.length !== Object.keys(pages).length ||
    expected.some((url) => !(url in pages))
  )
    throw new Error("page versions: the page list is not the sitemap's");
  return { origin: input.origin, pages };
}
