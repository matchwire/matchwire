import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applyDerivedOpenToWork,
  availabilitySignalKindSchema,
  deriveOpenToSideJob,
  deriveOpenToWork,
  dropContainedLocationPreferences,
  interestKindSchema,
  issuerTrustLevelSchema,
  matchOutcomeKindSchema,
  MOBILITY_LEVELS,
  normalizeLocationContainment,
  normalizeMobility,
  normalizePeriods,
  OPEN_TO_WORK_MOBILITY_LEVELS,
  provenanceSchema,
  verificationMethodSchema,
  verificationStateSchema,
} from "./capture";

/**
 * The capture value sets defined by ADR-0064. These literal
 * arrays are the test's independent source of truth — the enums must match
 * them exactly (accept all, reject anything else).
 */
const documentedSets = [
  ["provenance", provenanceSchema, ["provided", "observed", "inferred"]],
  [
    "interests.kind",
    interestKindSchema,
    [
      "interested",
      "offered",
      "passed",
      "saved",
      "not_interested",
      "dismissed",
      "withdrawn",
      "declined",
    ],
  ],
  [
    "availability_signals.kind",
    availabilitySignalKindSchema,
    ["actively_looking", "open_to_move", "open_to_side_job", "not_looking", "not_open_to_side_job"],
  ],
  [
    "match_outcomes.kind",
    matchOutcomeKindSchema,
    ["mutual_interest", "agreed", "hired", "withdrawn", "declined"],
  ],
  [
    "verification_annotations.state",
    verificationStateSchema,
    ["unverified", "verified", "disputed", "expired"],
  ],
  [
    "verification_annotations.method",
    verificationMethodSchema,
    ["issuer_authoritative", "vc_reference", "document_review"],
  ],
  [
    "verification_annotations.issuer_trust_level",
    issuerTrustLevelSchema,
    ["authoritative", "trusted", "asserted", "unknown"],
  ],
] as const;

describe("capture-layer enum gates", () => {
  it.each(documentedSets)(
    "%s accepts exactly the documented value set",
    (_name, schema, values) => {
      expect([...schema.options]).toEqual([...values]);
      for (const value of values) {
        expect(schema.safeParse(value).success).toBe(true);
      }
    },
  );

  it("rejects the retired open_to_info and ready_to_move availability kinds", () => {
    expect(availabilitySignalKindSchema.safeParse("open_to_info").success).toBe(false);
    expect(availabilitySignalKindSchema.safeParse("ready_to_move").success).toBe(false);
  });

  it("MOBILITY_LEVELS contains the three canonical job search levels in order within availability_signals.kind", () => {
    expect([...MOBILITY_LEVELS]).toEqual(["not_looking", "open_to_move", "actively_looking"]);
    for (const level of MOBILITY_LEVELS) {
      expect(availabilitySignalKindSchema.safeParse(level).success).toBe(true);
    }
  });
});

