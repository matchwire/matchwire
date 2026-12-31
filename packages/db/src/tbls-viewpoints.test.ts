import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listSchemaTables } from "./schema-tables";
import {
  findViewpointGaps,
  listViewpointTables,
  VIEWPOINT_EXEMPT,
  type ViewpointCoverageInput,
} from "./tbls-viewpoints";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tblsYaml = readFileSync(join(repoRoot, ".tbls.yml"), "utf8");

const real = (): ViewpointCoverageInput => ({
  viewpointTables: listViewpointTables(tblsYaml),
  canon: listSchemaTables(),
  exempt: VIEWPOINT_EXEMPT,
});

describe("viewpoint coverage over the real .tbls.yml (the PR gate)", () => {
  it("every schema table is seated or exempted, and nothing else is seated", () => {
    expect(findViewpointGaps(real())).toEqual([]);
  });

  it("reads the tool's public.-prefixed spelling into the registry key form", () => {
    const seated = listViewpointTables(tblsYaml);
    expect(seated).toContain("organizations");
    expect(seated).toContain("restricted.protected_attributes");
    expect(seated.filter((table) => table.startsWith("public."))).toEqual([]);
    // Sorted and deduplicated: a table seated in two viewpoints appears once.
    expect(seated).toEqual([...new Set(seated)].sort());
    expect(tblsYaml.match(/^\s+- public\.organizations$/gm)?.length).toBeGreaterThan(1);
  });

  it("the exemption ledger is empty (a new line is a reviewed act)", () => {
    // Identity, not a floor: every table holds a seat, so any line added here
    // has to arrive with its ruling and turn this pin red on purpose.
    expect(Object.keys(VIEWPOINT_EXEMPT)).toEqual([]);
  });
});

describe("findViewpointGaps (fixture-injected)", () => {
  it("a schema table with no seat fails by name", () => {
    const input = real();
    input.canon = [...input.canon, "synthetic_new_table"];
    expect(findViewpointGaps(input)).toEqual([
      expect.objectContaining({ table: "synthetic_new_table", kind: "unseated" }),
    ]);
  });

  it("a seat for a table the schema no longer has fails by name", () => {
    const input = real();
    input.viewpointTables = [...input.viewpointTables, "dropped_table"];
    expect(findViewpointGaps(input)).toEqual([
      expect.objectContaining({ table: "dropped_table", kind: "stale" }),
    ]);
  });

  // The exemption arms are exercised on an injected ledger: the real one is
  // empty, and the guard's SHAPE must not depend on a real table standing in.
  it("an exempted table that is ALSO seated fails by name", () => {
    const input = real();
    input.canon = [...input.canon, "synthetic_exempt_table"];
    input.viewpointTables = [...input.viewpointTables, "synthetic_exempt_table"];
    input.exempt = { synthetic_exempt_table: "fixture" };
    expect(findViewpointGaps(input)).toEqual([
      expect.objectContaining({ table: "synthetic_exempt_table", kind: "exempt_seated" }),
    ]);
  });

  it("an exempted table that left the schema fails by name (the DROP must take the ledger line)", () => {
    const input = real();
    input.exempt = { synthetic_exempt_table: "fixture" };
    expect(findViewpointGaps(input)).toEqual([
      expect.objectContaining({ table: "synthetic_exempt_table", kind: "exempt_stale" }),
    ]);
  });
});

describe("listViewpointTables (the reader)", () => {
  it("collects top-level tables and grouped tables, normalising both", () => {
    const yaml = [
      "viewpoints:",
      "  - id: a",
      "    tables:",
      "      - public.x",
      "      - restricted.y",
      "  - id: b",
      "    groups:",
      "      - name: g",
      "        tables:",
      "          - public.z",
      "          - public.x",
      "",
    ].join("\n");
    expect(listViewpointTables(yaml)).toEqual(["restricted.y", "x", "z"]);
  });

  it("refuses a document whose shape it cannot map instead of reading part of it", () => {
    expect(() => listViewpointTables("name: matchwire\n")).toThrow(TypeError);
    expect(() => listViewpointTables("viewpoints:\n  - tables:\n      - public.x\n")).toThrow(
      /string `id`/,
    );
    expect(() => listViewpointTables("viewpoints:\n  - id: a\n    tables:\n      - 1\n")).toThrow(
      /list of strings/,
    );
    expect(() =>
      listViewpointTables(
        "viewpoints:\n  - id: a\n    groups:\n      - name: g\n        tables: x\n",
      ),
    ).toThrow(/list of strings/);
  });

  it("refuses a seat that is not spelled the way tbls reads it (the registry form is NOT accepted here)", () => {
    // `.tbls.yml` is the one registry that keeps `public.` (ADR-0225): a bare
    // seat would fold green through the normalisation and surface only in
    // the rendering workflow.
    for (const bad of ["x", "public.", ".x", "public.x.y", "Public.X"]) {
      expect(
        () => listViewpointTables(`viewpoints:\n  - id: a\n    tables:\n      - ${bad}\n`),
        bad,
      ).toThrow(/schema\.table form/);
    }
    expect(
      listViewpointTables("viewpoints:\n  - id: a\n    tables:\n      - restricted.x\n"),
    ).toEqual(["restricted.x"]);
  });
});
