import { describe, expect, it } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

/**
 * The registry-wide pagination guard. Every `list_`-prefixed read
 * tool must speak the ONE cursor+limit convention (`./pagination`): optional
 * `limit` + `cursor` inputs and a `nextCursor` output — so a future list
 * tool cannot ship an unbounded full-organization read unnoticed.
 *
 * There are NO exemptions — the last ranked limit-only read (ADR-0072's
 * closed set) retired with ADR-0139. A future ranked read reintroduces the
 * enumerated exemption deliberately, with ADR-0072's rank-instability +
 * impression rationale, never by quietly skipping this guard.
 */
const listTools = productTools.filter(
  (tool) => tool.name.startsWith("list_") && tool.kind === "read",
);

describe("registry pagination convention", () => {
  it("covers a sane tool set (the registry actually has list_ reads)", () => {
    expect(listTools.length).toBeGreaterThanOrEqual(22);
  });

  it.each(listTools.map((tool) => [tool.name, tool] as const))(
    "%s declares optional limit + cursor inputs and a nextCursor output",
    (_name, tool) => {
      const input = z.toJSONSchema(z.object(tool.inputSchema), { unrepresentable: "any" });
      const inputProps = Object.keys(input.properties ?? {});
      expect(inputProps).toContain("limit");
      expect(inputProps).toContain("cursor");
      // Pagination inputs must be optional: making one required would break
      // the shipped wire contract.
      const required = input.required ?? [];
      expect(required).not.toContain("limit");
      expect(required).not.toContain("cursor");
      const output = z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" });
      expect(Object.keys(output.properties ?? {})).toContain("nextCursor");
    },
  );

  it("no tool description advertises 'no pagination' anymore", () => {
    for (const tool of productTools) {
      expect(tool.description).not.toMatch(/no pagination/i);
      const outputJson = JSON.stringify(
        z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
      );
      expect(outputJson).not.toMatch(/no pagination/i);
    }
  });
});
