import { describe, expect, it } from "vitest";
import { z } from "zod";
import { ORG_BRIEF_DEFAULT_CATEGORIES, orgBriefDefaultCategorySchema } from "./org-brief-defaults";

// An enum can legitimately share two of these words. Three signal a private brief. Other
// schemas use suppressed for anonymity.

const CATEGORY_TOKENS = new Set<string>(ORG_BRIEF_DEFAULT_CATEGORIES);
const CATEGORY_SET_THRESHOLD = 3;
const PROPERTY_TOKENS = new Set(["orgDefaultsVersion"]);

/** The ONLY module allowed to carry the vocabulary — the org-defaults contract itself. */
const CARRIER_MODULES = new Set(["./org-brief-defaults.ts"]);

declare global {
  interface ImportMeta {
    glob<T>(patterns: string[], options: { eager: true }): Record<string, T>;
  }
}

const PACKAGE_MODULES = import.meta.glob<Record<string, unknown>>(
  ["./*.ts", "./boundary/*.ts", "!./**/*.test.ts", "!./index.ts"],
  { eager: true },
);

interface VocabularyFinding {
  kind: "property" | "category-enum";
  path: string;
  token: string;
}

/** Walk a JSON Schema: flag pin properties and enums carrying the category vocabulary. */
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

function zodExportsOf(exports: Record<string, unknown>): { name: string; schema: z.ZodType }[] {
  return Object.entries(exports)
    .filter((entry): entry is [string, z.ZodType] => entry[1] instanceof z.ZodType)
    .map(([name, schema]) => ({ name, schema }));
}

function serialize(schema: z.ZodType): unknown {
  return z.toJSONSchema(schema, { unrepresentable: "any" });
}

describe("schema-package org-defaults-vocabulary sweep", () => {
  const moduleEntries = Object.entries(PACKAGE_MODULES);

  it("the glob registry is live: it discovers the package's modules, the carrier among them", () => {
    expect(moduleEntries.length).toBeGreaterThan(50);
    for (const carrier of CARRIER_MODULES) {
      expect(PACKAGE_MODULES[carrier], `${carrier} must be discovered`).toBeDefined();
    }
  });

  it("every Zod contract outside the org-defaults carrier is silent on the vocabulary", () => {
    for (const [modulePath, exports] of moduleEntries) {
      if (CARRIER_MODULES.has(modulePath)) continue;
      for (const contract of zodExportsOf(exports)) {
        const findings = findOrgDefaultsVocabulary(serialize(contract.schema));
        expect(
          findings,
          `${modulePath}#${contract.name} grew org-defaults vocabulary (${JSON.stringify(findings)}) — ` +
            "the defaults compose into the PRIVATE brief and must stay invisible outside " +
            "the employer-side contract even if the fields change names.",
        ).toEqual([]);
      }
    }
  });

  it("anti-vacuity: the carrier DOES carry the full category vocabulary the sweep hunts", () => {
    const findings = findOrgDefaultsVocabulary(serialize(orgBriefDefaultCategorySchema));
    expect(findings).toHaveLength(1);
    expect(findings[0]?.kind).toBe("category-enum");
    expect(findings[0]?.token.split(",").sort()).toEqual([...ORG_BRIEF_DEFAULT_CATEGORIES].sort());
  });

  it("fail path: a contract growing the pin property, or a three-word category enum, IS detected", () => {
    // Two inputs in one plant: the pin property walks the name branch, and
    // three of the category words in one enum reach the set threshold. Two
    // shared words stay legal — the sweep above proves that on the real
    // job-fit criterion kind, which carries `meet` and `decline`.
    const extended = z.object({
      orgDefaultsVersion: z.number(),
      kind: z.enum(["meet", "decline", "salary"]),
    });
    expect(findOrgDefaultsVocabulary(serialize(extended))).toEqual([
      { kind: "property", path: "#/orgDefaultsVersion", token: "orgDefaultsVersion" },
      { kind: "category-enum", path: "#/kind/enum", token: "meet,decline,salary" },
    ]);
  });
});
