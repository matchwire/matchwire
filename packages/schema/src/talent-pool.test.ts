import { describe, expect, it } from "vitest";
import {
  TALENT_POOL_KINDS,
  TALENT_POOL_MEMBER_SOURCES,
  WATCHLIST_POOL_NAME,
  talentPoolKindSchema,
  talentPoolMemberSourceSchema,
} from "./talent-pool";

/**
 * The pool vocabularies are locked and refuse unknown values.
 */

describe("talent-pool vocabularies", () => {
  it("locks TALENT_POOL_KINDS (additive-only)", () => {
    expect(TALENT_POOL_KINDS).toEqual(["target", "pool", "watchlist"]);
  });

  it("locks TALENT_POOL_MEMBER_SOURCES (additive-only)", () => {
    expect(TALENT_POOL_MEMBER_SOURCES).toEqual(["manual"]);
  });

  it("locks the reserved watchlist name", () => {
    expect(WATCHLIST_POOL_NAME).toBe("気になる");
  });

  it("refuses unknown kinds and sources", () => {
    expect(talentPoolKindSchema.safeParse("shortlist").success).toBe(false);
    expect(talentPoolKindSchema.safeParse("").success).toBe(false);
    expect(talentPoolMemberSourceSchema.safeParse("import").success).toBe(false);
    expect(talentPoolMemberSourceSchema.safeParse("rule").success).toBe(false);
    expect(talentPoolMemberSourceSchema.safeParse("").success).toBe(false);
  });

  it("parses every locked kind and source", () => {
    for (const kind of TALENT_POOL_KINDS) {
      expect(talentPoolKindSchema.parse(kind)).toBe(kind);
    }
    for (const source of TALENT_POOL_MEMBER_SOURCES) {
      expect(talentPoolMemberSourceSchema.parse(source)).toBe(source);
    }
  });
});
