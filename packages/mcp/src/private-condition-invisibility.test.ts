import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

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

/** Exact-match rule-internal property names (exact, not substring). */
const RULE_PROPERTY_TOKENS = new Set([
  "rule",
  "ruleKind",
  "conceptTags",
  "concept_tags",
  "anyOfTerms",
  "effectCount",
]);

/** The compiled-rule kind vocabulary — enum values that must never surface. */
const RULE_ENUM_TOKENS = new Set(["relax_salary", "relax_workstyle", "relax_location"]);

interface VocabularyFinding {
  kind: "property" | "enum-value";
  path: string;
  token: string;
}

/** Walk a JSON Schema: collect rule-internal property names and rule-kind enum values. */
function findRuleVocabulary(node: unknown, path = "#"): VocabularyFinding[] {
  if (Array.isArray(node)) {
    return node.flatMap((item, index) => findRuleVocabulary(item, `${path}[${index}]`));
  }
  if (node === null || typeof node !== "object") return [];
  const findings: VocabularyFinding[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "properties" && value !== null && typeof value === "object") {
      for (const [propertyName, propertySchema] of Object.entries(value)) {
        if (RULE_PROPERTY_TOKENS.has(propertyName)) {
          findings.push({ kind: "property", path: `${path}/${propertyName}`, token: propertyName });
        }
        findings.push(...findRuleVocabulary(propertySchema, `${path}/${propertyName}`));
      }
    } else if (key === "enum" || key === "const") {
      const values = Array.isArray(value) ? value : [value];
      for (const enumValue of values) {
        if (typeof enumValue === "string" && RULE_ENUM_TOKENS.has(enumValue)) {
          findings.push({ kind: "enum-value", path: `${path}/${key}`, token: enumValue });
        }
      }
    } else {
      findings.push(...findRuleVocabulary(value, `${path}/${key}`));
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

describe("tool-surface rule-internals sweep (ADR-0167)", () => {
  it("NO product tool carries the compiled-rule vocabulary — no exemption set exists", () => {
    expect(productTools.length).toBeGreaterThan(0);
    for (const tool of productTools) {
      const findings = findRuleVocabulary(schemaContractOf(tool));
      expect(
        findings,
        `${tool.name} grew rule-internal vocabulary (${JSON.stringify(findings)}) — the compiled ` +
          "rule, the concept tags, and effect counts never leave the server on any wire " +
          "(ADR-0167 non-disclosure of internals); there is no legitimate carrier.",
      ).toEqual([]);
    }
  });

  it("the sweep sees the four job-conditions tools (the employer-side mirror, same three facts)", () => {
    // The row projection is exactly the candidate side's: text + classification + enabled + id. A
    // banned-token list only reaches the spellings it names (the judge smuggled `ruleJson` and a
    // renamed carrier of the compiled rule past it), so the output's key SET is pinned by identity
    // and closed (`additionalProperties: false`) — a fifth key of any spelling reddens this.
    const ROW_KEYS = ["classification", "conditionId", "enabled", "text"];
    const outputs: ReadonlyArray<readonly [name: string, rows: string | null, keys: string[]]> = [
      ["get_job_conditions", "conditions", ROW_KEYS],
      ["add_job_conditions", "added", ROW_KEYS],
      ["delete_job_condition", null, ["conditionId"]],
      ["set_job_condition_enabled", null, ["conditionId", "enabled"]],
    ];
    for (const [name, rows, keys] of outputs) {
      const tool = productTools.find((candidate) => candidate.name === name);
      if (tool === undefined) throw new Error(`${name} must be registered`);
      expect(JSON.stringify(schemaContractOf(tool))).not.toMatch(/"(rule|conceptTags)"/);
      const output = z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }) as {
        properties: Record<
          string,
          { items?: { properties: object; additionalProperties?: boolean } }
        >;
        additionalProperties?: boolean;
      };
      const row = rows === null ? output : output.properties[rows]?.items;
      if (row === undefined) throw new Error(`${name} output has no ${rows}[] rows`);
      expect(Object.keys(row.properties).sort(), `${name} output keys`).toEqual(keys);
      expect(row.additionalProperties, `${name} output is closed`).toBe(false);
    }
  });
});
