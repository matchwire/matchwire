import { describe, expect, it } from "vitest";
import { grantedAddedScopeLabels } from "./added-scope-labels.server";

/**
 * This process added no scope, which is one state of the vocabulary: there is
 * no line to hand over. The server that added one is
 * ./mcp-oauth-added-scopes.integration.test.ts.
 */
describe("grantedAddedScopeLabels with nothing added", () => {
  it("hands a consent screen no line, whatever the grant holds", () => {
    for (const side of ["candidate", "employer"] as const) {
      expect(
        grantedAddedScopeLabels(side, "ja", ["search:read", "test_ee:read", "constructor"]),
      ).toEqual({});
    }
  });
});
