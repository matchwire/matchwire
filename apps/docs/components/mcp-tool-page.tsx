import Link from "fumadocs-core/link";
import { McpToolKindMark, ProposalNote } from "@/components/mcp-tool-reference";
import { TocColumnMark } from "@/components/toc-column-mark";
import { type DocsLocale, docsUrl } from "@/lib/i18n";
import { type McpToolSurface, isReadTool, mcpLabels } from "@/lib/mcp-page-model";
import { metadataAlternates } from "@/lib/source";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/page";

function Schema({ id, label, schema }: { id: string; label: string; schema: unknown }) {
  return (
    <>
      <h2 id={id}>{label}</h2>
      <pre className="overflow-x-auto">
        <code>{JSON.stringify(schema, null, 2)}</code>
      </pre>
    </>
  );
}

export function McpToolPage({ lang, tool }: { lang: DocsLocale; tool: McpToolSurface }) {
  const labels = mcpLabels[lang];
  const toc = [
    { title: labels.input, url: "#input-schema", depth: 2 },
    { title: labels.output, url: "#output-schema", depth: 2 },
  ];
  const url = docsUrl(lang, ["mcp"]);
  return (
    <>
      <TocColumnMark />
      <DocsPage toc={toc} footer={{ items: { previous: { name: labels.index, url } } }}>
        <DocsTitle className="wrap-anywhere">{tool.name}</DocsTitle>
        <DocsDescription>{tool.title}</DocsDescription>
        <DocsBody className="wrap-anywhere">
          <p>
            <Link href={url}>{labels.back}</Link>
            <McpToolKindMark mark={isReadTool(tool) ? labels.read : labels.write} />
          </p>
          <p>{tool.description}</p>
          <ProposalNote name={tool.name} lang={lang} />
          <Schema id="input-schema" label={labels.input} schema={tool.inputSchema} />
          <Schema id="output-schema" label={labels.output} schema={tool.outputSchema} />
        </DocsBody>
      </DocsPage>
    </>
  );
}

export function mcpToolMetadata(lang: DocsLocale, tool: McpToolSurface) {
  return {
    title: `${tool.name} — ${mcpLabels[lang].index}`,
    description: tool.title,
    alternates: metadataAlternates(lang, ["mcp", tool.name]),
  };
}
