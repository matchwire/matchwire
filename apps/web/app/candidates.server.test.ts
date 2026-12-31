import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("employer surfaces read through the organization choke (ADR-0200)", () => {
  it("the employer-facing server modules never call the raw profile read", () => {
    for (const module of [
      "./candidates.server.ts",
      "./verification.server.ts",
      "./jobs.server.ts",
      "./evaluation-requests.server.ts",
    ]) {
      const source = readFileSync(new URL(module, import.meta.url), "utf8");
      // The replacement (`getCandidateProfileForOrganization`) contains the
      // banned name as a prefix, so the word boundary avoids a false
      // positive; `getCandidateProfilesByTokens` (a keyed fetch the match
      // band folds itself) survives the boundary the same way.
      expect(source, module).not.toMatch(/\bgetCandidateProfile\b/);
    }
  });
});
