import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MATCH_DECLINE_KINDS,
  MATCH_DECLINE_LAPSE_CAUSES,
  matchDeclineKindSchema,
} from "./employer-decision";

// An employer's reason and cooling date must remain private. Only schema fields and values can
// expose them.

/** Exact-match decline property names (exact, not substring — candidate contracts legitimately carry `resume`). */
const DECLINE_PROPERTY_TOKENS = new Set([
  "declineKind",
  "declineNote",
  "declineResumeAt",
  "resumeAt",
  "resume_at",
  "lapseCause",
  "lapse_cause",
]);

/** The closed reason + lapse vocabularies, imported so the sweep tracks the source of truth. */
const DECLINE_ENUM_TOKENS = new Set<string>([
  ...MATCH_DECLINE_KINDS,
  ...MATCH_DECLINE_LAPSE_CAUSES,
]);

/**
 * The ONLY modules allowed to carry the vocabulary — the employer-side
 * contracts (ADR-0137: the reason is the organization's internal record).
 * Adding a module here requires the same proof as the disclosure-wired
 * exemption in the snippet sweeps: its contracts must be employer-realm
 * only, and the anti-vacuity clause keeps the entry honest.
 */
const CARRIER_MODULES = new Set(["./employer-decision.ts"]);

// Vitest runs on Vite, whose `import.meta.glob` must be spelled literally
// (it is statically replaced at transform time). The package's tsconfig
// deliberately omits `vite/client` types (source builds with tsup), so each
// test file that calls it augments ImportMeta itself.
declare global {
  interface ImportMeta {
    glob<T>(patterns: string[], options: { eager: true }): Record<string, T>;
  }
}

/**
 * Every source module in the package (tests and the re-export barrel
 * excluded), eagerly imported — the sweep's registry is the filesystem, so
 * a new candidate-facing contract module cannot silently skip it.
 */
const PACKAGE_MODULES = import.meta.glob<Record<string, unknown>>(
  ["./*.ts", "./boundary/*.ts", "!./**/*.test.ts", "!./index.ts"],
  { eager: true },
);

interface VocabularyFinding {
  kind: "property" | "enum-value";
  path: string;
  token: string;
}

/** Walk a JSON Schema: collect decline property names and reason/lapse enum values. */
function findDeclineVocabulary(node: unknown, path = "#"): VocabularyFinding[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findDeclineVocabulary(item, `${path}[${index}]`));
  }
  if (node === null || typeof node !== "object") return [];
  const findings: VocabularyFinding[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value !== null && typeof value === "object") {
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        if (DECLINE_PROPERTY_TOKENS.has(propertyName)) {
          findings.push({ kind: "property", path: `${path}/${propertyName}`, token: propertyName });
        }
        findings.push(...findDeclineVocabulary(propertySchema, `${path}/${propertyName}`));
      }
    } else if (key === "enum" || key === "const") {
      const values = Array.isArray(value) ? value : [value];
      for (const enumValue of values) {
        if (typeof enumValue === "string" && DECLINE_ENUM_TOKENS.has(enumValue)) {
          findings.push({ kind: "enum-value", path: `${path}/${key}`, token: enumValue });
        }
      }
    } else {
      findings.push(...findDeclineVocabulary(value, `${path}/${key}`));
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

describe("schema-package decline-vocabulary sweep (ADR-0137)", () => {
  const moduleEntries = Object.entries(PACKAGE_MODULES);

  it("the glob registry is live: it discovers the package's modules, the carrier among them", () => {
    expect(moduleEntries.length).toBeGreaterThan(50);
    for (const carrier of CARRIER_MODULES) {
      expect(PACKAGE_MODULES[carrier], `${carrier} must be discovered`).toBeDefined();
    }
  });

  it("every Zod contract outside the employer-side carrier allowlist is decline-silent", () => {
    for (const [modulePath, exports] of moduleEntries) {
      if (CARRIER_MODULES.has(modulePath)) continue;
      for (const contract of zodExportsOf(exports)) {
        const findings = findDeclineVocabulary(serialize(contract.schema));
        expect(
          findings,
          `${modulePath}#${contract.name} grew decline vocabulary (${JSON.stringify(findings)}) — ` +
            "the employer decline must stay invisible outside the employer-side contracts " +
            "(ADR-0137); this sweep pins the absence, never relax it by renaming.",
        ).toEqual([]);
      }
    }
  });

  it("anti-vacuity: the carrier's vocabulary schemas DO carry every token the sweep hunts", () => {
    const kindFindings = findDeclineVocabulary(serialize(matchDeclineKindSchema));
    expect(new Set(kindFindings.map((finding) => finding.token))).toEqual(
      new Set(MATCH_DECLINE_KINDS),
    );
    const carrier = PACKAGE_MODULES["./employer-decision.ts"];
    expect(carrier).toBeDefined();
    const carrierFindings = zodExportsOf(carrier ?? {}).flatMap((contract) =>
      findDeclineVocabulary(serialize(contract.schema)),
    );
    expect(new Set(carrierFindings.map((finding) => finding.token))).toEqual(
      new Set([...MATCH_DECLINE_KINDS, ...MATCH_DECLINE_LAPSE_CAUSES]),
    );
  });
});
