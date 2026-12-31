import {
  normalizeSkillTerm,
  SALARY_STEP_OF_CURRENCY,
  SEARCH_QUERY_RESIDUAL_MAX,
  STRING_SHORT_MAX_LENGTH,
  salaryStepOf,
} from "@matchwire/schema";
import { NoObjectGeneratedError } from "ai";
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import {
  INTERPRET_SEARCH_QUERY_TIMEOUT_MS,
  interpretSearchQuery,
  interpretSearchQueryOutcome,
  normalizeLocationCodes,
  normalizeSalaryFloor,
  type ResolveOccupationsFn,
  type ResolveSkillTermsFn,
  type SearchQueryExtraction,
  searchQueryExtractionSchema,
} from "./interpret-search-query";

/**
 * The seam's deterministic band mocks the LLM through the
 * injected `extract`), so these fix the contract expansion, normalization,
 * fallback-to-null, and non-firing behavior without a model call.
 */

const OCC_BACKEND = "00000000-0000-4000-8000-0000000000be";
const OCC_ENGINEER_PREFIX = "00000000-0000-4000-8000-0000000000";

const emptyExtraction: SearchQueryExtraction = {
  occupationTerms: [],
  markedSkillTerms: [],
  skillTerms: [],
  locationCodes: [],
  salaries: [],
  officeLevels: [],
  employment: [],
  residual: "",
};

const resolveNone: ResolveOccupationsFn = async () => [];
const resolveSkillsNone: ResolveSkillTermsFn = async () => [];
/**
 * The public-job vocabulary knows Go, Kubernetes and Terraform, in those
 * spellings — keyed by the ONE shared fold, the way the real choke is.
 */
const SKILL_VOCABULARY = new Map(
  ["Go", "Kubernetes", "Terraform"].map((display) => [normalizeSkillTerm(display), display]),
);
const resolveSkillsVocab: ResolveSkillTermsFn = async (terms) =>
  terms.flatMap((term) => {
    const display = SKILL_VOCABULARY.get(normalizeSkillTerm(term));
    return display === undefined ? [] : [{ term, display }];
  });
const resolveBackend: ResolveOccupationsFn = async (term) =>
  term === "backend" ? [{ id: OCC_BACKEND, name: "Backend engineer" }] : [];
/** A generic term's ranked multi-hit vocabulary answer (deterministic order). */
const engineerHits = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    id: `${OCC_ENGINEER_PREFIX}${String(i).padStart(2, "0")}`,
    name: `Engineer role ${i}`,
  }));

