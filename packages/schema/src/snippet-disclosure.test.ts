import { describe, expect, it } from "vitest";
import { z } from "zod";
import { candidateSearchFacetsSchema } from "./candidate-facets";
import { visibilityLevelSchema } from "./disclosure";
import { jobSearchFacetsSchema, jobSearchHitSchema } from "./job-search";
import { matchExplainedSectionSchema, matchExplanationSchema } from "./match";
import { searchHitSchema } from "./search";

// Snippets can contain names in free text. Any search that adds anonymous results must apply
// projectSnippet first.

/** A disclosure-level vocabulary finding inside a serialized contract. */
interface VocabularyFinding {
  kind: "property" | "enum-value";
  path: string;
  token: string;
}

/** Walk a JSON Schema: collect `visibility*` property names and `"anonymous"` enum/const values. */
function findDisclosureVocabulary(node: unknown, path = "#"): VocabularyFinding[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findDisclosureVocabulary(item, `${path}[${index}]`));
  }
  if (node === null || typeof node !== "object") return [];
  const findings: VocabularyFinding[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value !== null && typeof value === "object") {
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        if (/visibility/i.test(propertyName)) {
          findings.push({ kind: "property", path: `${path}/${propertyName}`, token: propertyName });
        }
        findings.push(...findDisclosureVocabulary(propertySchema, `${path}/${propertyName}`));
      }
    } else if (key === "enum" || key === "const") {
      const values = Array.isArray(value) ? value : [value];
      for (const enumValue of values) {
        if (typeof enumValue === "string" && /^anonymous$/i.test(enumValue)) {
          findings.push({ kind: "enum-value", path: `${path}/${key}`, token: enumValue });
        }
      }
    } else {
      findings.push(...findDisclosureVocabulary(value, `${path}/${key}`));
    }
  }
  return findings;
}

/** Collect every property name in a serialized JSON Schema (anti-vacuity support). */
function collectPropertyNames(node: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) collectPropertyNames(item, into);
    return into;
  }
  if (node === null || typeof node !== "object") return into;
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value !== null && typeof value === "object") {
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        into.add(propertyName);
        collectPropertyNames(propertySchema, into);
      }
    } else {
      collectPropertyNames(value, into);
    }
  }
  return into;
}

/**
 * THE registry of search-face wire contracts (inputs and hits). Every
 * contract that carries snippet/chunk text declares WHICH property carries
 * it (`snippetFields`) — the anti-vacuity clause asserts those properties
 * actually exist, so a rename cannot hollow the sweep out. Snippet-free
 * companions (the facet inputs) ride the same sweep because
 * a level axis sprouting on them is the same wiring trigger.
 */
const SEARCH_CONTRACT_REGISTRY = [
  { name: "searchHitSchema", schema: searchHitSchema, snippetFields: ["text"] },
  { name: "candidateSearchFacetsSchema", schema: candidateSearchFacetsSchema, snippetFields: [] },
  { name: "jobSearchHitSchema", schema: jobSearchHitSchema, snippetFields: ["snippet"] },
  { name: "jobSearchFacetsSchema", schema: jobSearchFacetsSchema, snippetFields: [] },
  {
    name: "matchExplainedSectionSchema",
    schema: matchExplainedSectionSchema,
    snippetFields: ["snippet"],
  },
  { name: "matchExplanationSchema", schema: matchExplanationSchema, snippetFields: ["snippet"] },
] as const;

function serialize(schema: z.ZodType): unknown {
  return z.toJSONSchema(schema, { unrepresentable: "any" });
}

describe("search-contract disclosure-vocabulary sweep", () => {
  it.each(SEARCH_CONTRACT_REGISTRY)(
    "$name carries NO disclosure-level vocabulary",
    ({ name, schema }) => {
      const findings = findDisclosureVocabulary(serialize(schema));
      expect(
        findings,
        `${name} grew disclosure-level vocabulary (${JSON.stringify(findings)}) — ` +
          "you are adding anonymous-level search exposure. Route the snippet/chunk text " +
          "through projectSnippet (packages/schema/src/disclosure.ts) and update this " +
          "registry.",
      ).toEqual([]);
    },
  );

  it("anti-vacuity: the registry is non-empty and every declared snippet field exists", () => {
    expect(SEARCH_CONTRACT_REGISTRY.length).toBeGreaterThan(0);
    const snippetBearing = SEARCH_CONTRACT_REGISTRY.filter(
      (entry) => entry.snippetFields.length > 0,
    );
    expect(snippetBearing.length).toBeGreaterThan(0);
    for (const entry of snippetBearing) {
      const properties = collectPropertyNames(serialize(entry.schema));
      for (const field of entry.snippetFields) {
        expect(
          properties.has(field),
          `${entry.name} no longer has a "${field}" property. ` +
            "Point snippetFields at the renamed chunk-text property",
        ).toBe(true);
      }
    }
  });

  it("fail path: a contract that grows a visibilityLevel axis, or a level enum under any other name, IS detected", () => {
    // Two inputs in one plant: the visibilityLevel property walks the name
    // branch and its own enum, the `audience` enum walks the value branch
    // under a name that says nothing about visibility.
    const grown = searchHitSchema.extend({
      visibilityLevel: visibilityLevelSchema,
      audience: z.enum(["none", "anonymous", "full"]),
    });
    expect(findDisclosureVocabulary(serialize(grown))).toEqual([
      { kind: "property", path: "#/visibilityLevel", token: "visibilityLevel" },
      { kind: "enum-value", path: "#/visibilityLevel/enum", token: "anonymous" },
      { kind: "enum-value", path: "#/audience/enum", token: "anonymous" },
    ]);
  });
});
