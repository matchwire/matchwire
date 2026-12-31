import { MATCH_DECLINE_KINDS, MATCH_DECLINE_LAPSE_CAUSES } from "@matchwire/schema";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

// Even a reason code could reveal an employer's private decision.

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

/** Exact-match decline property names (exact, not substring — tool contracts legitimately carry `resume`). */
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

/** The declared input+output JSON Schemas of one tool, serialized. */
function schemaContractOf(tool: (typeof productTools)[number]): unknown {
  return {
    inputSchema: z.toJSONSchema(z.object(tool.inputSchema), { unrepresentable: "any" }),
    outputSchema: z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
  };
}

describe("tool-surface decline-vocabulary sweep (ADR-0137)", () => {
  it("NO product tool carries decline vocabulary — no exemption set exists", () => {
    expect(productTools.length).toBeGreaterThan(0);
    for (const tool of productTools) {
      const findings = findDeclineVocabulary(schemaContractOf(tool));
      expect(
        findings,
        `${tool.name} grew decline vocabulary (${JSON.stringify(findings)}) — the employer ` +
          "decline is invisible through MCP and its verbs are human-UI-only (ADR-0137); " +
          "there is no legitimate carrier, so there is no exemption to extend.",
      ).toEqual([]);
    }
  });
});
