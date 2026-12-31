import { JOB_BRIEF_FIELDS, ORG_BRIEF_DEFAULT_CATEGORIES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

// Brief defaults can expose private hiring criteria.

const CATEGORY_TOKENS = new Set<string>(ORG_BRIEF_DEFAULT_CATEGORIES);
const CATEGORY_SET_THRESHOLD = 3;
// Both spellings of the two storage coordinates: the Drizzle property names
// and the column names themselves — a contract that copied either would
// carry a column name onto the wire.
const PROPERTY_TOKENS = new Set([
  "orgDefaultsVersion",
  "orgOverrides",
  "org_defaults_version",
  "org_overrides",
]);
const TABLE_NAME_TOKENS = ["organization_brief_defaults", "organization_brief_default_versions"];

/** The five carriers — the only contracts the category enum may ride on. */
const ORG_DEFAULTS_TOOLS = new Set([
  "get_org_brief_defaults",
  "save_org_brief_defaults",
  "get_job_brief_org_defaults",
  "adopt_org_brief_defaults",
  "save_job_brief_org_override",
]);

/** The two reads whose contract must carry the whole five-value enum (liveness). */
const ORG_DEFAULTS_READS = ["get_org_brief_defaults", "get_job_brief_org_defaults"];

interface VocabularyFinding {
  kind: "property" | "category-enum";
  path: string;
  token: string;
}

function findOrgDefaultsVocabulary(node: unknown, path = "#"): VocabularyFinding[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findOrgDefaultsVocabulary(item, `${path}[${index}]`));
  }
  if (node === null || typeof node !== "object") return [];
  const findings: VocabularyFinding[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value !== null && typeof value === "object") {
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        if (PROPERTY_TOKENS.has(propertyName)) {
          findings.push({ kind: "property", path: `${path}/${propertyName}`, token: propertyName });
        }
        findings.push(...findOrgDefaultsVocabulary(propertySchema, `${path}/${propertyName}`));
      }
    } else if (key === "enum" && Array.isArray(value)) {
      const hits = value.filter(
        (entry): entry is string => typeof entry === "string" && CATEGORY_TOKENS.has(entry),
      );
      if (new Set(hits).size >= CATEGORY_SET_THRESHOLD) {
        findings.push({ kind: "category-enum", path: `${path}/enum`, token: hits.join(",") });
      }
    } else {
      findings.push(...findOrgDefaultsVocabulary(value, `${path}/${key}`));
    }
  }
  return findings;
}

/** The whole wire-visible contract of one tool: prose as a string, shapes as parsed JSON Schema. */
function toolContract(tool: (typeof productTools)[number]): {
  prose: string;
  shapes: unknown[];
} {
  return {
    prose: `${tool.name} ${tool.title} ${tool.description}`,
    shapes: [
      z.toJSONSchema(z.object(tool.inputSchema), { unrepresentable: "any" }),
      z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
    ],
  };
}

/** Every enum in a parsed JSON Schema, as string arrays. */
function enumsIn(node: unknown): string[][] {
  if (Array.isArray(node)) return node.flatMap(enumsIn);
  if (node === null || typeof node !== "object") return [];
  const found: string[][] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "enum" && Array.isArray(value)) {
      found.push(value.filter((entry): entry is string => typeof entry === "string"));
    } else {
      found.push(...enumsIn(value));
    }
  }
  return found;
}

