import { describe, expect, it } from "vitest";
import { apiScopeAdditionsWereRead } from "./api-scope-store";
import * as publicApi from "./index";

/**
 * The rules of adding, in the order a process meets them: nothing read at
 * import, every refusal before a read, then the first read — which finds the
 * core vocabulary, because no refused bundle kept an entry. The order of the
 * tests is the order of the state: this file is one process-wide state, read
 * for the first time in its last describe. (That a later bundle replaces an
 * earlier one before a read is pinned at the top of
 * ./api-scopes-added.test.ts.)
 */

const {
  apiScopeListSchema,
  apiScopeSchema,
  apiScopes,
  candidateOAuthScopes,
  CORE_API_SCOPES,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  employerOAuthScopes,
  installApiScopes,
} = publicApi;

const line = {
  en: "Test scope",
  ja: "テストの権限",
  "zh-Hans": "测试权限",
  "zh-Hant": "測試權限",
};

const valid = {
  scope: "test_added:read",
  consent: { candidate: line, employer: line },
};

describe("importing the package", () => {
  it("reads no scope: the whole public surface is evaluated and the additions are still open", () => {
    // Not vacuous: the import above evaluated every module the package publishes.
    expect(Object.keys(publicApi).length).toBeGreaterThan(500);
    expect(apiScopeSchema).toBeDefined();
    expect(apiScopeListSchema).toBeDefined();
    expect(apiScopeAdditionsWereRead()).toBe(false);
  });
});

describe("a bundle with a bad entry", () => {
  const refusals: readonly (readonly [name: string, entry: unknown, message: RegExp])[] = [
    ["an entry that is not an object", "test_other:read", /#1: an entry is an object/],
    [
      "a field an entry does not have",
      { ...valid, scope: "test_other:read", group: "search" },
      /#1 \("test_other:read"\): "group" is not a field of an entry/,
    ],
    [
      "a scope with no verb",
      { ...valid, scope: "test_other" },
      /#1 \("test_other"\): scope is <category>:<verb>/,
    ],
    [
      "a verb that is neither read nor write",
      { ...valid, scope: "test_other:convert" },
      /#1 \("test_other:convert"\): scope is <category>:<verb>/,
    ],
    [
      "a category that is not lowercase letters, digits and _",
      { ...valid, scope: "Test-Other:read" },
      /#1 \("Test-Other:read"\): scope is <category>:<verb>/,
    ],
    ["the wildcard", { ...valid, scope: "*" }, /#1 \("\*"\): scope is <category>:<verb>/],
    [
      "an OpenID Connect word",
      { ...valid, scope: "offline_access" },
      /#1 \("offline_access"\): scope is <category>:<verb>/,
    ],
    ["a scope that is not a string", { ...valid, scope: 7 }, /#1: scope is <category>:<verb>/],
    [
      "a core scope",
      { ...valid, scope: "posting:write" },
      /#1 \("posting:write"\): scope is a core scope/,
    ],
    [
      "the missing verb of a core category that has one verb",
      { ...valid, scope: "staff:write" },
      /#1 \("staff:write"\): the category "staff" is a core category/,
    ],
    [
      "the write verb of a read-only core category",
      { ...valid, scope: "analytics:write" },
      /#1 \("analytics:write"\): the category "analytics" is a core category/,
    ],
    [
      "a scope the bundle already used",
      { ...valid },
      /#1 \("test_added:read"\): scope appears twice in the bundle/,
    ],
    ["no consent", { scope: "test_other:read" }, /#1 \("test_other:read"\): consent is an object/],
    [
      "a consent that is not an object",
      { scope: "test_other:read", consent: "both" },
      /#1 \("test_other:read"\): consent is an object/,
    ],
    [
      "a side that is neither candidate nor employer",
      { scope: "test_other:read", consent: { staff: line } },
      /#1 \("test_other:read"\): consent has "staff", which is not a side/,
    ],
    [
      "a side named with no lines",
      { scope: "test_other:read", consent: { candidate: undefined } },
      /#1 \("test_other:read"\): consent\.candidate is an object keyed by locale/,
    ],
    [
      "a side whose lines are not an object",
      { scope: "test_other:read", consent: { candidate: "Test scope" } },
      /#1 \("test_other:read"\): consent\.candidate is an object keyed by locale/,
    ],
    [
      "a line missing a language",
      { scope: "test_other:read", consent: { employer: { ...line, ja: undefined } } },
      /#1 \("test_other:read"\): consent\.employer has no line for "ja"/,
    ],
    [
      "an empty line",
      { scope: "test_other:read", consent: { candidate: { ...line, "zh-Hant": "  " } } },
      /#1 \("test_other:read"\): consent\.candidate has no line for "zh-Hant"/,
    ],
    [
      "a line in a language the product does not speak",
      { scope: "test_other:read", consent: { candidate: { ...line, fr: "Portée de test" } } },
      /#1 \("test_other:read"\): consent\.candidate has "fr", which is not a language the product speaks/,
    ],
  ];

  it.each(refusals)(
    "refuses %s, naming the entry, before anything is read",
    (_name, entry, message) => {
      // The bad entry is second: the valid first entry must not be kept either.
      expect(() => installApiScopes([valid, entry])).toThrow(message);
      expect(apiScopeAdditionsWereRead()).toBe(false);
    },
  );

  it("refuses a bundle that is not an array", () => {
    expect(() => installApiScopes(valid as unknown as unknown[])).toThrow(
      /are an array of entries/,
    );
    expect(apiScopeAdditionsWereRead()).toBe(false);
  });
});

describe("the first read, after every refusal above", () => {
  it("finds the core vocabulary: no refused bundle kept an entry, not even its valid first one", () => {
    expect(apiScopeAdditionsWereRead()).toBe(false);
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
    expect(apiScopeAdditionsWereRead()).toBe(true);
    expect(candidateOAuthScopes()).toEqual([...CORE_CANDIDATE_OAUTH_SCOPES]);
    expect(employerOAuthScopes()).toEqual([...CORE_EMPLOYER_OAUTH_SCOPES]);
    expect(apiScopeListSchema.safeParse(["test_added:read"]).success).toBe(false);
  });

  it("from then on the same additions again change nothing, and different ones throw", () => {
    // Nothing was added before the read, so "the same" is the empty bundle.
    expect(() => installApiScopes([])).not.toThrow();
    expect(() => installApiScopes([valid])).toThrow(/can no longer change/);
    // A refused bundle is still refused for its entry, not for the read.
    expect(() => installApiScopes([{ ...valid, scope: "posting:write" }])).toThrow(
      /#0 \("posting:write"\): scope is a core scope/,
    );
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });
});
