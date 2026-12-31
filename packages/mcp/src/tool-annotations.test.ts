import { describe, it } from "vitest";
import { defineTool, NO_SUBJECT } from "./tool";

/**
 * The behavioral-hint discipline is enforced at the type level:
 * `@ts-expect-error` cases pin that a write missing any of the three hints, a
 * read missing `openWorldHint`, and a read declaring
 * `destructiveHint`/`idempotentHint` do not compile (`pnpm typecheck` is the
 * gate that proves each directive still suppresses a real error). Each
 * registry entry's whole annotation object is byte-pinned in its
 * `contracts/tools/*.json` snapshot, so a drifted key set also reddens
 * `tool-surface.test.ts`.
 *
 * The VALUES are not asserted here — truth lives in the spec's per-tool
 * table, reviewed through the `contracts/tools/*.v1.json` snapshot diff.
 */

describe("annotation types compile-force per-kind hint sets", () => {
  // Minimal shared scaffolding — these definitions exist for the compiler,
  // never registered on a server.
  const base = {
    title: "type case",
    description: "type case",
    scope: "search" as const,
    realm: "employer" as const,
    subject: NO_SUBJECT,
    inputSchema: {},
    outputSchema: {},
    handler: async () => ({}),
  };

  it("accepts the full per-kind declarations and rejects every partial one", () => {
    defineTool({
      ...base,
      kind: "read",
      name: "type_case_read",
      annotations: { readOnlyHint: true, openWorldHint: false },
    });
    defineTool({
      ...base,
      kind: "write",
      name: "type_case_write",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    });

    defineTool({
      ...base,
      kind: "write",
      name: "type_case_no_destructive",
      // @ts-expect-error — a write missing destructiveHint does not compile
      annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: false },
    });
    defineTool({
      ...base,
      kind: "write",
      name: "type_case_no_idempotent",
      // @ts-expect-error — a write missing idempotentHint does not compile
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    });
    defineTool({
      ...base,
      kind: "write",
      name: "type_case_no_open_world",
      // @ts-expect-error — a write missing openWorldHint does not compile
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    });
    defineTool({
      ...base,
      kind: "read",
      name: "type_case_read_no_open_world",
      // @ts-expect-error — a read missing openWorldHint does not compile
      annotations: { readOnlyHint: true },
    });
    defineTool({
      ...base,
      kind: "read",
      name: "type_case_read_destructive",
      // @ts-expect-error — destructiveHint is only meaningful on writes (MCP spec)
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
    });
    defineTool({
      ...base,
      kind: "read",
      name: "type_case_read_idempotent",
      // @ts-expect-error — idempotentHint is only meaningful on writes (MCP spec)
      annotations: { readOnlyHint: true, openWorldHint: false, idempotentHint: true },
    });
  });
});