describe("interpretSearchQuery", () => {
  it("extracts occupation, location and salary from an Osaka backend query at 6 million yen or more with no residual", async () => {
    const result = await interpretSearchQuery(
      { query: "backend roles in Osaka paying at least JPY 6 million", locale: "en" },
      {
        resolveOccupations: resolveBackend,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["backend"],
          locationCodes: ["JP-27"],
          salaries: [{ currency: "JPY", min: 6_000_000 }],
        }),
      },
    );
    expect(result).not.toBeNull();
    expect(result?.families).toEqual({
      occupations: [OCC_BACKEND],
      locations: ["JP-27"],
      salaries: [{ currency: "JPY", min: 6_000_000 }],
    });
    expect(result?.residual).toBe("");
  });

  it("extracts every matching engineer occupation ID, Tokyo and JPY 20M with no residual", async () => {
    const result = await interpretSearchQuery(
      { query: "engineer in Tokyo paying at least JPY 20 million", locale: "en" },
      {
        resolveOccupations: async (term) => (term === "engineer" ? engineerHits(3) : []),
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["engineer"],
          locationCodes: ["JP-13"],
          salaries: [{ currency: "JPY", min: 20_000_000 }],
        }),
      },
    );
    expect(result?.families).toEqual({
      occupations: engineerHits(3).map((hit) => hit.id),
      locations: ["JP-13"],
      salaries: [{ currency: "JPY", min: 20_000_000 }],
    });
    expect(result?.residual).toBe("");
  });

  it("caps each term's expansion at 5 numbers and dedupes across terms, preserving rank order", async () => {
    const result = await interpretSearchQuery(
      { query: "engineer or backend roles in Tokyo", locale: "en" },
      {
        resolveOccupations: async (term) =>
          term === "engineer"
            ? engineerHits(7)
            : [
                // Both terms resolve to the same top hit. Keep its ID only once.
                { id: `${OCC_ENGINEER_PREFIX}00`, name: "Engineer role 0" },
                { id: OCC_BACKEND, name: "Backend engineer" },
              ],
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["engineer", "backend"],
          locationCodes: ["JP-13"],
        }),
      },
    );
    expect(result?.families.occupations).toEqual([
      ...engineerHits(5).map((hit) => hit.id),
      OCC_BACKEND,
    ]);
    expect(result?.residual).toBe("");
  });

  it("a zero-hit term still returns to the residual keyword beside expanded terms", async () => {
    const result = await interpretSearchQuery(
      { query: "kanban engineer in Tokyo", locale: "en" },
      {
        resolveOccupations: async (term) => (term === "engineer" ? engineerHits(2) : []),
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["engineer", "kanban"],
          locationCodes: ["JP-13"],
        }),
      },
    );
    expect(result?.families.occupations).toEqual(engineerHits(2).map((hit) => hit.id));
    expect(result?.residual).toBe("kanban");
  });

  it("returns null without resolving occupations when extraction has no marker family", async () => {
    const resolve = vi.fn(resolveBackend);
    const result = await interpretSearchQuery(
      { query: "backend", locale: "en" },
      {
        resolveOccupations: resolve,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["backend"],
          residual: "backend",
        }),
      },
    );
    expect(result).toBeNull();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("returns null when an unknown location and currency leave no normalized marker families", async () => {
    const result = await interpretSearchQuery(
      { query: "JPY 10 million a year in Gotham", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          locationCodes: ["XX", "GB-ENG"], // XX not a country; GB regions outside the market catalog
          salaries: [{ currency: "ZZZ", min: 10_000_000 }],
        }),
      },
    );
    expect(result).toBeNull();
  });

  it("returns null on extract failure/timeout and on an empty query", async () => {
    const failing = await interpretSearchQuery(
      { query: "I want to work in Osaka", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => {
          throw new Error("timeout");
        },
      },
    );
    expect(failing).toBeNull();
    const empty = await interpretSearchQuery(
      { query: "   ", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => emptyExtraction,
      },
    );
    expect(empty).toBeNull();
  });

  it("returns null when resolveOccupations throws (seam failure = keyword fallback)", async () => {
    const result = await interpretSearchQuery(
      { query: "backend work in Osaka", locale: "en" },
      {
        resolveOccupations: async () => {
          throw new Error("db down");
        },
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["backend"],
          locationCodes: ["JP-27"],
        }),
      },
    );
    expect(result).toBeNull();
  });

  it("sends unresolved occupation terms back to the residual keyword", async () => {
    const result = await interpretSearchQuery(
      { query: "fully remote kanban work", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["kanban"],
          officeLevels: ["remote_only"],
          residual: "payments",
        }),
      },
    );
    expect(result?.families.officeFrequency).toEqual({ min: "remote_only", max: "remote_only" });
    expect(result?.families.occupations).toBeUndefined();
    expect(result?.residual).toBe("payments kanban");
  });

  it("normalizes an inverted office range and dedupes employment", async () => {
    const result = await interpretSearchQuery(
      {
        query: "contract or freelance work with at most one day in the office per week",
        locale: "en",
      },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          officeLevels: ["office_1_2_days", "remote_only"],
          employment: ["CONTRACTOR", "TEMPORARY", "CONTRACTOR"],
        }),
      },
    );
    expect(result?.families.officeFrequency).toEqual({
      min: "remote_only",
      max: "office_1_2_days",
    });
    expect(result?.families.employment).toEqual(["CONTRACTOR", "TEMPORARY"]);
  });

  it("floors the salary to the band step and keeps one row per currency", async () => {
    const result = await interpretSearchQuery(
      { query: "I want at least JPY 6.33 million", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          salaries: [
            { currency: "JPY", min: 6_330_000 },
            { currency: "JPY", min: 9_990_000 },
            { currency: "USD", min: 123_456 },
          ],
        }),
      },
    );
    // Salary floors use increments of JPY 100,000 or USD 1,000.
    expect(result?.families.salaries).toEqual([
      { currency: "JPY", min: 6_300_000 },
      { currency: "USD", min: 123_000 },
    ]);
  });
});

