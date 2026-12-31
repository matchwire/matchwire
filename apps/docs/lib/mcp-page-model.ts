// Pure aggregate → display-model transform for the /docs/mcp index and the
// tool pages. Consumed by components/mcp-tool-reference.tsx,
// components/mcp-tool-page.tsx and the docs page route at build time and
// unit-tested by scripts/mcp-tools.test.mjs (Node's type stripping lets the
// plain-Node test lane import this file directly). Erasable-syntax only —
// keep it free of enums/namespaces so type stripping keeps working.

import labels from "./translations/mcp-labels.json" with { type: "json" };
const { proposalTool, ...mcpLabels } = labels;
export { mcpLabels };
export type McpLabels = typeof labels.en;

// A tool's description is printed as plain text and cannot carry a link. This note
// beside it says how proposals appear in Decisions and links to an example answer.
export function proposalNote(name: string, labels: McpLabels) {
  return name === proposalTool ? labels.proposal : undefined;
}

/** A tool's six-field contract snapshot; a translation replaces only its title and description. */
export interface McpToolSurface {
  name: string;
  title?: string;
  description?: string;
  inputSchema?: unknown;
  outputSchema?: unknown;
  annotations?: unknown;
}

export interface McpPageModel {
  /** Tools whose annotations declare `readOnlyHint: true`, name ascending. */
  read: McpToolSurface[];
  /** Every other tool (write tools, and any unknown annotation shape), name ascending. */
  write: McpToolSurface[];
}

/**
 * True iff the tool's annotations positively declare `readOnlyHint: true`.
 * Any other shape — missing annotations, non-object annotations, absent or
 * non-boolean hint — classifies as write: the conservative label for an
 * unknown surface, and never a throw (the page must render every tool).
 */
export function isReadTool(tool: McpToolSurface): boolean {
  const annotations = tool.annotations;
  if (typeof annotations !== "object" || annotations === null) return false;
  return (annotations as Record<string, unknown>).readOnlyHint === true;
}

/** Partition tools into Read / Write groups, each sorted by name ascending. */
export function buildMcpPageModel(tools: readonly McpToolSurface[]): McpPageModel {
  const byName = (a: McpToolSurface, b: McpToolSurface) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  return {
    read: tools.filter((t) => isReadTool(t)).sort(byName),
    write: tools.filter((t) => !isReadTool(t)).sort(byName),
  };
}

/** Keep the heading and row order identical in the HTML and its version. */
export function mcpGroups(tools: readonly McpToolSurface[], labels: McpLabels) {
  const groups = buildMcpPageModel(tools);
  return (["read", "write"] as const).map((kind) => ({
    id: `${kind}-tools`,
    heading: labels[`${kind}Group`].replace("{count}", String(groups[kind].length)),
    mark: labels[kind],
    rows: groups[kind],
  }));
}

const TOOL_NAME = /^[a-z0-9_]+$/;

/**
 * The segments of every tool's page under /docs, `["mcp", <name>]`, for the
 * build to write out. `manualSlugs` are the segments of the manual pages in
 * the tool pages' language. The build stops, naming the tool, when a name is
 * not one URL segment or when a manual page already has the path: one route
 * serves both kinds, and it would otherwise give one of the two without a word.
 */
export function toolPageSlugs(
  tools: readonly McpToolSurface[],
  manualSlugs: readonly (readonly string[])[],
): string[][] {
  const manual = new Set(manualSlugs.map((slugs) => slugs.join("/")));
  return tools.map(({ name }) => {
    if (!TOOL_NAME.test(name)) throw new Error(`MCP tool name is not a URL segment: ${name}`);
    if (manual.has(`mcp/${name}`))
      throw new Error(`MCP tool ${name} and a manual page both claim /docs/mcp/${name}`);
    return ["mcp", name];
  });
}
