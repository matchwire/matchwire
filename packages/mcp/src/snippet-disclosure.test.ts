import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

// Free text in snippets may include personal details even when structured fields are hidden.

// The same DB-free module mocks as tool-surface.test.ts: the registry
// references these at module-evaluation time, and the sweep must run in the
// unit lane without any configured database.
vi.mock("@matchwire/rag", () => ({
  search: vi.fn(),
  matchJobsForPerson: vi.fn(),
  matchPersonsForJob: vi.fn(),
  matchDegradation: vi.fn(),
  searchJobsForViewer: vi.fn(),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  SAVED_SEARCH_LIMIT: 50,
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

/**
 * Tools whose contracts legitimately carry disclosure-level vocabulary
 * because they ARE the disclosure gate's output: `list_job_interests`
 * returns the `kind: "anonymous"` person union whose payload is the
 * snippet-free `anonymousCandidateProfileSchema` — correctly wired, nothing
 * to project. Adding a tool here requires the same proof: the anonymous
 * branch must carry no snippet/chunk text, or route it via projectSnippet.
 * `get_disclosure_ledger` carries the level vocabulary because it
 * IS the person's own consent ledger — the folded `activeLevel` and each
 * receipt's granted level; its contract carries organization names, ids,
 * instants, and counts only, so there is no snippet/chunk text to project.
 * `get_candidate_profile` is the person's own read and always answers
 * `full`, but its contract keeps the `level` enum and the anonymous
 * branch, whose payload is the snippet-free
 * `anonymousCandidateProfileSchema` — nothing to project. `list_matched_candidates` returns the SAME person union
 * as `list_job_interests` — the identified arm under the organization's
 * full grant, else the snippet-free anonymous projection — nothing to
 * project.
 */
const DISCLOSURE_WIRED_TOOLS = new Set([
  "list_job_interests",
  "list_matched_candidates",
  "get_disclosure_ledger",
  "get_candidate_profile",
]);

/**
 * The snippet-bearing search tools the sweep exists to guard — the
 * anti-vacuity clause pins each one to its chunk-text output property, so
 * a rename or removal cannot hollow the sweep out.
 */
const SNIPPET_BEARING_TOOLS = [
  { name: "search", snippetField: "text" },
  { name: "search_job_postings", snippetField: "snippet" },
] as const;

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

/** The declared input+output JSON Schemas of one tool, serialized. */
function schemaContractOf(tool: (typeof productTools)[number]): unknown {
  return {
    inputSchema: z.toJSONSchema(z.object(tool.inputSchema), { unrepresentable: "any" }),
    outputSchema: z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
  };
}

describe("tool-surface disclosure-vocabulary sweep", () => {
  it("no tool outside the disclosure-wired set carries disclosure-level vocabulary", () => {
    for (const tool of productTools) {
      if (DISCLOSURE_WIRED_TOOLS.has(tool.name)) continue;
      const findings = findDisclosureVocabulary(schemaContractOf(tool));
      expect(
        findings,
        `${tool.name} grew disclosure-level vocabulary (${JSON.stringify(findings)}) — ` +
          "you are adding anonymous-level search exposure. Route snippet/chunk text " +
          "through projectSnippet (@matchwire/schema) and update the registries in the " +
          "two snippet-disclosure sweeps.",
      ).toEqual([]);
    }
  });

  it("anti-vacuity: the disclosure-wired exemption is live (no vacuous allowlist)", () => {
    expect(DISCLOSURE_WIRED_TOOLS.size).toBeGreaterThan(0);
    for (const name of DISCLOSURE_WIRED_TOOLS) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      if (tool === undefined) continue;
      const findings = findDisclosureVocabulary(schemaContractOf(tool));
      expect(
        findings.length,
        `${name} no longer carries disclosure vocabulary — drop it from the exemption`,
      ).toBeGreaterThan(0);
    }
  });

  it("anti-vacuity: every snippet-bearing search tool is registered and carries its chunk-text field", () => {
    for (const { name, snippetField } of SNIPPET_BEARING_TOOLS) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      if (tool === undefined) continue;
      const properties = collectPropertyNames(
        z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
      );
      expect(
        properties.has(snippetField),
        `${name} output no longer has a "${snippetField}" property. ` +
          "Point SNIPPET_BEARING_TOOLS at the renamed chunk-text property",
      ).toBe(true);
    }
  });

  it("fail path: a tool input that grows a visibilityLevel axis IS detected", () => {
    const grownInput = {
      query: z.string(),
      visibilityLevel: z.enum(["none", "anonymous", "full"]),
    };
    const findings = findDisclosureVocabulary(
      z.toJSONSchema(z.object(grownInput), { unrepresentable: "any" }),
    );
    expect(findings.some((finding) => finding.kind === "property")).toBe(true);
    expect(findings.some((finding) => finding.kind === "enum-value")).toBe(true);
  });
});