describe("normalizeMobility", () => {
  it.each([...MOBILITY_LEVELS])("preserves the canonical mobility level %s", (level) => {
    const profile = { mobility: level, other: "kept" };
    expect(normalizeMobility(profile)).toBe(profile);
  });

  it("is the identity when mobility is absent", () => {
    const profile = { sideJobDesire: "open" as const };
    expect(normalizeMobility(profile)).toBe(profile);
  });

  it("maps the retired open_to_info onto not_looking without touching other keys", () => {
    const normalized = normalizeMobility({ mobility: "open_to_info", other: "kept" });
    expect(normalized).toEqual({ mobility: "not_looking", other: "kept" });
  });

  it("open_to_info mapping is idempotent and pure (input untouched)", () => {
    const input = { mobility: "open_to_info" };
    const once = normalizeMobility(input);
    expect(normalizeMobility(once)).toBe(once);
    expect(input.mobility).toBe("open_to_info");
  });

  it("maps the retired ready_to_move onto actively_looking (the fold target) without touching other keys", () => {
    const normalized = normalizeMobility({ mobility: "ready_to_move", other: "kept" });
    expect(normalized).toEqual({ mobility: "actively_looking", other: "kept" });
    // Both sides disclose — the fold target derives the same openToWork.
    expect(deriveOpenToWork(normalized.mobility)).toBe(true);
  });

  it("ready_to_move mapping is idempotent and pure (input untouched)", () => {
    const input = { mobility: "ready_to_move" };
    const once = normalizeMobility(input);
    expect(normalizeMobility(once)).toBe(once);
    expect(input.mobility).toBe("ready_to_move");
  });

  it("is the identity for an out-of-vocabulary string (the parse after it rejects)", () => {
    const profile = { mobility: "garbage" };
    expect(normalizeMobility(profile)).toBe(profile);
  });

  it("moves open_to_side_job onto the side-job axis and unsets mobility", () => {
    const normalized = normalizeMobility({ mobility: "open_to_side_job" as const, other: "kept" });
    expect(normalized).toEqual({ sideJobDesire: "open", other: "kept" });
    expect("mobility" in normalized).toBe(false);
  });

  it("moves not_open_to_side_job onto the side-job axis and unsets mobility", () => {
    const normalized = normalizeMobility({ mobility: "not_open_to_side_job" as const });
    expect(normalized).toEqual({ sideJobDesire: "not_open" });
    expect("mobility" in normalized).toBe(false);
  });

  it("never overwrites an explicit sideJobDesire", () => {
    expect(
      normalizeMobility({ mobility: "open_to_side_job" as const, sideJobDesire: "not_open" }),
    ).toEqual({ sideJobDesire: "not_open" });
    expect(
      normalizeMobility({ mobility: "not_open_to_side_job" as const, sideJobDesire: "open" }),
    ).toEqual({ sideJobDesire: "open" });
  });

  it("is idempotent and pure (input untouched)", () => {
    const input = { mobility: "open_to_side_job" as const, sideJobDesire: undefined };
    const once = normalizeMobility(input);
    expect(normalizeMobility(once)).toEqual(once);
    expect(input.mobility).toBe("open_to_side_job");
  });
});

describe("normalizePeriods", () => {
  const legacy = { name: "ACME", position: "Engineer", startDate: "2019-04" };

  it("heals a legacy start-only work/education entry to current: true", () => {
    const profile = {
      work: [legacy],
      education: [{ institution: "University of Tokyo", startDate: "2011-04" }],
    };
    expect(normalizePeriods(profile)).toEqual({
      work: [{ ...legacy, current: true }],
      education: [{ institution: "University of Tokyo", startDate: "2011-04", current: true }],
    });
  });

  it("never touches an entry with an explicit current — either value", () => {
    const profile = {
      work: [
        { ...legacy, current: true },
        { ...legacy, current: false },
      ],
    };
    expect(normalizePeriods(profile)).toBe(profile);
  });

  it("never touches ended entries, start-less entries, or other sections", () => {
    const profile = {
      work: [
        { ...legacy, endDate: "2024-03" },
        { name: "ACME", position: "Engineer" },
      ],
      projects: [{ name: "matchwire", startDate: "2023-01" }],
      volunteer: [{ organization: "Code Club", startDate: "2022-01" }],
    };
    expect(normalizePeriods(profile)).toBe(profile);
  });

  it("is the identity object for a document with no period sections", () => {
    const profile: { basics: { name: string }; work?: unknown } = {
      basics: { name: "Hana Smith" },
    };
    expect(normalizePeriods(profile)).toBe(profile);
  });

  it("leaves garbage shapes for the parse to reject (total over raw documents)", () => {
    const profile = { work: "not an array", education: [null, 7, "x"] };
    expect(normalizePeriods(profile)).toBe(profile);
  });

  it("is idempotent and pure (input untouched, healed object is new)", () => {
    const profile = { work: [legacy] };
    const once = normalizePeriods(profile);
    expect(once).not.toBe(profile);
    expect(profile.work[0]).not.toHaveProperty("current");
    expect(normalizePeriods(once)).toBe(once);
  });
});

