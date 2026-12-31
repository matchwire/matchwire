import { describe, expect, it } from "vitest";
import { z } from "zod";
import { BRIEF_REVISION_KINDS, briefRevisionKindSchema } from "./job-brief-revision";

// Revision details can reveal private evaluations. Ignore status words shared by unrelated
// contracts.

/** Exact-match item field names (exact, not substring — unique to the revision contract). */
const REVISION_PROPERTY_TOKENS = new Set(["proposedText", "evidenceRefs"]);

/** The closed kind vocabulary, imported so the sweep tracks the source of truth. */
const REVISION_ENUM_TOKENS = new Set<string>(BRIEF_REVISION_KINDS);

/** The ONLY module allowed to carry the vocabulary — the employer-side revision contract itself. */
const CARRIER_MODULES = new Set(["./job-brief-revision.ts"]);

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
  kind: "property" | "enum-value";
  path: string;
  token: string;
}

/** Walk a JSON Schema: collect revision property names and kind enum values. */
function findRevisionVocabulary(node: unknown, path = "#"): VocabularyFinding[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findRevisionVocabulary(item, `${path}[${index}]`));
  }
  if (node === null || typeof node !== "object") return [];
  const findings: VocabularyFinding[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value !== null && typeof value === "object") {
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        if (REVISION_PROPERTY_TOKENS.has(propertyName)) {
          findings.push({ kind: "property", path: `${path}/${propertyName}`, token: propertyName });
        }
        findings.push(...findRevisionVocabulary(propertySchema, `${path}/${propertyName}`));
      }
    } else if (key === "enum" || key === "const") {
      const values = Array.isArray(value) ? value : [value];
      for (const enumValue of values) {
        if (typeof enumValue === "string" && REVISION_ENUM_TOKENS.has(enumValue)) {
          findings.push({ kind: "enum-value", path: `${path}/${key}`, token: enumValue });
        }
      }
    } else {
      findings.push(...findRevisionVocabulary(value, `${path}/${key}`));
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

describe("schema-package brief-revision-vocabulary sweep", () => {
  const moduleEntries = Object.entries(PACKAGE_MODULES);

  it("the glob registry is live: it discovers the package's modules, the carrier among them", () => {
    expect(moduleEntries.length).toBeGreaterThan(50);
    for (const carrier of CARRIER_MODULES) {
      expect(PACKAGE_MODULES[carrier], `${carrier} must be discovered`).toBeDefined();
    }
  });

  it("every Zod contract outside the revision carrier is revision-silent", () => {
    for (const [modulePath, exports] of moduleEntries) {
      if (CARRIER_MODULES.has(modulePath)) continue;
      for (const contract of zodExportsOf(exports)) {
        const findings = findRevisionVocabulary(serialize(contract.schema));
        expect(
          findings,
          `${modulePath}#${contract.name} grew brief-revision vocabulary (${JSON.stringify(findings)}) — ` +
            "the proposal derives from the private brief and org-internal records, so it must stay " +
            "invisible outside its employer-side contract " +
            "even if the fields change names.",
        ).toEqual([]);
      }
    }
  });

  it("anti-vacuity: the carrier's contracts DO carry every token the sweep hunts", () => {
    const kindFindings = findRevisionVocabulary(serialize(briefRevisionKindSchema));
    expect(new Set(kindFindings.map((finding) => finding.token))).toEqual(
      new Set(BRIEF_REVISION_KINDS),
    );
    const carrier = PACKAGE_MODULES["./job-brief-revision.ts"];
    expect(carrier).toBeDefined();
    const carrierFindings = zodExportsOf(carrier ?? {}).flatMap((contract) =>
      findRevisionVocabulary(serialize(contract.schema)),
    );
    expect(new Set(carrierFindings.map((finding) => finding.token))).toEqual(
      new Set([...BRIEF_REVISION_KINDS, ...REVISION_PROPERTY_TOKENS]),
    );
  });
});