describe("interpretSearchQueryOutcome", () => {
  it("allows ten seconds for the interactive provider call", () => {
    expect(INTERPRET_SEARCH_QUERY_TIMEOUT_MS).toBe(10_000);
  });

  it("distinguishes an interpreted query, an ordinary keyword, and an unavailable seam", async () => {
    const interpreted = await interpretSearchQueryOutcome(
      { query: "JPY 6 million in Osaka", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          locationCodes: ["JP-27"],
          salaries: [{ currency: "JPY", min: 6_000_000 }],
        }),
      },
    );
    expect(interpreted).toMatchObject({
      kind: "interpreted",
      value: { families: { locations: ["JP-27"] } },
    });

    const keyword = await interpretSearchQueryOutcome(
      { query: "SRE", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => ({ ...emptyExtraction, residual: "SRE" }),
      },
    );
    expect(keyword).toEqual({ kind: "keyword" });

    const unavailable = await interpretSearchQueryOutcome(
      { query: "I want to work in Osaka", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => {
          throw new DOMException("timed out", "TimeoutError");
        },
      },
    );
    expect(unavailable).toEqual({ kind: "unavailable", reason: "timeout" });

    const modelError = await interpretSearchQueryOutcome(
      { query: "I want to work in Osaka", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => {
          throw new Error("provider unavailable");
        },
      },
    );
    expect(modelError).toEqual({ kind: "unavailable", reason: "model_error" });

    const invalidModelOutput = await interpretSearchQueryOutcome(
      { query: "I want to work in Osaka", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () => {
          throw new NoObjectGeneratedError({
            response: { id: "response-id", timestamp: new Date(0), modelId: "model-id" },
            usage: {
              inputTokens: undefined,
              inputTokenDetails: {
                noCacheTokens: undefined,
                cacheReadTokens: undefined,
                cacheWriteTokens: undefined,
              },
              outputTokens: undefined,
              outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
              totalTokens: undefined,
            },
            finishReason: "stop",
          });
        },
      },
    );
    expect(invalidModelOutput).toEqual({
      kind: "unavailable",
      reason: "invalid_model_output",
    });
  });

  it("treats resolution failures and contract-invalid extraction as unavailable", async () => {
    const resolutionFailure = await interpretSearchQueryOutcome(
      { query: "backend work in Osaka", locale: "en" },
      {
        resolveOccupations: async () => {
          throw new Error("db down");
        },
        resolveSkills: resolveSkillsNone,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["backend"],
          locationCodes: ["JP-27"],
        }),
      },
    );
    expect(resolutionFailure).toEqual({
      kind: "unavailable",
      reason: "occupation_resolution_error",
    });

    const invalidContract = await interpretSearchQueryOutcome(
      { query: "permanent employment", locale: "en" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsNone,
        extract: async () =>
          ({
            ...emptyExtraction,
            employment: ["NOT_AN_EMPLOYMENT_TYPE"],
          }) as unknown as SearchQueryExtraction,
      },
    );
    expect(invalidContract).toEqual({ kind: "unavailable", reason: "contract_invalid" });
  });

  it("caps the extraction residual at the shared ceiling — 256 passes, 257 fails at the grammar", () => {
    const at = { ...emptyExtraction, residual: "€".repeat(SEARCH_QUERY_RESIDUAL_MAX) };
    expect(searchQueryExtractionSchema.safeParse(at).success).toBe(true);
    const over = { ...emptyExtraction, residual: "a".repeat(SEARCH_QUERY_RESIDUAL_MAX + 1) };
    // An over-limit residual fails `generateObject` validation inside the
    // default extract, which surfaces as NoObjectGeneratedError →
    // `invalid_model_output` (the unavailable band tested above).
    expect(searchQueryExtractionSchema.safeParse(over).success).toBe(false);
  });

  it("an assembly whose residual+unresolved joins exceed the ceiling is contract_invalid → null", async () => {
    // Honest per-part lengths (extraction residual ≤ 256) can still join past
    // the canonical ceiling; that assembly must FAIL to the keyword fallback,
    // never silently truncate (ADR-0153-4).
    const deps = {
      resolveOccupations: resolveNone,
      resolveSkills: resolveSkillsNone,
      extract: async () => ({
        ...emptyExtraction,
        occupationTerms: ["€".repeat(200)],
        locationCodes: ["JP-27"],
        residual: "₹".repeat(200),
      }),
    };
    const outcome = await interpretSearchQueryOutcome(
      { query: `Osaka ${"₹".repeat(100)}`, locale: "en" },
      deps,
    );
    expect(outcome).toEqual({ kind: "unavailable", reason: "contract_invalid" });
    await expect(
      interpretSearchQuery({ query: `Osaka ${"₹".repeat(100)}`, locale: "en" }, deps),
    ).resolves.toBeNull();
  });
});

