import { describe, expect, it } from "vitest";
import type { CandidateProfile } from "./candidate";
import {
  candidateSalaryFacetRowSchema,
  candidateSearchFacetsSchema,
  desiredSalariesWithinFacetRow,
  matchesCandidateSearchFacets,
  normalizeSkillTerm,
  type CandidateSearchFacets,
} from "./candidate-facets";
import { resolveDesiredSalaryRows } from "./salary-rows";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/**
 * Facets reject unknown keys, including protected attributes (ADR-0093).
 * A value must be present and match. The openToWork check fails closed.
 * These tests cover filters only. Employers cannot search for candidates (ADR-0134).
 */

function profile(overrides: Partial<CandidateProfile> = {}): CandidateProfile {
  return {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "HanaSmith" },
    ...overrides,
  };
}

describe("candidateSearchFacetsSchema", () => {
  it("parses a fully-populated facet filter", () => {
    const facets = {
      skills: ["Rust", "PostgreSQL"],
      occupations: ["00000000-0000-4000-8000-00000000abc0"],
      officeFrequency: { min: "remote_only", max: "office_1_2_days" },
      mobility: ["open_to_move", "actively_looking"],
      desiredLocation: ["JP-13", "JP-27"],
      desiredSalaries: [
        { currency: "JPY", min: 6_000_000 },
        { currency: "USD", min: 100_000, max: 180_000 },
      ],
      employmentTypes: ["FULL_TIME", "CONTRACTOR"],
    };
    expect(candidateSearchFacetsSchema.parse(facets)).toEqual(facets);
  });

  it("rejects malformed occupation URIs, inverted office ranges, and bad salary rows", () => {
    expect(candidateSearchFacetsSchema.safeParse({ occupations: ["not-a-url"] }).success).toBe(
      false,
    );
    expect(candidateSearchFacetsSchema.safeParse({ occupations: [] }).success).toBe(false);
    expect(
      candidateSearchFacetsSchema.safeParse({
        officeFrequency: { min: "office_daily", max: "remote_only" },
      }).success,
    ).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ desiredSalaries: [] }).success).toBe(false);
    // A row needs at least one bound, min <= max, an ISO 4217 currency, and unique currencies.
    expect(candidateSalaryFacetRowSchema.safeParse({ currency: "JPY" }).success).toBe(false);
    expect(
      candidateSalaryFacetRowSchema.safeParse({ currency: "JPY", min: 500, max: 400 }).success,
    ).toBe(false);
    expect(candidateSalaryFacetRowSchema.safeParse({ currency: "yen", min: 500 }).success).toBe(
      false,
    );
    expect(
      candidateSearchFacetsSchema.safeParse({
        desiredSalaries: [
          { currency: "JPY", min: 1 },
          { currency: "JPY", min: 2 },
        ],
      }).success,
    ).toBe(false);
  });

  it("parses the empty filter (every facet absent = no constraint)", () => {
    expect(candidateSearchFacetsSchema.parse({})).toEqual({});
  });

  it("refuses protected-attribute and proxy facets (ADR-0093 — permanent) and any other unknown key (strict)", () => {
    expect(candidateSearchFacetsSchema.safeParse({ age: [30] }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ birthdate: "1990-01-01" }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ gender: ["female"] }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ keyword: "rust" }).success).toBe(false);
  });

  it("rejects out-of-vocabulary mobility levels and malformed region codes", () => {
    expect(candidateSearchFacetsSchema.safeParse({ mobility: ["headhuntable"] }).success).toBe(
      false,
    );
    expect(candidateSearchFacetsSchema.safeParse({ desiredLocation: ["tokyo"] }).success).toBe(
      false,
    );
    expect(candidateSearchFacetsSchema.safeParse({ desiredLocation: ["JPN"] }).success).toBe(false);
  });

  it("accepts country-code desiredLocation entries returned by the facet distribution", () => {
    expect(candidateSearchFacetsSchema.safeParse({ desiredLocation: ["US"] }).success).toBe(true);
    expect(
      candidateSearchFacetsSchema.safeParse({ desiredLocation: ["US", "JP-13"] }).success,
    ).toBe(true);
  });

  it("rejects empty facet arrays and empty skill strings (a match-nothing filter is a caller bug)", () => {
    expect(candidateSearchFacetsSchema.safeParse({ skills: [] }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ skills: [""] }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ mobility: [] }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ desiredLocation: [] }).success).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ employmentTypes: [] }).success).toBe(false);
  });

  it("rejects out-of-vocabulary employment types", () => {
    expect(candidateSearchFacetsSchema.safeParse({ employmentTypes: ["FREELANCE"] }).success).toBe(
      false,
    );
    expect(candidateSearchFacetsSchema.safeParse({ employmentTypes: ["full_time"] }).success).toBe(
      false,
    );
  });

  it("accepts floored skills entries alongside plain names, and plain-string payloads parse unchanged", () => {
    const mixed = { skills: ["Rust", { name: "TypeScript", minLevel: 4 }] };
    expect(candidateSearchFacetsSchema.parse(mixed)).toEqual(mixed);
    // The whole mw7 ladder is representable, ends included.
    expect(
      candidateSearchFacetsSchema.safeParse({ skills: [{ name: "Go", minLevel: 1 }] }).success,
    ).toBe(true);
    expect(
      candidateSearchFacetsSchema.safeParse({ skills: [{ name: "Go", minLevel: 7 }] }).success,
    ).toBe(true);
    // Pre-extension string-only payloads (saved criteria included) are untouched.
    const legacy = { skills: ["Rust", "PostgreSQL"] };
    expect(candidateSearchFacetsSchema.parse(legacy)).toEqual(legacy);
  });

  it("rejects floored entries with out-of-ladder, non-integer levels, empty names, or unknown keys", () => {
    for (const minLevel of [0, 8, 3.5]) {
      expect(
        candidateSearchFacetsSchema.safeParse({ skills: [{ name: "Go", minLevel }] }).success,
      ).toBe(false);
    }
    expect(
      candidateSearchFacetsSchema.safeParse({ skills: [{ name: "", minLevel: 3 }] }).success,
    ).toBe(false);
    expect(candidateSearchFacetsSchema.safeParse({ skills: [{ name: "Go" }] }).success).toBe(false);
    expect(
      candidateSearchFacetsSchema.safeParse({
        skills: [{ name: "Go", minLevel: 3, scale: "mw7" }],
      }).success,
    ).toBe(false);
  });

  it("rejects negative salary bounds in a facet row", () => {
    expect(
      candidateSearchFacetsSchema.safeParse({ desiredSalaries: [{ currency: "JPY", min: -1 }] })
        .success,
    ).toBe(false);
  });
});

