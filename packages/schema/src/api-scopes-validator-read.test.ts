import { describe, expect, it } from "vitest";
import { apiScopeListSchema, installApiScopes } from "./api-scope";
import { apiScopeAdditionsWereRead } from "./api-scope-store";

/**
 * A validation is a read. This file's first read of the vocabulary is a
 * parse, so what fixes the additions here is the mint validator itself — the
 * path a process takes when its first use of a scope is minting a key.
 */

const line = { en: "Test scope", ja: "テストの権限", "zh-Hans": "测试权限", "zh-Hant": "測試權限" };

describe("the mint validator, as the first reader", () => {
  it("fixes the additions by validating: a scope added before the parse is accepted, and nothing can be added after it", () => {
    installApiScopes([{ scope: "test_added:write", consent: {} }]);
    expect(apiScopeAdditionsWereRead()).toBe(false);
    expect(apiScopeListSchema.parse(["test_added:write", "search:read"])).toEqual([
      "test_added:write",
      "search:read",
    ]);
    expect(apiScopeAdditionsWereRead()).toBe(true);
    expect(() =>
      installApiScopes([{ scope: "test_later:read", consent: { candidate: line } }]),
    ).toThrow(/can no longer change/);
    expect(apiScopeListSchema.safeParse(["test_later:read"]).success).toBe(false);
    // The wildcard is still all-or-nothing beside an added scope.
    expect(apiScopeListSchema.parse(["*"])).toEqual(["*"]);
    expect(apiScopeListSchema.safeParse(["*", "test_added:write"]).success).toBe(false);
    expect(apiScopeListSchema.safeParse(["test_added:write", "test_added:write"]).success).toBe(
      false,
    );
  });
});