describe("the skills family (ADR-0242)", () => {
  it("AC1: the Go skill marker alone fills families.skills with no residual", async () => {
    const resolveOccupations = vi.fn(resolveNone);
    const resolveSkills = vi.fn(resolveSkillsVocab);
    const outcome = await interpretSearchQueryOutcome(
      { query: "Goが使える求人", locale: "ja" },
      {
        resolveOccupations,
        resolveSkills,
        extract: async () => ({ ...emptyExtraction, markedSkillTerms: ["Go"] }),
      },
    );
    expect(outcome).toEqual({
      kind: "interpreted",
      value: {
        families: { skills: ["Go"] },
        residual: "",
      },
    });
    expect(resolveSkills).toHaveBeenCalledExactlyOnceWith(["Go"]);
    // Firing on the marked word alone; nothing else to resolve after it.
    expect(resolveOccupations).not.toHaveBeenCalled();
  });

  it("AC2: extracts occupation, Go, Osaka and a 6 million yen minimum in band order", async () => {
    const result = await interpretSearchQuery(
      { query: "backend roles using Go in Osaka paying at least JPY 6 million", locale: "en" },
      {
        resolveOccupations: resolveBackend,
        resolveSkills: resolveSkillsVocab,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["backend"],
          markedSkillTerms: ["Go"],
          locationCodes: ["JP-27"],
          salaries: [{ currency: "JPY", min: 6_000_000 }],
        }),
      },
    );
    expect(result?.families).toEqual({
      occupations: [OCC_BACKEND],
      skills: ["Go"],
      locations: ["JP-27"],
      salaries: [{ currency: "JPY", min: 6_000_000 }],
    });
    expect(result?.residual).toBe("");
  });

  it("AC3: a bare word list “Go Kubernetes” with an empty extraction is a keyword — neither choke is called", async () => {
    const resolveOccupations = vi.fn(resolveNone);
    const resolveSkills = vi.fn(resolveSkillsVocab);
    const outcome = await interpretSearchQueryOutcome(
      { query: "Go Kubernetes", locale: "ja" },
      {
        resolveOccupations,
        resolveSkills,
        extract: async () => ({ ...emptyExtraction, residual: "Go Kubernetes" }),
      },
    );
    expect(outcome).toEqual({ kind: "keyword" });
    expect(resolveSkills).not.toHaveBeenCalled();
    expect(resolveOccupations).not.toHaveBeenCalled();
  });

  it("AC3 (structure): bare words the model mis-files into skillTerms still never fire — the choke is not even asked", async () => {
    const resolveSkills = vi.fn(resolveSkillsVocab);
    const outcome = await interpretSearchQueryOutcome(
      { query: "Go Kubernetes", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills,
        extract: async () => ({ ...emptyExtraction, skillTerms: ["Go", "Kubernetes"] }),
      },
    );
    expect(outcome).toEqual({ kind: "keyword" });
    expect(resolveSkills).not.toHaveBeenCalled();
  });

  it('AC4: "fully remote SRE with Terraform" → office, occupation and skill; the en locale reaches the occupation choke', async () => {
    const OCC_SRE = "00000000-0000-4000-8000-00000000005e";
    const resolveOccupations = vi.fn<ResolveOccupationsFn>(async (term, locale) =>
      term === "SRE" && locale === "en" ? [{ id: OCC_SRE, name: "site reliability engineer" }] : [],
    );
    const result = await interpretSearchQuery(
      { query: "fully remote SRE with Terraform", locale: "en" },
      {
        resolveOccupations,
        resolveSkills: resolveSkillsVocab,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["SRE"],
          markedSkillTerms: ["Terraform"],
          officeLevels: ["remote_only"],
        }),
      },
    );
    expect(result?.families).toEqual({
      occupations: [OCC_SRE],
      skills: ["Terraform"],
      officeFrequency: { min: "remote_only", max: "remote_only" },
    });
    expect(result?.residual).toBe("");
  });

  it("AC5-a: a marked word the vocabulary does not know, alone, is a keyword (the sentence stays as typed)", async () => {
    const resolveSkills = vi.fn(resolveSkillsVocab);
    const outcome = await interpretSearchQueryOutcome(
      { query: "Zorblaxの経験を活かせる仕事", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills,
        extract: async () => ({ ...emptyExtraction, markedSkillTerms: ["Zorblax"] }),
      },
    );
    expect(outcome).toEqual({ kind: "keyword" });
    expect(resolveSkills).toHaveBeenCalledExactlyOnceWith(["Zorblax"]);
  });

  it("AC5-b: inside a sentence another family fired, unknown skill words return to the residual — marked before bare, after unresolved occupations", async () => {
    const result = await interpretSearchQuery(
      { query: "東京でZorblaxの経験を活かせるかんばんのFlurb", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills: resolveSkillsVocab,
        extract: async () => ({
          ...emptyExtraction,
          occupationTerms: ["かんばん"],
          markedSkillTerms: ["Zorblax"],
          skillTerms: ["Flurb"],
          locationCodes: ["JP-13"],
          residual: "決済",
        }),
      },
    );
    expect(result?.families).toEqual({ locations: ["JP-13"] });
    expect(result?.residual).toBe("決済 かんばん Zorblax Flurb");
  });

  it("bare vocabulary words are read inside a fired sentence, marked chips first, one chip per folded row", async () => {
    const resolveSkills = vi.fn(resolveSkillsVocab);
    const result = await interpretSearchQuery(
      { query: "東京のＧＯとkubernetesのバックエンド、Goが書ける", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills,
        extract: async () => ({
          ...emptyExtraction,
          markedSkillTerms: ["Go"],
          // ＧＯ folds onto the marked Go (never looked up twice); kubernetes resolves to the vocabulary's spelling.
          skillTerms: ["kubernetes", "ＧＯ", "Kubernetes"],
          locationCodes: ["JP-13"],
        }),
      },
    );
    expect(result?.families.skills).toEqual(["Go", "Kubernetes"]);
    expect(resolveSkills.mock.calls).toEqual([[["Go"]], [["kubernetes"]]]);
  });

  it("a skill word the sentence never contained is dropped before the choke (hallucination gate)", async () => {
    const resolveSkills = vi.fn(resolveSkillsVocab);
    const outcome = await interpretSearchQueryOutcome(
      { query: "Kubernetesの経験", locale: "ja" },
      {
        resolveOccupations: resolveNone,
        resolveSkills,
        extract: async () => ({
          ...emptyExtraction,
          markedSkillTerms: ["Kubernetes", "Terraform"],
          skillTerms: ["Go"],
        }),
      },
    );
    expect(outcome).toMatchObject({
      kind: "interpreted",
      value: { families: { skills: ["Kubernetes"] } },
    });
    expect(resolveSkills).toHaveBeenCalledExactlyOnceWith(["Kubernetes"]);
    // Terraform never reached the choke, so it is not a residual either.
    expect(outcome).toMatchObject({ value: { residual: "" } });
  });

  it("AC9: a throwing skill choke is `skill_resolution_error` (keyword fallback for the wrapper)", async () => {
    const deps = {
      resolveOccupations: resolveNone,
      resolveSkills: async () => {
        throw new Error("db down");
      },
      extract: async () => ({ ...emptyExtraction, markedSkillTerms: ["Go"] }),
    };
    await expect(
      interpretSearchQueryOutcome({ query: "jobs using Go", locale: "en" }, deps),
    ).resolves.toEqual({ kind: "unavailable", reason: "skill_resolution_error" });
    await expect(
      interpretSearchQuery({ query: "jobs using Go", locale: "en" }, deps),
    ).resolves.toBeNull();
  });

  it("the extraction grammar caps each skill field at 5 words and each word at the SHORT tier — 256 passes, 257 fails", () => {
    const five = { ...emptyExtraction, markedSkillTerms: ["a", "b", "c", "d", "e"] };
    expect(searchQueryExtractionSchema.safeParse(five).success).toBe(true);
    const six = { ...emptyExtraction, skillTerms: ["a", "b", "c", "d", "e", "f"] };
    expect(searchQueryExtractionSchema.safeParse(six).success).toBe(false);
    for (const field of ["markedSkillTerms", "skillTerms"] as const) {
      const at = { ...emptyExtraction, [field]: ["€".repeat(STRING_SHORT_MAX_LENGTH)] };
      expect(searchQueryExtractionSchema.safeParse(at).success).toBe(true);
      const over = { ...emptyExtraction, [field]: ["a".repeat(STRING_SHORT_MAX_LENGTH + 1)] };
      expect(searchQueryExtractionSchema.safeParse(over).success).toBe(false);
    }
  });
});