describe("org-defaults invisibility sweep (five carriers)", () => {
  it("the category enum appears in NO tool contract outside the five org-defaults tools", () => {
    for (const tool of productTools) {
      if (ORG_DEFAULTS_TOOLS.has(tool.name)) continue;
      const { shapes } = toolContract(tool);
      const findings = shapes
        .flatMap((shape) => findOrgDefaultsVocabulary(shape))
        .filter((finding) => finding.kind === "category-enum");
      expect(
        findings,
        `${tool.name} wire contract must not carry the org-defaults category enum (${JSON.stringify(findings)})`,
      ).toEqual([]);
    }
  });

  it("the storage coordinates (pin/override property names, the two table names) appear in NO tool contract at all", () => {
    for (const tool of productTools) {
      const { prose, shapes } = toolContract(tool);
      const findings = shapes
        .flatMap((shape) => findOrgDefaultsVocabulary(shape))
        .filter((finding) => finding.kind === "property");
      expect(
        findings,
        `${tool.name} wire contract must not carry a storage property name (${JSON.stringify(findings)})`,
      ).toEqual([]);
      for (const tableName of TABLE_NAME_TOKENS) {
        expect(
          `${prose} ${JSON.stringify(shapes)}`.includes(tableName),
          `${tool.name} wire contract must not name "${tableName}"`,
        ).toBe(false);
      }
    }
  });

  it("liveness: both org-defaults reads carry the whole five-value category enum (no vacuous pass)", () => {
    for (const name of ORG_DEFAULTS_READS) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      if (tool === undefined) continue;
      const output = z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" });
      const carriesAllFive = enumsIn(output).some(
        (values) => new Set(values.filter((value) => CATEGORY_TOKENS.has(value))).size === 5,
      );
      expect(carriesAllFive, `${name} output must carry all five categories`).toBe(true);
    }
  });

  it("the exclusion set is exactly five registered employer-realm brief-scope tools, outside the brief tools and free of the four brief fields", () => {
    expect([...ORG_DEFAULTS_TOOLS].sort()).toEqual([
      "adopt_org_brief_defaults",
      "get_job_brief_org_defaults",
      "get_org_brief_defaults",
      "save_job_brief_org_override",
      "save_org_brief_defaults",
    ]);
    for (const name of ORG_DEFAULTS_TOOLS) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      expect(tool?.realm, `${name} realm`).toBe("employer");
      expect(tool?.scope, `${name} scope`).toBe("brief");
      // Outside the two brief tools on purpose: the four-field sweep in
      // brief-invisibility.test.ts keeps walling the brief's own content
      // out of these five contracts — the defaults compose INTO the brief,
      // the tools never carry the composed fields.
      expect(["get_job_brief", "save_job_brief"].includes(name)).toBe(false);
      const contract = tool === undefined ? "" : JSON.stringify(toolContract(tool));
      for (const field of JOB_BRIEF_FIELDS) {
        expect(contract.includes(field), `${name} must not carry brief field "${field}"`).toBe(
          false,
        );
      }
    }
  });

  it("anti-vacuity: the hunted category set IS the live schema vocabulary (employer web renders it)", () => {
    // The employer-side carrier is the schema contract the web editor
    // renders; the sweep's token set tracks it by import, so a category
    // rename moves both sides together.
    expect([...CATEGORY_TOKENS].sort()).toEqual(
      ["meet", "decline", "salary", "talking", "avoid"].sort(),
    );
    expect(CATEGORY_TOKENS.size).toBeGreaterThanOrEqual(CATEGORY_SET_THRESHOLD);
  });

  it("fail path: a synthetic contract carrying the vocabulary IS detected (no vacuous pass)", () => {
    const smuggled = z.toJSONSchema(
      z.object({
        category: z.enum(["meet", "decline", "salary", "talking", "avoid"]),
        orgDefaultsVersion: z.number(),
      }),
      { unrepresentable: "any" },
    );
    const findings = findOrgDefaultsVocabulary(smuggled);
    expect(findings.some((finding) => finding.kind === "category-enum")).toBe(true);
    expect(findings.some((finding) => finding.kind === "property")).toBe(true);
    // The column spellings are hunted too, one level down.
    const columns = z.toJSONSchema(
      z.object({ meta: z.object({ org_defaults_version: z.number(), org_overrides: z.any() }) }),
      { unrepresentable: "any" },
    );
    expect(findOrgDefaultsVocabulary(columns).map((finding) => finding.token)).toEqual([
      "org_defaults_version",
      "org_overrides",
    ]);
  });

  it("fail path: the two legitimate criterion-kind words alone stay legal", () => {
    const legal = z.toJSONSchema(z.object({ kind: z.enum(["meet", "decline"]) }), {
      unrepresentable: "any",
    });
    expect(findOrgDefaultsVocabulary(legal)).toEqual([]);
  });
});
