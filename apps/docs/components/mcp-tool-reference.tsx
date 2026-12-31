import Link from "fumadocs-core/link";
import { type DocsLocale, docsUrl } from "@/lib/i18n";
import { type McpToolSurface, mcpGroups, mcpLabels, proposalNote } from "@/lib/mcp-page-model";
import { mcpTools } from "@/lib/mcp-tools";

type ToolProps = { tool: McpToolSurface; lang: DocsLocale; mark: string };

export function McpToolKindMark({ mark }: { mark: string }) {
  return (
    <span className="ms-2 inline-block rounded-md border px-2 py-0.5 align-middle text-xs font-medium text-fd-foreground">
      {mark}
    </span>
  );
}

export function ProposalNote({ name, lang }: { name: string; lang: DocsLocale }) {
  const note = proposalNote(name, mcpLabels[lang]);
  return note ? (
    <Link href={`${docsUrl(lang, ["mcp-by-example"])}#${note.fragment}`}>{note.text}</Link>
  ) : null;
}

// Keep the old /docs/mcp#<name> anchors. Only the linked page prints schemas.
function ToolRow({ tool, lang, mark }: ToolProps) {
  return (
    <section className="wrap-anywhere">
      <h3 id={tool.name} className="scroll-mt-24">
        <Link href={docsUrl(lang, ["mcp", tool.name])}>
          <code>{tool.name}</code>
        </Link>{" "}
        <McpToolKindMark mark={mark} />
      </h3>
      <p>{tool.title}</p>
      <p>{tool.description}</p>
      <ProposalNote name={tool.name} lang={lang} />
    </section>
  );
}

export function McpToolReference({ lang }: { lang: DocsLocale }) {
  return mcpGroups(mcpTools[lang], mcpLabels[lang]).map(({ id, heading, mark, rows }) => (
    <div key={id}>
      <h2 id={id}>{heading}</h2>
      {rows.map((tool) => (
        <ToolRow key={tool.name} tool={tool} lang={lang} mark={mark} />
      ))}
    </div>
  ));
}
