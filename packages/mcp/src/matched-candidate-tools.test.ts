import { describe, expect, it } from "vitest";
import { z } from "zod";
import { listMatchedCandidatesTool, passMatchedCandidateTool } from "./matched-candidate-tools";

describe("list_matched_candidates and pass_matched_candidate contracts", () => {
  it("the contracts of both tools carry no decline vocabulary — the pass is reason-less on the wire", () => {
    const wire = JSON.stringify([
      z.toJSONSchema(z.object(listMatchedCandidatesTool.inputSchema), { unrepresentable: "any" }),
      z.toJSONSchema(z.object(listMatchedCandidatesTool.outputSchema), { unrepresentable: "any" }),
      z.toJSONSchema(z.object(passMatchedCandidateTool.inputSchema), { unrepresentable: "any" }),
      z.toJSONSchema(z.object(passMatchedCandidateTool.outputSchema), { unrepresentable: "any" }),
    ]);
    for (const token of ["match_passed", "company_unfit", "declineKind", "resumeAt", "paused"]) {
      expect(wire).not.toContain(token);
    }
    // The empty answer's reason is one generic seat, pinned by identity — the
    // edition's own word rides in `code` and nothing else rides beside it (no
    // seat for the module's sentence), and no edition-specific key or constant
    // is spelled on the wire (the EE-vocabulary guard counts the tokens).
    expect(Object.keys(listMatchedCandidatesTool.outputSchema).sort()).toEqual([
      "candidates",
      "emptyReason",
      "nextCursor",
    ]);
    const emptyReason = listMatchedCandidatesTool.outputSchema.emptyReason.unwrap();
    expect(Object.keys(emptyReason.shape)).toEqual(["code"]);
    expect(z.toJSONSchema(emptyReason, { unrepresentable: "any" })).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { code: { type: "string" } },
      required: ["code"],
      additionalProperties: false,
    });
  });
});
