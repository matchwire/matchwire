/**
 * One tool as `tools/list` hands it to a client. Only the six fields below are
 * read; whatever else the wire entry carries (`execution`, `_meta`, a field a
 * later SDK adds) is ignored, so a caller passes the listed entry as it came.
 */
export interface ListedTool {
  readonly name: string;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly outputSchema?: unknown;
  readonly annotations?: unknown;
}

/**
 * One tool's public surface as the contract snapshots store it: the six fields
 * an external agent sees in `tools/list`, in a fixed key order, rendered as
 * `JSON.stringify(…, null, 2)` plus one trailing newline — the same rendering
 * as the document contracts. The server version is deliberately NOT here (it
 * changes every release — see `version.ts`); scope and subject are internal
 * metadata that never reaches the wire.
 *
 * Exported so a tool defined outside this repository snapshots its surface to
 * the same bytes: list the tools through a client, pass each entry here, and
 * compare the string with the committed file (`../contracts/README.md`).
 */
export function renderToolSurface(tool: ListedTool): string {
  return `${JSON.stringify(
    {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema,
      outputSchema: tool.outputSchema,
      annotations: tool.annotations,
    },
    null,
    2,
  )}\n`;
}
