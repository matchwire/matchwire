import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  isToolSweepTarget,
  sweepOutputSchemaProvenance,
  type ToolSourceFile,
  Z_STRUCTURAL_COMBINATORS,
} from "./output-schema-provenance";

/**
 * The DB-free outputSchema provenance sweep verifies that every
 * registered tool's `outputSchema` must be built from `@matchwire/schema`
 * imports plus pure `z` structural combinators — a hand-rolled or
 * foreign-imported shape fails the PR gate with the tool named.
 */

const srcDir = dirname(fileURLToPath(import.meta.url));

function readRealSources(): ToolSourceFile[] {
  return readdirSync(srcDir)
    .map((name) => `packages/mcp/src/${name}`)
    .filter(isToolSweepTarget)
    .sort()
    .map((path) => ({
      path,
      content: readFileSync(join(srcDir, path.slice("packages/mcp/src/".length)), "utf8"),
    }));
}

describe("outputSchema provenance sweep over the real tool corpus (the PR gate)", () => {
  it("every tool's outputSchema derives from @matchwire/schema (plus z structural combinators)", () => {
    const { toolsChecked, violations } = sweepOutputSchemaProvenance(readRealSources());
    expect(violations).toEqual([]);
    // Guards against a silent extraction regression green-washing the gate:
    // The corpus has a substantial floor and should only grow.
    expect(toolsChecked).toBeGreaterThanOrEqual(65);
  });

  it("the escape hatches stay off the combinator allowlist", () => {
    for (const escapeHatch of ["custom", "any", "unknown", "lazy", "transform"]) {
      expect(Z_STRUCTURAL_COMBINATORS.has(escapeHatch)).toBe(false);
    }
  });
});

describe("sweepOutputSchemaProvenance (fixture-injected)", () => {
  const header =
    'import { jobPostingSchema } from "@matchwire/schema";\n' +
    'import { z } from "zod";\n' +
    'import { defineTool } from "./tool";\n';

  it("passes schema imports, z structural combinators, and followed local consts", () => {
    const sources: ToolSourceFile[] = [
      {
        path: "packages/mcp/src/fixture-tools.ts",
        content:
          header +
          "const sharedShape = { posting: jobPostingSchema, version: z.number().int() };\n" +
          "export const okTool = defineTool({\n" +
          '  name: "ok_tool",\n' +
          "  outputSchema: {\n" +
          "    ...sharedShape,\n" +
          "    jobId: z.uuid(),\n" +
          "    publishedAt: z.iso.datetime().describe('ISO'),\n" +
          "    items: z.array(jobPostingSchema),\n" +
          "  },\n" +
          "});\n",
      },
    ];
    expect(sweepOutputSchemaProvenance(sources)).toEqual({ toolsChecked: 1, violations: [] });
  });

  it("reports a hand-rolled / foreign-imported shape with the tool named", () => {
    const sources: ToolSourceFile[] = [
      {
        path: "packages/mcp/src/fixture-tools.ts",
        content:
          header +
          'import { rogueShape } from "./hand-rolled";\n' +
          "export const badTool = defineTool({\n" +
          '  name: "bad_tool",\n' +
          "  outputSchema: { result: rogueShape },\n" +
          "});\n",
      },
    ];
    const { toolsChecked, violations } = sweepOutputSchemaProvenance(sources);
    expect(toolsChecked).toBe(1);
    expect(violations).toEqual([
      {
        file: "packages/mcp/src/fixture-tools.ts",
        tool: "bad_tool",
        identifier: "rogueShape",
        line: 7,
      },
    ]);
  });

  it("reports an unlisted z escape hatch (z.custom / bare z)", () => {
    const sources: ToolSourceFile[] = [
      {
        path: "packages/mcp/src/fixture-tools.ts",
        content:
          header +
          "export const escapeTool = defineTool({\n" +
          '  name: "escape_tool",\n' +
          "  outputSchema: { blob: z.custom<object>(() => true) },\n" +
          "});\n",
      },
    ];
    const { violations } = sweepOutputSchemaProvenance(sources);
    expect(violations).toEqual([
      {
        file: "packages/mcp/src/fixture-tools.ts",
        tool: "escape_tool",
        identifier: "z.custom",
        line: 6,
      },
    ]);
  });

  it("follows a local const transitively into its own violation", () => {
    const sources: ToolSourceFile[] = [
      {
        path: "packages/mcp/src/fixture-tools.ts",
        content:
          header +
          "const outerShape = { inner: innerShape };\n" +
          "const innerShape = { value: z.any() };\n" +
          "export const nestedTool = defineTool({\n" +
          '  name: "nested_tool",\n' +
          "  outputSchema: outerShape,\n" +
          "});\n",
      },
    ];
    const { violations } = sweepOutputSchemaProvenance(sources);
    expect(violations).toEqual([
      {
        file: "packages/mcp/src/fixture-tools.ts",
        tool: "nested_tool",
        identifier: "z.any",
        line: 5,
      },
    ]);
  });

  it("a defineTool without outputSchema (or a non-tool file) contributes nothing", () => {
    const sources: ToolSourceFile[] = [
      {
        path: "packages/mcp/src/fixture-tools.ts",
        content: `${header}export const partial = defineTool({ name: "partial_tool" });\n`,
      },
      {
        path: "packages/mcp/src/helpers.ts",
        content: "export function toView(row: { id: string }) { return row; }\n",
      },
    ];
    expect(sweepOutputSchemaProvenance(sources)).toEqual({ toolsChecked: 0, violations: [] });
  });
});

describe("isToolSweepTarget (the scope filter)", () => {
  it("includes packages/mcp/src production sources only", () => {
    expect(isToolSweepTarget("packages/mcp/src/interest-tools.ts")).toBe(true);
    expect(isToolSweepTarget("packages/mcp/src/tool.ts")).toBe(true);
  });

  it("excludes tests, the testing harness, and other packages", () => {
    const excluded = [
      "packages/mcp/src/interest-tools.integration.test.ts",
      "packages/mcp/src/output-schema-provenance.test.ts",
      "packages/mcp/src/testing/fixtures.ts",
      "packages/rag/src/search.ts",
      "apps/backend/src/app.ts",
    ];
    expect(excluded.filter(isToolSweepTarget)).toEqual([]);
  });
});
