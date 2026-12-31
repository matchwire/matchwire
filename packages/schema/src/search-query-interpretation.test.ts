import { describe, expect, it } from "vitest";
import {
  interpretedSearchQuerySchema,
  SEARCH_QUERY_RESIDUAL_MAX,
} from "./search-query-interpretation";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * The interpretation contract's load-bearing invariant is the
 * unambiguous-marker refine — an occupation-only interpreted value must be
 * structurally unconstructable so keyword interpretation cannot silently
 * degrade. Skills are a marker family (ADR-0242): a skills-only value is
 * constructable, and its words are the vocabulary's spellings.
 */

const OCC = "00000000-0000-4000-8000-000000000001";

describe("interpretedSearchQuerySchema", () => {
  it("accepts the complete Osaka backend expansion at 6 million yen", () => {
    const parsed = interpretedSearchQuerySchema.parse({
      families: {
        occupations: [OCC],
        locations: ["JP-27"],
        salaries: [{ currency: "JPY", min: 6_000_000 }],
      },
      residual: "",
    });
    expect(parsed.families.locations).toEqual(["JP-27"]);
  });

  it("rejects an occupation-only interpretation (no unambiguous marker)", () => {
    const result = interpretedSearchQuerySchema.safeParse({
      families: { occupations: [OCC] },
      residual: "",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an empty families object even with residual text", () => {
    const result = interpretedSearchQuerySchema.safeParse({
      families: {},
      residual: "Payments",
    });
    expect(result.success).toBe(false);
  });

  it("accepts each marker family alone", () => {
    const cases = [
      { skills: ["Go"] },
      { locations: ["US"] },
      { salaries: [{ currency: "USD", min: 100_000 }] },
      { officeFrequency: { min: "remote_only", max: "remote_only" } },
      { employment: ["CONTRACTOR", "TEMPORARY"] },
    ];
    for (const families of cases) {
      const result = interpretedSearchQuerySchema.safeParse({
        families,
        residual: "",
      });
      expect(result.success).toBe(true);
    }
  });

  it("carries skills as the facet's own entry list — blank or empty rejected", () => {
    const base = { residual: "" };
    expect(
      interpretedSearchQuerySchema.safeParse({
        ...base,
        families: { skills: ["Go", "Kubernetes"] },
      }).success,
    ).toBe(true);
    expect(
      interpretedSearchQuerySchema.safeParse({ ...base, families: { skills: [] } }).success,
    ).toBe(false);
    expect(
      interpretedSearchQuerySchema.safeParse({ ...base, families: { skills: ["  "] } }).success,
    ).toBe(false);
  });

  it("caps the residual at the SHORT tier — 256 passes, 257 fails (ADR-0153)", () => {
    expect(SEARCH_QUERY_RESIDUAL_MAX).toBe(STRING_SHORT_MAX_LENGTH);
    const base = {
      families: { locations: ["JP-27"] },
    };
    expect(
      interpretedSearchQuerySchema.safeParse({
        ...base,
        residual: "€".repeat(SEARCH_QUERY_RESIDUAL_MAX),
      }).success,
    ).toBe(true);
    expect(
      interpretedSearchQuerySchema.safeParse({
        ...base,
        residual: "a".repeat(SEARCH_QUERY_RESIDUAL_MAX + 1),
      }).success,
    ).toBe(false);
  });

  it("rejects two salary entries in the same currency", () => {
    const result = interpretedSearchQuerySchema.safeParse({
      families: {
        salaries: [
          { currency: "JPY", min: 6_000_000 },
          { currency: "JPY", min: 7_000_000 },
        ],
      },
      residual: "",
    });
    expect(result.success).toBe(false);
  });

  it("rejects empty family arrays, a malformed region code, and an inverted office range", () => {
    const base = { residual: "" };
    expect(
      interpretedSearchQuerySchema.safeParse({ ...base, families: { locations: [] } }).success,
    ).toBe(false);
    expect(
      interpretedSearchQuerySchema.safeParse({ ...base, families: { locations: ["osaka"] } })
        .success,
    ).toBe(false);
    expect(
      interpretedSearchQuerySchema.safeParse({
        ...base,
        families: { officeFrequency: { min: "office_daily", max: "remote_only" } },
      }).success,
    ).toBe(false);
  });
});
