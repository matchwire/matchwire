import { BRIEF_REVISION_KINDS, JOB_BRIEF_FIELDS } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { productTools } from "./tools";

/**
 * The brief's candidate invisibility is structural, and this
 * sweep pins the tool-surface half of it. The four private brief fields
 * (`JOB_BRIEF_FIELDS`) may appear in the wire contract — name, title,
 * description, and the JSON Schema serializations of the declared
 * input/output shapes — of the two brief tools ONLY. Any other tool whose
 * contract grows one of these keys is a disclosure-boundary regression:
 * the brief must never ride out through search, matching, posting reads,
 * or any candidate-reachable surface. Keeping the brief physically separate
 * is the boundary.
 */

const BRIEF_TOOLS = new Set(["get_job_brief", "save_job_brief"]);

/** The whole wire-visible contract of one tool, as a single searchable string. */
function wireContractOf(tool: (typeof productTools)[number]): string {
  return JSON.stringify({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: z.toJSONSchema(z.object(tool.inputSchema), { unrepresentable: "any" }),
    outputSchema: z.toJSONSchema(z.object(tool.outputSchema), { unrepresentable: "any" }),
  });
}

describe("brief-field invisibility sweep", () => {
  it("the scanned key set is exactly the four-field vocabulary (anti-vacuity: an emptied list cannot pass)", () => {
    expect(JOB_BRIEF_FIELDS).toEqual([
      "meetCriteria",
      "declineCriteria",
      "salaryLatitude",
      "talkingPoints",
    ]);
  });

  it("the four JOB_BRIEF_FIELDS keys appear in NO tool contract outside the brief tools", () => {
    for (const tool of productTools) {
      if (BRIEF_TOOLS.has(tool.name)) continue;
      const contract = wireContractOf(tool);
      for (const field of JOB_BRIEF_FIELDS) {
        expect(
          contract.includes(field),
          `${tool.name} wire contract must not carry brief field "${field}"`,
        ).toBe(false);
      }
    }
  });

  it("the sweep is live: both brief tools DO carry all four fields (no vacuous pass)", () => {
    for (const name of BRIEF_TOOLS) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      if (tool === undefined) continue;
      const contract = wireContractOf(tool);
      for (const field of JOB_BRIEF_FIELDS) {
        expect(contract.includes(field), `${name} must carry "${field}"`).toBe(true);
      }
    }
  });
});

// A revision may reveal private employer feedback. Only the employer can read or decide it.
const REVISION_TOKENS = [...BRIEF_REVISION_KINDS, "proposedText", "evidenceRefs"] as const;
const REVISION_TOOLS = new Set([
  "get_job_brief_revision_proposal",
  "apply_job_brief_revision_proposal",
  "dismiss_job_brief_revision_proposal",
]);
/** The tokens the READ tool's contract must carry (the liveness half). */
const REVISION_READ_TOKENS = [...BRIEF_REVISION_KINDS, "proposedText"] as const;

describe("brief-revision invisibility sweep", () => {
  it("the revision vocabulary appears in NO tool contract outside the three revision tools", () => {
    for (const tool of productTools) {
      if (REVISION_TOOLS.has(tool.name)) continue;
      const contract = wireContractOf(tool);
      for (const token of REVISION_TOKENS) {
        expect(
          contract.includes(token),
          `${tool.name} wire contract must not carry revision vocabulary "${token}"`,
        ).toBe(false);
      }
    }
  });

  it("the sweep is live: the read tool DOES carry the kinds and proposedText; evidenceRefs rides no contract at all", () => {
    const read = productTools.find((tool) => tool.name === "get_job_brief_revision_proposal");
    expect(read).toBeDefined();
    if (read === undefined) return;
    const contract = wireContractOf(read);
    for (const token of REVISION_READ_TOKENS) {
      expect(contract.includes(token), `the read tool must carry "${token}"`).toBe(true);
    }
    for (const tool of productTools) {
      expect(
        wireContractOf(tool).includes("evidenceRefs"),
        `${tool.name} must not carry the stored-payload key "evidenceRefs"`,
      ).toBe(false);
    }
  });

  it("the exclusion set is exactly three registered employer-realm brief-scope tools (the names cannot be reused by another realm or scope)", () => {
    expect([...REVISION_TOOLS].sort()).toEqual([
      "apply_job_brief_revision_proposal",
      "dismiss_job_brief_revision_proposal",
      "get_job_brief_revision_proposal",
    ]);
    for (const name of REVISION_TOOLS) {
      const tool = productTools.find((candidate) => candidate.name === name);
      expect(tool, `${name} must be registered`).toBeDefined();
      expect(tool?.realm, `${name} realm`).toBe("employer");
      expect(tool?.scope, `${name} scope`).toBe("brief");
      // Outside BRIEF_TOOLS on purpose: the four-field sweep above keeps
      // walling the brief's own content out of these three contracts.
      expect(BRIEF_TOOLS.has(name)).toBe(false);
      for (const field of JOB_BRIEF_FIELDS) {
        expect(
          tool === undefined || wireContractOf(tool).includes(field),
          `${name} must not carry brief field "${field}"`,
        ).toBe(false);
      }
    }
  });
});
