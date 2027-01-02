import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { listSchemaTables } from "./schema-tables";
import {
  findViewpointGaps,
  listViewpoints,
  OVERVIEW,
  VIEWPOINT_EXEMPT,
  type ViewpointCoverageInput,
} from "./tbls-viewpoints";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const tblsYaml = readFileSync(join(repoRoot, ".tbls.yml"), "utf8");

const real = (): ViewpointCoverageInput => ({
  viewpoints: listViewpoints(tblsYaml),
  canon: listSchemaTables(),
  exempt: VIEWPOINT_EXEMPT,
});

describe("viewpoint coverage over the real .tbls.yml (the PR gate)", () => {
  it("every schema table is seated or exempted, and nothing else is seated", () => {
    expect(findViewpointGaps(real())).toEqual([]);
  });

  it("reads the tool's public.-prefixed spelling into the registry key form", () => {
    const seated = listViewpoints(tblsYaml).flatMap((viewpoint) => viewpoint.tables);
    expect(seated).toContain("organizations");
    expect(seated).toContain("restricted.protected_attributes");
    expect(seated.filter((table) => table.startsWith("public."))).toEqual([]);
  });

  it("puts the overview first, where the templates read it for docs/db/README.md", () => {
    expect(listViewpoints(tblsYaml)[0]?.id).toBe(OVERVIEW);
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

  it("a seat in the overview alone does not count, because the overview is a selection", () => {
    const input = real();
    input.canon = [...input.canon, "synthetic_new_table"];
    input.viewpoints = [...input.viewpoints, { id: OVERVIEW, tables: ["synthetic_new_table"] }];
    expect(findViewpointGaps(input)).toEqual([
      expect.objectContaining({ table: "synthetic_new_table", kind: "unseated" }),
    ]);
  });

  it("a table in two diagrams fails by name, except the ones the README says repeat", () => {
    const input = real();
    input.viewpoints = [...input.viewpoints, { id: "extra", tables: ["jobs", "organizations"] }];
    expect(findViewpointGaps(input)).toEqual([
      {
        table: "organizations",
        kind: "repeated",
        detail: "seated in organization, extra",
      },
    ]);
  });

  it("a seat for a table the schema no longer has fails by name", () => {
    const input = real();
    input.viewpoints = [...input.viewpoints, { id: "extra", tables: ["dropped_table"] }];
    expect(findViewpointGaps(input)).toEqual([
      expect.objectContaining({ table: "dropped_table", kind: "stale" }),
    ]);
  });

  // The exemption arms are exercised on an injected ledger: the real one is
  // empty, and the guard's SHAPE must not depend on a real table standing in.
  it("an exempted table that is ALSO seated fails by name", () => {
    const input = real();
    input.canon = [...input.canon, "synthetic_exempt_table"];
    input.viewpoints = [...input.viewpoints, { id: "extra", tables: ["synthetic_exempt_table"] }];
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

describe("listViewpoints (the reader)", () => {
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
    expect(listViewpoints(yaml)).toEqual([
      { id: "a", tables: ["restricted.y", "x"] },
      { id: "b", tables: ["x", "z"] },
    ]);
  });

  it("refuses a document whose shape it cannot map instead of reading part of it", () => {
    expect(() => listViewpoints("name: matchwire\n")).toThrow(TypeError);
    expect(() => listViewpoints("viewpoints:\n  - tables:\n      - public.x\n")).toThrow(
      /string `id`/,
    );
    expect(() => listViewpoints("viewpoints:\n  - id: a\n    tables:\n      - 1\n")).toThrow(
      /list of strings/,
    );
    expect(() =>
      listViewpoints("viewpoints:\n  - id: a\n    groups:\n      - name: g\n        tables: x\n"),
    ).toThrow(/list of strings/);
  });

  it("refuses a seat that is not spelled the way tbls reads it (the registry form is NOT accepted here)", () => {
    // `.tbls.yml` is the one registry that keeps `public.` (ADR-0225): a bare
    // seat would fold green through the normalisation and surface only in
    // the rendering workflow.
    for (const bad of ["x", "public.", ".x", "public.x.y", "Public.X"]) {
      expect(
        () => listViewpoints(`viewpoints:\n  - id: a\n    tables:\n      - ${bad}\n`),
        bad,
      ).toThrow(/schema\.table form/);
    }
    expect(listViewpoints("viewpoints:\n  - id: a\n    tables:\n      - restricted.x\n")).toEqual([
      { id: "a", tables: ["restricted.x"] },
    ]);
  });
});
