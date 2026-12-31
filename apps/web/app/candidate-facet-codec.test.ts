import {
  type CandidateSalaryFacetRow,
  type CandidateSearchFacets,
  candidateSearchFacetsSchema,
  WORK_STATE_FILTER_VALUES,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { parseFacets, salaryFacetToken } from "./candidate-facet-codec";

/**
 * The candidate facet wire codec — the job brief's fit-count fetch is the
 * reader's one consumer, and `salaryFacetToken` is the one surviving writer
 * seam. These specs pin the parse of the fixed wire spellings directly.
 */

// The RETIRED scalar wire keys, assembled so the app-wide retirement sweep
// never fires on its own regression pins.
const RETIRED_MIN_KEY = "desiredSalary" + "Min";
const RETIRED_MAX_KEY = "desiredSalary" + "Max";

const full: CandidateSearchFacets = {
  skills: ["Rust", "TypeScript"],
  mobility: ["open_to_move", "actively_looking"],
  desiredLocation: ["JP-13", "JP-27"],
};

describe("parseFacets — the facet wire reader", () => {
  it("parses the fixed wire spelling into the facet document", () => {
    expect(
      parseFacets(
        new URLSearchParams([
          ["skills", "Rust"],
          ["skills", "TypeScript"],
          ["mobility", "open_to_move"],
          ["mobility", "actively_looking"],
          ["desiredLocation", "JP-13"],
          ["desiredLocation", "JP-27"],
        ]),
      ),
    ).toEqual(full);
  });

  it("returns null for malformed facet params (the 400 shape)", () => {
    expect(parseFacets(new URLSearchParams("mobility=very-hot"))).toBeNull();
  });

  it("ignores the retired scalar keys like any unknown key — even malformed (deploy-window compat)", () => {
    // An old bundle's fit-count fetch keeps answering; only its scalar salary
    // condition drops (the same over-count the retired gate produced).
    expect(parseFacets(new URLSearchParams(`${RETIRED_MIN_KEY}=abc`))).toEqual({});
    expect(
      parseFacets(new URLSearchParams(`${RETIRED_MIN_KEY}=6000000&${RETIRED_MAX_KEY}=9000000`)),
    ).toEqual({});
    expect(parseFacets(new URLSearchParams(`skills=Rust&${RETIRED_MIN_KEY}=6000000`))).toEqual({
      skills: ["Rust"],
    });
  });
});

describe("salaryFacetToken — the salary wire writer", () => {
  it("writes the exact spelling the reader parses back (round trip, one-sided bounds included)", () => {
    const rows: CandidateSalaryFacetRow[] = [
      { currency: "JPY", min: 6_000_000, max: 9_600_000 },
      { currency: "USD", min: 90_000 },
      { currency: "EUR", max: 80_000 },
      { currency: "JPY", min: 8_000_000, max: 8_000_000 },
    ];
    expect(rows.map(salaryFacetToken)).toEqual([
      "JPY:6000000..9600000",
      "USD:90000..",
      "EUR:..80000",
      "JPY:8000000..8000000",
    ]);
    for (const row of rows) {
      expect(parseFacets(new URLSearchParams([["desiredSalary", salaryFacetToken(row)]]))).toEqual({
        desiredSalaries: [row],
      });
    }
  });
});

const withNewAxes: CandidateSearchFacets = {
  occupations: ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"],
  officeFrequency: { min: "remote_only", max: "office_1_2_days" },
  desiredSalaries: [
    { currency: "JPY", min: 6_000_000, max: 9_000_000 },
    { currency: "USD", min: 90_000 },
    { currency: "EUR", max: 80_000 },
  ],
};

describe("profile wire extension (occupations / officeFrequency / desiredSalary)", () => {
  it("parses the verbose keys with range tokens (one-sided bounds allowed)", () => {
    expect(
      parseFacets(
        new URLSearchParams([
          ["occupations", "00000000-0000-4000-8000-000000000001"],
          ["occupations", "00000000-0000-4000-8000-000000000002"],
          ["officeFrequency", "remote_only..office_1_2_days"],
          ["desiredSalary", "JPY:6000000..9000000"],
          ["desiredSalary", "USD:90000.."],
          ["desiredSalary", "EUR:..80000"],
        ]),
      ),
    ).toEqual(withNewAxes);
  });

  it("refuses malformed tokens (the 400 shape)", () => {
    for (const wire of [
      "officeFrequency=remote_only", // not a range token
      "officeFrequency=office_daily..remote_only", // inverted range
      "officeFrequency=nope..office_daily", // unknown level
      "desiredSalary=JPY:..", // both bounds absent
      "desiredSalary=JPY-6000000..", // wrong separator
      "desiredSalary=JPY:9000000..6000000", // min > max
      "desiredSalary=JPY:1..2&desiredSalary=JPY:3..4", // duplicate currency
      "occupations=not-a-uuid",
    ]) {
      expect(parseFacets(new URLSearchParams(wire)), wire).toBeNull();
    }
  });

  it("skips empty values — explicit-clear semantics belong to the caller, not the codec", () => {
    expect(
      parseFacets(new URLSearchParams("occupations=&officeFrequency=&desiredSalary=")),
    ).toEqual({});
  });
});

/**
 * Structural absence of protected attributes (ADR-0093), pinned on BOTH
 * registries the pool detail speaks: the member-filter value registry and the
 * facet wire-key allowlist. Growing either forces an edit here — age, gender,
 * birth, and nationality axes stay unrepresentable, never merely unused.
 */
describe("registry pins: member filters and facet wire keys (ADR-0093)", () => {
  const PROTECTED_KEYS = ["age", "birthdate", "birthYear", "gender", "nationality"] as const;

  it("the member-filter registry is exactly `all` + the five work states", () => {
    expect([...WORK_STATE_FILTER_VALUES]).toEqual([
      "all",
      "unevaluated",
      "evaluated",
      "considering",
      "in_contact",
      "decision_pending",
    ]);
  });

  it("the facet key registry is exactly the shipped seven facets (the deprecated salary scalars left with candidate-search-facets v2)", () => {
    expect(Object.keys(candidateSearchFacetsSchema.shape).sort()).toEqual(
      [
        "skills",
        "occupations",
        "officeFrequency",
        "mobility",
        "desiredLocation",
        "desiredSalaries",
        // Schema-only facet: an internal predicate key the codec
        // deliberately never reads from a URL — parseFacets has no
        // employmentTypes param, so the axis stays unreachable from the wire
        // even though the strict schema names it.
        "employmentTypes",
      ].sort(),
    );
    // The schema-only key is not URL-reachable: a crafted param is ignored,
    // not parsed into a constraint.
    expect(parseFacets(new URLSearchParams("employmentTypes=FULL_TIME"))).toEqual({});
  });

  it("protected-attribute keys refuse at the wire (strict) and appear in neither registry", () => {
    for (const banned of PROTECTED_KEYS) {
      expect(Object.keys(candidateSearchFacetsSchema.shape)).not.toContain(banned);
      expect(candidateSearchFacetsSchema.safeParse({ [banned]: ["x"] }).success).toBe(false);
      // The URL codec funnels through the same strict schema: an injected
      // protected param never survives the parse.
      expect(parseFacets(new URLSearchParams(`${banned}=x`))).toEqual({});
    }
  });
});
