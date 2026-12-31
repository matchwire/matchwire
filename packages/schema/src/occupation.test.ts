import { describe, expect, it } from "vitest";
import {
  DESIRED_OCCUPATIONS_CEILING,
  JOB_OCCUPATIONS_CEILING,
  normalizeOccupationQuery,
  occupationInputListSchema,
  occupationListSchema,
  occupationNameInputSchema,
  occupationNumbersOnly,
  type OccupationRef,
  occupationRefNamedSchema,
  occupationRefSchema,
  occupationsAreUnique,
  withOccupationNumbersOnly,
} from "./occupation";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

const SRE_ID = "c40a2919-48a9-40ea-b506-1f34f693496d";
const OPS_ID = "00000000-0000-4000-8000-000000000002";
const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

describe("occupationRefSchema — one occupation reference { id, name? } (ADR-0237)", () => {
  it("accepts { id, name } and { id } and preserves them as given", () => {
    expect(occupationRefSchema.parse({ id: SRE_ID, name: "SRE" })).toEqual({
      id: SRE_ID,
      name: "SRE",
    });
    expect(occupationRefSchema.parse({ id: SRE_ID })).toEqual({ id: SRE_ID });
  });

  it("rejects the retired two-state keys (kind / uri / label / text / provenance) — the object is strict", () => {
    for (const bad of [
      { kind: "canonical", uri: "http://data.europa.eu/esco/occupation/c40a2919", label: "SRE" },
      { kind: "verbatim", text: "SRE" },
      { id: SRE_ID, name: "SRE", kind: "canonical" },
      { id: SRE_ID, name: "SRE", provenance: "manual" },
      { id: SRE_ID, name: "SRE", uri: "http://data.europa.eu/esco/occupation/c40a2919" },
      { id: SRE_ID, name: "SRE", label: "SRE" },
      { id: SRE_ID, name: "SRE", text: "SRE" },
    ]) {
      expect(occupationRefSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects a missing or non-uuid id (an ESCO URI is not a number)", () => {
    for (const bad of [
      { name: "SRE" },
      { id: "not-a-uuid", name: "SRE" },
      { id: "http://data.europa.eu/esco/occupation/c40a2919", name: "SRE" },
      { id: "", name: "SRE" },
      { id: 1, name: "SRE" },
    ]) {
      expect(occupationRefSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("rejects an empty, whitespace-only or untrimmed name", () => {
    for (const name of ["", " ", "  ", "\n", " SRE", "SRE ", "\tSRE"]) {
      expect(
        occupationRefSchema.safeParse({ id: SRE_ID, name }).success,
        JSON.stringify(name),
      ).toBe(false);
    }
    expect(occupationRefSchema.safeParse({ id: SRE_ID, name: "Site Reliability" }).success).toBe(
      true,
    );
  });
});

describe("occupationRefNamedSchema — the displayed element carries name", () => {
  it("accepts { id, name } and rejects { id } with the issue at name", () => {
    expect(occupationRefNamedSchema.safeParse({ id: SRE_ID, name: "SRE" }).success).toBe(true);
    const rejected = occupationRefNamedSchema.safeParse({ id: SRE_ID });
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues.map((issue) => issue.path)).toEqual([["name"]]);
    }
  });

  it("keeps the canonical element's rules (strict keys, uuid id, trimmed non-empty name)", () => {
    expect(occupationRefNamedSchema.safeParse({ id: "not-a-uuid", name: "SRE" }).success).toBe(
      false,
    );
    expect(occupationRefNamedSchema.safeParse({ id: SRE_ID, name: "" }).success).toBe(false);
    expect(
      occupationRefNamedSchema.safeParse({ id: SRE_ID, name: "SRE", provenance: "manual" }).success,
    ).toBe(false);
  });
});

describe("occupationNumbersOnly — the save chokes' strip", () => {
  it("keeps every number in the input's order and drops every name; [] stays []", () => {
    expect(
      occupationNumbersOnly([
        { id: OPS_ID, name: "Internal IT" },
        { id: SRE_ID },
        { id: uuidOf(3), name: "x" },
      ]),
    ).toEqual([{ id: OPS_ID }, { id: SRE_ID }, { id: uuidOf(3) }]);
    expect(occupationNumbersOnly([])).toEqual([]);
  });

  it("returns new objects and leaves the input untouched", () => {
    const input = [{ id: SRE_ID, name: "SRE" }];
    const stripped = occupationNumbersOnly(input);
    expect(stripped[0]).not.toBe(input[0]);
    expect(input).toEqual([{ id: SRE_ID, name: "SRE" }]);
    expect("name" in (stripped[0] ?? {})).toBe(false);
  });
});

describe("withOccupationNumbersOnly — the stored shape of a candidate-side document", () => {
  it("drops every name from desiredOccupations, keeps the order, and leaves every other key the same reference", () => {
    const basics = { name: "Dev" };
    const skills = [{ name: "Go" }];
    const stored = withOccupationNumbersOnly({
      basics,
      skills,
      desiredOccupations: [
        { id: OPS_ID, name: "Internal IT" },
        { id: SRE_ID },
        { id: uuidOf(3), name: "x" },
      ],
    });
    expect(stored.desiredOccupations).toEqual([{ id: OPS_ID }, { id: SRE_ID }, { id: uuidOf(3) }]);
    expect(stored.basics).toBe(basics);
    expect(stored.skills).toBe(skills);
  });

  it("an absent list stays absent (the same object back), and [] stays []", () => {
    const bare: { basics: { name: string }; desiredOccupations?: OccupationRef[] } = {
      basics: { name: "Dev" },
    };
    expect(withOccupationNumbersOnly(bare)).toBe(bare);
    expect("desiredOccupations" in withOccupationNumbersOnly(bare)).toBe(false);
    expect(withOccupationNumbersOnly({ desiredOccupations: [] })).toEqual({
      desiredOccupations: [],
    });
  });
});

describe("occupationListSchema — the ONE list rule (ceiling + unique by id)", () => {
  it("occupationsAreUnique keys on id alone — names never separate or join references", () => {
    expect(
      occupationsAreUnique([
        { id: SRE_ID, name: "SRE" },
        { id: OPS_ID, name: "SRE" },
      ]),
    ).toBe(true);
    expect(
      occupationsAreUnique([
        { id: SRE_ID, name: "SRE" },
        { id: SRE_ID, name: "Alternative name" },
      ]),
    ).toBe(false);
    expect(occupationsAreUnique([{ id: SRE_ID }, { id: SRE_ID }])).toBe(false);
    expect(occupationsAreUnique([])).toBe(true);
  });

  it("rejects the same id twice and accepts exactly the ceiling, rejecting one more", () => {
    const list = occupationListSchema(3);
    expect(list.safeParse([{ id: SRE_ID }, { id: SRE_ID, name: "x" }]).success).toBe(false);
    const three = [1, 2, 3].map((n) => ({ id: uuidOf(n), name: `Role ${n}` }));
    expect(list.safeParse(three).success).toBe(true);
    expect(list.safeParse([...three, { id: uuidOf(4), name: "Role 4" }]).success).toBe(false);
    expect(list.safeParse([]).success).toBe(true);
  });

  it("the canonical element (the default, every write boundary) takes { id } alone; the displayed element requires name", () => {
    expect(occupationListSchema(2).safeParse([{ id: SRE_ID }]).success).toBe(true);
    expect(occupationListSchema(2).safeParse([{ id: SRE_ID, name: "SRE" }]).success).toBe(true);
    const rejected = occupationListSchema(2, occupationRefNamedSchema).safeParse([
      { id: SRE_ID, name: "SRE" },
      { id: OPS_ID },
    ]);
    expect(rejected.success).toBe(false);
    if (!rejected.success) {
      expect(rejected.error.issues.map((issue) => issue.path)).toEqual([[1, "name"]]);
    }
  });

  it("the two ceilings are the spec's numbers", () => {
    expect(DESIRED_OCCUPATIONS_CEILING).toBe(20);
    expect(JOB_OCCUPATIONS_CEILING).toBe(3);
  });
});

describe("normalizeOccupationQuery (flat key)", () => {
  it("folds case", () => {
    expect(normalizeOccupationQuery("SRE")).toBe("sre");
    expect(normalizeOccupationQuery("Site Reliability Engineer")).toBe("sitereliabilityengineer");
  });

  it("normalizes full-width alphanumerics to ASCII with NFKC", () => {
    expect(normalizeOccupationQuery("ＱＡ")).toBe("qa");
    expect(normalizeOccupationQuery("ＳＲＥ")).toBe("sre");
    expect(normalizeOccupationQuery("Ｗｅｂデザイナー")).toBe("webでざいなー");
  });

  it("converts katakana to hiragana", () => {
    expect(normalizeOccupationQuery("サーバーサイド")).toBe("さーばーさいど");
    expect(normalizeOccupationQuery("エンジニア")).toBe("えんじにあ");
  });

  it("applies NFKC to half-width kana before converting to hiragana", () => {
    expect(normalizeOccupationQuery("ｴﾝｼﾞﾆｱ")).toBe("えんじにあ");
  });

  it("removes middle dots and all whitespace", () => {
    expect(normalizeOccupationQuery("データ・エンジニア")).toBe("でーたえんじにあ");
    expect(normalizeOccupationQuery("ﾃﾞｰﾀ･ｴﾝｼﾞﾆｱ")).toBe("でーたえんじにあ");
    expect(normalizeOccupationQuery("site reliability\tengineer")).toBe("sitereliabilityengineer");
    expect(normalizeOccupationQuery("社内　SE")).toBe("社内se");
  });

  it("returns an empty string for whitespace-only input", () => {
    expect(normalizeOccupationQuery("")).toBe("");
    expect(normalizeOccupationQuery("  \t　")).toBe("");
    expect(normalizeOccupationQuery("・")).toBe("");
  });

  it("keeps kanji and long vowel marks intact", () => {
    expect(normalizeOccupationQuery("法人営業")).toBe("法人営業");
    expect(normalizeOccupationQuery("QAエンジニア（品質保証）")).toBe("qaえんじにあ(品質保証)");
  });
});

describe("occupationInputListSchema — the agent door's element: { id, name? } or a bare { name }", () => {
  const one = occupationInputListSchema(1);

  it("accepts { id, name }, { id } and { name } and preserves them as given", () => {
    expect(one.parse([{ id: SRE_ID, name: "SRE" }])).toEqual([{ id: SRE_ID, name: "SRE" }]);
    expect(one.parse([{ id: SRE_ID }])).toEqual([{ id: SRE_ID }]);
    expect(one.parse([{ name: "Banquet manager" }])).toEqual([{ name: "Banquet manager" }]);
    expect(one.parse([{ name: "a".repeat(STRING_SHORT_MAX_LENGTH) }])).toEqual([
      { name: "a".repeat(STRING_SHORT_MAX_LENGTH) },
    ]);
    expect(occupationNameInputSchema.parse({ name: "Banquet manager" })).toEqual({
      name: "Banquet manager",
    });
  });

  it("rejects {}, an empty / untrimmed / over-long name, a non-uuid id, and extra keys", () => {
    for (const bad of [
      {},
      { name: "" },
      { name: " " },
      { name: " SRE" },
      { name: "SRE " },
      { name: "a".repeat(STRING_SHORT_MAX_LENGTH + 1) },
      { id: "not-a-uuid", name: "SRE" },
      { name: "SRE", kind: "verbatim" },
      { name: "SRE", text: "SRE" },
      { id: SRE_ID, name: "SRE", uri: "http://data.europa.eu/esco/occupation/c40a2919" },
      { name: 1 },
    ]) {
      expect(one.safeParse([bad]).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("the input list keeps the ceiling and the uniqueness of the elements that carry a number; bare names wait for resolution", () => {
    const list = occupationInputListSchema(3);
    expect(
      list.safeParse([
        { id: SRE_ID, name: "SRE" },
        { name: "Banquet manager" },
        { name: "Banquet　manager" },
      ]).success,
    ).toBe(true);
    // Two spellings of one key are folded by the resolver, not here.
    expect(list.safeParse([{ name: "Banquet manager" }, { name: "Banquet manager" }]).success).toBe(
      true,
    );
    expect(
      list.safeParse([
        { id: SRE_ID, name: "SRE" },
        { id: SRE_ID, name: "Site reliability engineer" },
      ]).success,
    ).toBe(false);
    expect(
      list.safeParse([{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }]).success,
    ).toBe(false);
    expect(occupationInputListSchema(DESIRED_OCCUPATIONS_CEILING).safeParse([]).success).toBe(true);
  });

  it("the numbered branch is the canonical element by default (name optional); a caller may still pass the displayed element", () => {
    const list = occupationInputListSchema(3);
    expect(list.safeParse([{ id: SRE_ID }]).success).toBe(true);
    expect(list.safeParse([{ id: SRE_ID, name: "SRE" }, { name: "Banquet manager" }]).success).toBe(
      true,
    );
    // Uniqueness still counts only the numbered elements.
    expect(list.safeParse([{ id: SRE_ID }, { id: SRE_ID, name: "SRE" }]).success).toBe(false);
    // The displayed element as the numbered branch is a tightening a caller opts into.
    expect(
      occupationInputListSchema(3, occupationRefNamedSchema).safeParse([{ id: SRE_ID }]).success,
    ).toBe(false);
  });
});