describe("matchesCandidateSearchFacets", () => {
  it("an empty filter matches any profile", () => {
    expect(matchesCandidateSearchFacets(profile(), {})).toBe(true);
  });

  describe("skills (all-of, case-insensitive exact on the name)", () => {
    const skilled = profile({
      skills: [
        { name: "Rust", provenance: "provided" },
        { name: "PostgreSQL", provenance: "provided" },
      ],
    });

    it("matches when every requested skill is present, regardless of case", () => {
      expect(matchesCandidateSearchFacets(skilled, { skills: ["rust", "POSTGRESQL"] })).toBe(true);
    });

    it("excludes when any requested skill is missing (all-of, not any-of)", () => {
      expect(matchesCandidateSearchFacets(skilled, { skills: ["Rust", "Kubernetes"] })).toBe(false);
    });

    it("is exact on the name, not a substring match", () => {
      expect(matchesCandidateSearchFacets(skilled, { skills: ["Post"] })).toBe(false);
    });

    it("excludes a profile with no skills at all", () => {
      expect(matchesCandidateSearchFacets(profile(), { skills: ["Rust"] })).toBe(false);
    });

    it("matches across full-width/half-width, whitespace, and katakana/hiragana spellings (normalized exact)", () => {
      const spelled = profile({
        skills: [
          { name: "Ｔｙｐｅ Ｓｃｒｉｐｔ", provenance: "provided" },
          { name: "パイソン", provenance: "provided" },
        ],
      });
      expect(matchesCandidateSearchFacets(spelled, { skills: ["typescript"] })).toBe(true);
      expect(matchesCandidateSearchFacets(spelled, { skills: ["ぱいそん"] })).toBe(true);
      expect(matchesCandidateSearchFacets(spelled, { skills: ["ﾊﾟｲｿﾝ"] })).toBe(true);
      // Still an exact term, never a substring, under normalization too.
      expect(matchesCandidateSearchFacets(spelled, { skills: ["type"] })).toBe(false);
    });
  });

  describe("skills min-proficiency floor ({ name, minLevel } entries)", () => {
    const rated = profile({
      skills: [
        { name: "Rust", proficiency: { scale: "mw7", level: 4 }, provenance: "provided" },
        { name: "PostgreSQL", provenance: "provided" },
      ],
    });
    const floor = (minLevel: number) => ({ skills: [{ name: "Rust", minLevel }] });

    it("matches at the floor exactly (>= is inclusive)", () => {
      expect(matchesCandidateSearchFacets(rated, floor(4))).toBe(true);
    });

    it("matches above the floor", () => {
      expect(matchesCandidateSearchFacets(rated, floor(2))).toBe(true);
    });

    it("unmatches below the floor", () => {
      expect(matchesCandidateSearchFacets(rated, floor(5))).toBe(false);
    });

    it("an unrated entry never satisfies a floor (>= cannot hold without a stated level)", () => {
      expect(
        matchesCandidateSearchFacets(rated, { skills: [{ name: "PostgreSQL", minLevel: 1 }] }),
      ).toBe(false);
    });

    it("an absent skill unmatches a floored entry like a plain one", () => {
      expect(
        matchesCandidateSearchFacets(rated, { skills: [{ name: "Kubernetes", minLevel: 1 }] }),
      ).toBe(false);
    });

    it("floors compare across normalized spellings (full-width, case, kana)", () => {
      const spelled = profile({
        skills: [
          {
            name: "Ｔｙｐｅ Ｓｃｒｉｐｔ",
            proficiency: { scale: "mw7", level: 5 },
            provenance: "provided",
          },
          { name: "パイソン", proficiency: { scale: "mw7", level: 3 }, provenance: "provided" },
        ],
      });
      expect(
        matchesCandidateSearchFacets(spelled, { skills: [{ name: "typescript", minLevel: 5 }] }),
      ).toBe(true);
      expect(
        matchesCandidateSearchFacets(spelled, { skills: [{ name: "ﾊﾟｲｿﾝ", minLevel: 3 }] }),
      ).toBe(true);
      expect(
        matchesCandidateSearchFacets(spelled, { skills: [{ name: "ぱいそん", minLevel: 4 }] }),
      ).toBe(false);
    });

    it("with several same-normalized-name entries, ANY one at/above the floor matches", () => {
      const doubled = profile({
        skills: [
          { name: "typescript", provenance: "provided" },
          { name: "TypeScript", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
          { name: "Type Script", proficiency: { scale: "mw7", level: 2 }, provenance: "provided" },
        ],
      });
      expect(
        matchesCandidateSearchFacets(doubled, { skills: [{ name: "TYPESCRIPT", minLevel: 5 }] }),
      ).toBe(true);
      expect(
        matchesCandidateSearchFacets(doubled, { skills: [{ name: "TYPESCRIPT", minLevel: 7 }] }),
      ).toBe(false);
    });

    it("a LATER unrated duplicate never clobbers an earlier entry's tracked level", () => {
      const ratedFirst = profile({
        skills: [
          { name: "Rust", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
          { name: "rust", provenance: "provided" },
        ],
      });
      expect(
        matchesCandidateSearchFacets(ratedFirst, { skills: [{ name: "rust", minLevel: 5 }] }),
      ).toBe(true);
    });

    it("the same normalized name as BOTH a plain and a floored entry evaluates each arm", () => {
      const rated = profile({
        skills: [{ name: "Rust", proficiency: { scale: "mw7", level: 4 }, provenance: "provided" }],
      });
      expect(
        matchesCandidateSearchFacets(rated, { skills: ["rust", { name: "Rust", minLevel: 4 }] }),
      ).toBe(true);
      expect(
        matchesCandidateSearchFacets(rated, { skills: ["rust", { name: "Rust", minLevel: 5 }] }),
      ).toBe(false);
    });

    it("mixed plain and floored entries stay all-of: every entry must pass its own arm", () => {
      const facets = { skills: ["PostgreSQL", { name: "Rust", minLevel: 3 }] };
      expect(matchesCandidateSearchFacets(rated, facets)).toBe(true);
      // The plain arm failing sinks the conjunction even while the floor holds.
      expect(
        matchesCandidateSearchFacets(rated, {
          skills: ["Kubernetes", { name: "Rust", minLevel: 3 }],
        }),
      ).toBe(false);
      // The floored arm failing sinks it even while the plain name is present.
      expect(
        matchesCandidateSearchFacets(rated, {
          skills: ["PostgreSQL", { name: "Rust", minLevel: 6 }],
        }),
      ).toBe(false);
    });
  });

  describe("normalizeSkillTerm (NFKC → lowercase → strip whitespace → katakana→hiragana)", () => {
    it("folds the four sensitivities onto one key", () => {
      expect(normalizeSkillTerm("Ｔｙｐｅ Ｓｃｒｉｐｔ")).toBe("typescript");
      expect(normalizeSkillTerm("TYPE　SCRIPT")).toBe("typescript");
      expect(normalizeSkillTerm("パイソン")).toBe("ぱいそん");
      expect(normalizeSkillTerm("ﾊﾟｲｿﾝ")).toBe("ぱいそん");
      expect(normalizeSkillTerm("生成　ＡＩ　活用")).toBe("生成ai活用");
    });

    it("keeps distinct terms distinct (no lossy folding beyond the four rules)", () => {
      expect(normalizeSkillTerm("Rust")).not.toBe(normalizeSkillTerm("Go"));
      expect(normalizeSkillTerm("ヴォイス")).toBe("ゔぉいす");
    });
  });

  describe("occupations (any-of over occupation numbers — fail closed)", () => {
    const id = "00000000-0000-4000-8000-0000000000b1";
    const other = "00000000-0000-4000-8000-0000000000f1";

    it("matches when an entry's number intersects the facet", () => {
      const person = profile({
        desiredOccupations: [{ id, name: "Backend developer" }],
      });
      expect(matchesCandidateSearchFacets(person, { occupations: [id, other] })).toBe(true);
      expect(matchesCandidateSearchFacets(person, { occupations: [other] })).toBe(false);
    });

    it("excludes absent and empty desiredOccupations (fail closed)", () => {
      expect(matchesCandidateSearchFacets(profile(), { occupations: [id] })).toBe(false);
      expect(
        matchesCandidateSearchFacets(profile({ desiredOccupations: [] }), { occupations: [id] }),
      ).toBe(false);
    });

    it("the number alone decides — a nameless reference matches, a matching name never does", () => {
      expect(
        matchesCandidateSearchFacets(profile({ desiredOccupations: [{ id }] }), {
          occupations: [id],
        }),
      ).toBe(true);
      const namedOther = profile({
        desiredOccupations: [{ id: other, name: "Backend developer" }],
      });
      expect(matchesCandidateSearchFacets(namedOther, { occupations: [id] })).toBe(false);
    });
  });

  describe("officeFrequency (range intersection — absent = match, the opposite polarity of occupations)", () => {
    it("matches when the ranges intersect, at boundaries inclusively", () => {
      const hybrid = profile({
        desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" },
      });
      expect(
        matchesCandidateSearchFacets(hybrid, {
          officeFrequency: { min: "office_3_4_days", max: "office_daily" },
        }),
      ).toBe(true);
      expect(
        matchesCandidateSearchFacets(hybrid, {
          officeFrequency: { min: "office_daily_remote_ok", max: "office_daily" },
        }),
      ).toBe(false);
      expect(
        matchesCandidateSearchFacets(hybrid, {
          officeFrequency: { min: "remote_only", max: "office_monthly" },
        }),
      ).toBe(true);
    });

    it("matches a candidate with no preference (absent = no constraint)", () => {
      expect(
        matchesCandidateSearchFacets(profile(), {
          officeFrequency: { min: "remote_only", max: "remote_only" },
        }),
      ).toBe(true);
    });
  });

  describe("desiredSalaries (per-currency rows, conjunction over resolved rows)", () => {
    it("overlaps within the row's currency: facet [min ?? 0, max ?? ∞] × candidate [min, max ?? min]", () => {
      const person = profile({
        desiredSalaries: [{ currency: "JPY", min: 6_000_000, max: 8_000_000, unit: "YEAR" }],
      });
      expect(
        matchesCandidateSearchFacets(person, {
          desiredSalaries: [{ currency: "JPY", min: 7_000_000, max: 9_000_000 }],
        }),
      ).toBe(true);
      expect(
        matchesCandidateSearchFacets(person, {
          desiredSalaries: [{ currency: "JPY", max: 5_999_999 }],
        }),
      ).toBe(false);
      expect(
        matchesCandidateSearchFacets(person, {
          desiredSalaries: [{ currency: "JPY", min: 8_000_001 }],
        }),
      ).toBe(false);
    });

    it("a facet row in a currency the candidate has no row for is satisfied (no conversion exists)", () => {
      const person = profile({
        desiredSalaries: [{ currency: "JPY", min: 20_000_000, unit: "YEAR" }],
      });
      expect(
        matchesCandidateSearchFacets(person, { desiredSalaries: [{ currency: "USD", max: 1 }] }),
      ).toBe(true);
    });

    it("multiple rows conjoin — one failing row excludes", () => {
      const person = profile({
        desiredSalaries: [
          { currency: "JPY", min: 6_000_000, unit: "YEAR" },
          { currency: "USD", min: 150_000, unit: "YEAR" },
        ],
      });
      expect(
        matchesCandidateSearchFacets(person, {
          desiredSalaries: [
            { currency: "JPY", min: 6_000_000 },
            { currency: "USD", max: 140_000 },
          ],
        }),
      ).toBe(false);
      expect(
        matchesCandidateSearchFacets(person, {
          desiredSalaries: [
            { currency: "JPY", min: 6_000_000 },
            { currency: "USD", max: 150_000 },
          ],
        }),
      ).toBe(true);
    });

    it("no rows at all = match — the polarity change from the deprecated legacy facet", () => {
      expect(
        matchesCandidateSearchFacets(profile(), {
          desiredSalaries: [{ currency: "JPY", min: 10_000_000 }],
        }),
      ).toBe(true);
      // An EMPTY rows list is a stored spelling of "no condition".
      const emptied = profile({ desiredSalaries: [] });
      expect(
        matchesCandidateSearchFacets(emptied, {
          desiredSalaries: [{ currency: "JPY", min: 10_000_000 }],
        }),
      ).toBe(true);
    });

    it("desiredSalariesWithinFacetRow reads the resolved rows directly (the alignment surface)", () => {
      const rows = resolveDesiredSalaryRows(
        profile({ desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }] }),
      );
      expect(desiredSalariesWithinFacetRow(rows, { currency: "JPY", min: 6_000_000 })).toBe(true);
      expect(desiredSalariesWithinFacetRow(rows, { currency: "JPY", max: 5_999_999 })).toBe(false);
      expect(desiredSalariesWithinFacetRow(rows, { currency: "USD", min: 1 })).toBe(true);
    });
  });

  describe("mobility (any-of, gated on openToWork — fail closed, ADR-0084)", () => {
    it("matches an open candidate at a requested level", () => {
      const open = profile({ openToWork: true, mobility: "actively_looking" });
      expect(
        matchesCandidateSearchFacets(open, { mobility: ["open_to_move", "actively_looking"] }),
      ).toBe(true);
    });

    it("never matches a closed candidate, even at the exact level", () => {
      const closed = profile({ openToWork: false, mobility: "actively_looking" });
      expect(matchesCandidateSearchFacets(closed, { mobility: ["actively_looking"] })).toBe(false);
      const silent = profile({ mobility: "actively_looking" });
      expect(matchesCandidateSearchFacets(silent, { mobility: ["actively_looking"] })).toBe(false);
    });

    it("excludes an open candidate with no mobility, or at another level", () => {
      expect(
        matchesCandidateSearchFacets(profile({ openToWork: true }), {
          mobility: ["actively_looking"],
        }),
      ).toBe(false);
      expect(
        matchesCandidateSearchFacets(profile({ openToWork: true, mobility: "not_looking" }), {
          mobility: ["actively_looking"],
        }),
      ).toBe(false);
    });
  });

  describe("desiredLocation (any overlap)", () => {
    it("matches on any shared region and excludes disjoint or missing locations", () => {
      const tokyo = profile({ desiredLocations: ["JP-13", "JP-14"] });
      expect(matchesCandidateSearchFacets(tokyo, { desiredLocation: ["JP-13", "JP-27"] })).toBe(
        true,
      );
      expect(matchesCandidateSearchFacets(tokyo, { desiredLocation: ["JP-27"] })).toBe(false);
      expect(matchesCandidateSearchFacets(profile(), { desiredLocation: ["JP-13"] })).toBe(false);
    });

    it("accepts country-code entries and matches them verbatim without containment", () => {
      const us = profile({ desiredLocations: ["US", "JP-13"] });
      // A facet value that appears verbatim in the profile matches…
      expect(matchesCandidateSearchFacets(us, { desiredLocation: ["US"] })).toBe(true);
      // …but a country facet does NOT swallow the profile's region entries
      // because exact any-overlap is unchanged; containment belongs to the frame predicate.
      expect(matchesCandidateSearchFacets(us, { desiredLocation: ["JP"] })).toBe(false);
    });
  });

  describe("employmentTypes (any-of, lenient on ABSENCE — absent means 'not limiting')", () => {
    it("passes a profile whose desiredEmploymentTypes is absent", () => {
      expect(matchesCandidateSearchFacets(profile(), { employmentTypes: ["FULL_TIME"] })).toBe(
        true,
      );
    });

    it("excludes a raw EMPTY list — the []≡absent arm retired", () => {
      // [] is unrepresentable through every door (min(1)) and the 0170
      // backfill rewrote stored ones; a raw-written [] falls through to the
      // intersection read and is OUT — the same verdict as the SQL mirror.
      expect(
        matchesCandidateSearchFacets(profile({ desiredEmploymentTypes: [] }), {
          employmentTypes: ["FULL_TIME"],
        }),
      ).toBe(false);
    });

    it("passes on any intersection and excludes a disjoint declaration", () => {
      const contractor = profile({ desiredEmploymentTypes: ["CONTRACTOR", "PART_TIME"] });
      expect(
        matchesCandidateSearchFacets(contractor, {
          employmentTypes: ["FULL_TIME", "CONTRACTOR"],
        }),
      ).toBe(true);
      expect(matchesCandidateSearchFacets(contractor, { employmentTypes: ["FULL_TIME"] })).toBe(
        false,
      );
    });
  });

  describe("the retired desiredSalaryMin/Max keys (candidate-search-facets v2)", () => {
    it("are unknown keys: the strict facet schema refuses them, and the type has no such member", () => {
      expect(
        candidateSearchFacetsSchema.safeParse({
          desiredSalaryMin: 6_000_000,
          desiredSalaryMax: 8_000_000,
        }).success,
      ).toBe(false);
      expect(candidateSearchFacetsSchema.safeParse({ desiredSalaryMin: 1 }).success).toBe(false);
      // @ts-expect-error — the currency-blind scalar keys left the facet vocabulary with 3.0.0.
      const facets: CandidateSearchFacets = { desiredSalaryMax: 10_000_000 };
      expect(candidateSearchFacetsSchema.safeParse(facets).success).toBe(false);
    });
  });

  it("provided facets conjoin: one failing facet excludes", () => {
    const person = profile({
      skills: [{ name: "Rust", provenance: "provided" }],
      openToWork: true,
      mobility: "actively_looking",
      desiredLocations: ["JP-13"],
    });
    expect(
      matchesCandidateSearchFacets(person, {
        skills: ["Rust"],
        mobility: ["actively_looking"],
        desiredLocation: ["JP-13"],
      }),
    ).toBe(true);
    expect(
      matchesCandidateSearchFacets(person, {
        skills: ["Rust"],
        mobility: ["actively_looking"],
        desiredLocation: ["JP-27"],
      }),
    ).toBe(false);
  });
});
