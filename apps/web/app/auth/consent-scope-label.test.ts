import { describe, expect, it } from "vitest";
import { consentScopeLabel } from "./consent-scope-label";

describe("consentScopeLabel", () => {
  const catalog = (scope: string) => (scope === "search:read" ? "Search jobs" : scope);

  it("is the loader's line for an added scope, the catalog's for a core one, and the scope itself otherwise", () => {
    const added = { "test_ee:read": "test-ee scope, candidate (ja)" };
    expect(consentScopeLabel("test_ee:read", added, catalog)).toBe("test-ee scope, candidate (ja)");
    expect(consentScopeLabel("search:read", added, catalog)).toBe("Search jobs");
    expect(consentScopeLabel("openid", added, catalog)).toBe("openid");
  });

  it("reads the loader's lines by own key: a name every object has is not a line", () => {
    expect(consentScopeLabel("constructor", {}, catalog)).toBe("constructor");
    expect(consentScopeLabel("toString", {}, catalog)).toBe("toString");
  });
});
