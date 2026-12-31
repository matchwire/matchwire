import { describe, expect, it } from "vitest";
import {
  type ApiScope,
  type ApiScopeAddition,
  addedApiScopeConsentLabels,
  apiScopeListSchema,
  apiScopeSchema,
  apiScopes,
  CORE_API_SCOPES,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  candidateOAuthScopes,
  employerOAuthScopes,
  hasApiScope,
  installApiScopes,
} from "./api-scope";
import { readApiScopeAdditions } from "./api-scope-store";
import { SUPPORTED_LOCALES } from "./locale";

/**
 * The vocabulary WITH additions. The additions are fixed from the first read
 * on, and a test file is its own process-wide state, so the state "nothing
 * added" is pinned in ./api-scope.test.ts and the rules of adding in
 * ./api-scopes-install.test.ts — never here.
 */

function lines(side: string): Record<(typeof SUPPORTED_LOCALES)[number], string> {
  return {
    en: `Test scope, ${side} (en)`,
    ja: `テストの権限、${side}（ja）`,
    "zh-Hans": `测试权限，${side}（zh-Hans）`,
    "zh-Hant": `測試權限，${side}（zh-Hant）`,
  };
}

const candidateLines = lines("candidate");
const employerLines = lines("employer");

/** The four things an entry can say about consent, one scope each. */
const forBoth: ApiScopeAddition = {
  scope: "test_both:read",
  consent: { candidate: candidateLines, employer: employerLines },
};
const forCandidate: ApiScopeAddition = {
  scope: "test_candidate:write",
  consent: { candidate: candidateLines },
};
const forEmployer: ApiScopeAddition = {
  scope: "test_employer:read",
  consent: { employer: employerLines },
};
const forKeysOnly: ApiScopeAddition = { scope: "test_keys:write", consent: {} };

// Before any read, a later bundle replaces an earlier one: the scope put first is in no list below.
installApiScopes([{ ...forBoth, scope: "test_replaced:read" }]);
installApiScopes([forBoth, forCandidate, forEmployer, forKeysOnly]);

const ADDED = ["test_both:read", "test_candidate:write", "test_employer:read", "test_keys:write"];

describe("the API scopes with four added", () => {
  it("lists the core scopes first and the added ones after them, in the order they were added", () => {
    expect(apiScopes()).toEqual([...CORE_API_SCOPES, ...ADDED]);
    expect(apiScopes()).not.toContain("test_replaced:read");
  });

  it("puts an added scope on the side whose line it carries, and on no other", () => {
    expect(candidateOAuthScopes()).toEqual([
      ...CORE_CANDIDATE_OAUTH_SCOPES,
      "test_both:read",
      "test_candidate:write",
    ]);
    expect(employerOAuthScopes()).toEqual([
      ...CORE_EMPLOYER_OAUTH_SCOPES,
      "test_both:read",
      "test_employer:read",
    ]);
    // `{}`: grantable to an API key, a consent away on neither side.
    expect(candidateOAuthScopes()).not.toContain("test_keys:write");
    expect(employerOAuthScopes()).not.toContain("test_keys:write");
  });

  it("validates an added scope like a core one, alone or in a mintable list", () => {
    for (const scope of ADDED) {
      expect(apiScopeSchema.parse(scope)).toBe(scope);
    }
    expect(apiScopeListSchema.parse(["test_keys:write", "search:read"])).toEqual([
      "test_keys:write",
      "search:read",
    ]);
    expect(apiScopeSchema.safeParse("test_replaced:read").success).toBe(false);
    expect(apiScopeSchema.safeParse("test_both:write").success).toBe(false);
    expect(apiScopeListSchema.safeParse(["test_both:read", "test_both:read"]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["*", "test_both:read"]).success).toBe(false);
    expect(apiScopeListSchema.parse(["*"])).toEqual(["*"]);
  });

  it("is satisfied by exact membership or the sole wildcard, like a core scope", () => {
    const required = "test_keys:write" as ApiScope;
    expect(hasApiScope(["test_keys:write"], required)).toBe(true);
    expect(hasApiScope(["*"], required)).toBe(true);
    expect(hasApiScope(["test_both:read"], required)).toBe(false);
    expect(hasApiScope([...CORE_API_SCOPES], required)).toBe(false);
  });

  it("hands each side its own lines in the language asked for, and no core scope's", () => {
    expect(addedApiScopeConsentLabels("candidate", "ja")).toEqual({
      "test_both:read": "テストの権限、candidate（ja）",
      "test_candidate:write": "テストの権限、candidate（ja）",
    });
    expect(addedApiScopeConsentLabels("employer", "en")).toEqual({
      "test_both:read": "Test scope, employer (en)",
      "test_employer:read": "Test scope, employer (en)",
    });
    for (const locale of SUPPORTED_LOCALES) {
      expect(Object.keys(addedApiScopeConsentLabels("candidate", locale))).toEqual([
        "test_both:read",
        "test_candidate:write",
      ]);
      expect(Object.keys(addedApiScopeConsentLabels("employer", locale))).toEqual([
        "test_both:read",
        "test_employer:read",
      ]);
    }
  });

  it("keeps a frozen copy: neither the bundle's own objects nor a reader of the store can change it", () => {
    const mutable = candidateLines as Record<string, string>;
    const before = mutable.ja;
    mutable.ja = "changed after the install";
    try {
      expect(addedApiScopeConsentLabels("candidate", "ja")["test_both:read"]).toBe(
        "テストの権限、candidate（ja）",
      );
    } finally {
      mutable.ja = before ?? "";
    }
    const kept = readApiScopeAdditions();
    expect(Object.isFrozen(kept)).toBe(true);
    expect(kept).toHaveLength(4);
    for (const addition of kept) {
      expect(Object.isFrozen(addition), addition.scope).toBe(true);
      expect(Object.isFrozen(addition.consent), addition.scope).toBe(true);
      for (const copy of Object.values(addition.consent)) {
        expect(Object.isFrozen(copy), addition.scope).toBe(true);
      }
    }
  });

  it("takes the same bundle again and refuses a different one, now that the vocabulary was read", () => {
    expect(() => installApiScopes([forBoth, forCandidate, forEmployer, forKeysOnly])).not.toThrow();
    expect(() => installApiScopes([forBoth])).toThrow(/can no longer change/);
    expect(() => installApiScopes([])).toThrow(/can no longer change/);
    expect(apiScopes()).toHaveLength(36);
  });
});