describe("normalizeLocationCodes", () => {
  it("keeps catalog codes, drops the rest, absorbs regions into their present country", () => {
    expect(normalizeLocationCodes(["JP-27", "JP", "US", "XX", "US-CA", "JP-27"])).toEqual([
      "JP",
      "US",
    ]);
    expect(normalizeLocationCodes(["JP-27", "JP-13"])).toEqual(["JP-27", "JP-13"]);
  });
});

describe("normalizeSalaryFloor property", () => {
  it("any finite input yields undefined, or a value on the step grid, in range, never above the input", () => {
    const currencies = Object.keys(SALARY_STEP_OF_CURRENCY);
    fc.assert(
      fc.property(
        fc.constantFrom(...currencies),
        fc.double({ noNaN: true, min: -1e15, max: 1e15 }),
        (currency, amount) => {
          const band = salaryStepOf(currency);
          if (band === undefined) throw new Error("unreachable: curated currency");
          const result = normalizeSalaryFloor(currency, amount);
          if (result === undefined) {
            // undefined only below the band floor (no expressible value ≤ input).
            expect(amount).toBeLessThan(band.min);
            return;
          }
          expect(result).toBeGreaterThanOrEqual(band.min);
          expect(result).toBeLessThanOrEqual(band.max);
          expect(result).toBeLessThanOrEqual(amount);
          expect((result - band.min) % band.step).toBe(0);
        },
      ),
    );
  });

  it("uncurated currencies and non-finite amounts answer undefined", () => {
    expect(normalizeSalaryFloor("ZZZ", 1_000_000)).toBeUndefined();
    expect(normalizeSalaryFloor("JPY", Number.NaN)).toBeUndefined();
    expect(normalizeSalaryFloor("JPY", Number.POSITIVE_INFINITY)).toBeUndefined();
  });
});