describe("dropContainedLocationPreferences", () => {
  const countryArb = fc.constantFrom("JP", "US", "CN", "TW");
  const regionArb = fc
    .tuple(countryArb, fc.integer({ min: 1, max: 47 }))
    .map(([country, n]) => `${country}-${n}`);
  const listArb = fc.array(fc.oneof(countryArb, regionArb), { maxLength: 12 });

  function hasContainedPair(list: readonly string[]): boolean {
    return list.some((entry) => entry.includes("-") && list.includes(entry.slice(0, 2)));
  }

  function isSubsequenceOf(sub: readonly string[], whole: readonly string[]): boolean {
    let matched = 0;
    for (const entry of whole) if (entry === sub[matched]) matched += 1;
    return matched === sub.length;
  }

  it("output never carries a contained pair", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        expect(hasContainedPair([...dropContainedLocationPreferences(list)])).toBe(false);
      }),
    );
  });

  it("is idempotent — the second application is the identity object", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        const once = dropContainedLocationPreferences(list);
        expect(dropContainedLocationPreferences(once)).toBe(once);
      }),
    );
  });

  it("output is an order-preserving subsequence of the input", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        expect(isSubsequenceOf([...dropContainedLocationPreferences(list)], list)).toBe(true);
      }),
    );
  });

  it("an input without a contained pair returns the SAME array (identity)", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        fc.pre(!hasContainedPair(list));
        expect(dropContainedLocationPreferences(list)).toBe(list);
      }),
    );
  });

  it("a non-empty input folds to a non-empty output (min(1) undisturbed)", () => {
    fc.assert(
      fc.property(listArb, (list) => {
        fc.pre(list.length > 0);
        expect(dropContainedLocationPreferences(list).length).toBeGreaterThan(0);
      }),
    );
  });

  it("keeps duplicates untouched — uniqueness is not this axis's contract", () => {
    expect(dropContainedLocationPreferences(["JP-13", "JP-13"])).toEqual(["JP-13", "JP-13"]);
  });

  it("never folds a malformed string — hyphen-at-3 only, the 0176 SQL twin's shape", () => {
    // "JPX-1" is not a region of "JP": it stays for the parse to reject
    // loudly instead of being silently cleansed before the gate.
    const malformed = ["JP", "JPX-1"];
    expect(dropContainedLocationPreferences(malformed)).toBe(malformed);
  });
});

describe("normalizeLocationContainment", () => {
  it("folds a country+region cohabitation to the country, order preserved", () => {
    const profile = { desiredLocations: ["JP", "US", "JP-13"], sideJobDesire: "open" as const };
    expect(normalizeLocationContainment(profile)).toEqual({
      desiredLocations: ["JP", "US"],
      sideJobDesire: "open",
    });
  });

  it("is the identity object for a list without a contained pair", () => {
    const profile = { desiredLocations: ["JP-13", "US"] };
    expect(normalizeLocationContainment(profile)).toBe(profile);
  });

  it("is the identity object without the key", () => {
    const profile = { basics: { name: "Hana Smith" }, desiredLocations: undefined };
    expect(normalizeLocationContainment(profile)).toBe(profile);
  });

  it("leaves garbage shapes for the parse to reject (total over raw documents)", () => {
    const nonArray = { desiredLocations: "JP" };
    const mixedEntries = { desiredLocations: ["JP", 7, "JP-13"] };
    expect(normalizeLocationContainment(nonArray)).toBe(nonArray);
    expect(normalizeLocationContainment(mixedEntries)).toBe(mixedEntries);
  });

  it("is pure — the input document and its list are untouched", () => {
    const profile = { desiredLocations: ["JP", "JP-13"] };
    const folded = normalizeLocationContainment(profile);
    expect(folded).not.toBe(profile);
    expect(profile.desiredLocations).toEqual(["JP", "JP-13"]);
    expect(folded.desiredLocations).toEqual(["JP"]);
  });
});

describe("deriveOpenToWork (ADR-0084)", () => {
  // The three-level × derived-value table: disclosure starts at "open to a good opportunity" and above.
  it.each([
    ["not_looking", false],
    ["open_to_move", true],
    ["actively_looking", true],
  ] as const)("mobility %s derives openToWork %s", (level, expected) => {
    expect(deriveOpenToWork(level)).toBe(expected);
  });

  it("keeps reading the retired history kind ready_to_move as disclosing (append-only signal rows keep their meaning)", () => {
    expect(deriveOpenToWork("ready_to_move")).toBe(true);
    // The retired kind is history only: not writable, not a level the UI can produce.
    expect(MOBILITY_LEVELS as readonly string[]).not.toContain("ready_to_move");
  });

  it("derives false for unset mobility (deny-by-default)", () => {
    expect(deriveOpenToWork(undefined)).toBe(false);
    expect(deriveOpenToWork("")).toBe(false);
  });

  it("derives false for a deviant or retired stored value (fail closed, total over strings)", () => {
    expect(deriveOpenToWork("open_to_side_job")).toBe(false);
    expect(deriveOpenToWork("open_to_info")).toBe(false);
    expect(deriveOpenToWork("garbage")).toBe(false);
  });

  it("OPEN_TO_WORK_MOBILITY_LEVELS contains exactly the levels that imply disclosure", () => {
    expect(MOBILITY_LEVELS.filter((level) => deriveOpenToWork(level))).toEqual([
      ...OPEN_TO_WORK_MOBILITY_LEVELS,
    ]);
  });
});

describe("deriveOpenToSideJob (ADR-0165)", () => {
  it('derives true for exactly "open"', () => {
    expect(deriveOpenToSideJob("open")).toBe(true);
  });

  it("derives false for not_open, unset, and any deviant string (fail closed, total)", () => {
    expect(deriveOpenToSideJob("not_open")).toBe(false);
    expect(deriveOpenToSideJob(undefined)).toBe(false);
    expect(deriveOpenToSideJob("")).toBe(false);
    expect(deriveOpenToSideJob("open_to_side_job")).toBe(false);
  });
});

describe("applyDerivedOpenToWork", () => {
  it("passes a consistent profile through untouched (representation preserved)", () => {
    const disclosing = { mobility: "actively_looking" as const, openToWork: true };
    expect(applyDerivedOpenToWork(disclosing)).toBe(disclosing);
    const absent = { mobility: "not_looking" as const, other: "kept" };
    expect(applyDerivedOpenToWork(absent)).toBe(absent);
    const explicitFalse = { openToWork: false };
    expect(applyDerivedOpenToWork(explicitFalse)).toBe(explicitFalse);
  });

  it("sets openToWork true for disclosing intent", () => {
    expect(applyDerivedOpenToWork({ mobility: "open_to_move" as const })).toEqual({
      mobility: "open_to_move",
      openToWork: true,
    });
    expect(
      applyDerivedOpenToWork({ mobility: "actively_looking" as const, openToWork: false }),
    ).toEqual({ mobility: "actively_looking", openToWork: true });
  });

  it("removes a contradictory true flag for nondisclosing intent", () => {
    const normalized = applyDerivedOpenToWork({
      mobility: "not_looking" as const,
      openToWork: true,
      other: "kept",
    });
    expect(normalized).toEqual({ mobility: "not_looking", other: "kept" });
    expect("openToWork" in normalized).toBe(false);
    expect("openToWork" in applyDerivedOpenToWork({ openToWork: true })).toBe(false);
  });

  it("is idempotent and pure (input untouched)", () => {
    const input = { mobility: "not_looking" as const, openToWork: true };
    const once = applyDerivedOpenToWork(input);
    expect(applyDerivedOpenToWork(once)).toBe(once);
    expect(input.openToWork).toBe(true);
  });
});
