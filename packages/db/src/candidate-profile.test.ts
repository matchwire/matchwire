import type { SQL } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import {
  type CandidateProfileListFilter,
  candidateProfileFilterConditions,
  countCandidateProfiles,
  desiredOccupationsContainAny,
  desiredOfficeFrequencyIntersects,
  listCandidateProfilesPage,
} from "./candidate-profile";
import { persons } from "./schema";
import { first } from "./testing/harness";

/**
 * The facet predicates rendered without a connection, and the facet refusals
 * that answer before any query. The database double has no method, so a
 * refusal that moved behind a query would fail with a different error. The
 * predicates over real rows are the integration lane's.
 */
const untouchable = {} as never;

describe("CandidateProfileListFilter facet predicates", () => {
  it("occupation and office facet predicates are the exact functions the conditions surface composes — one predicate, two surfaces, same polarity", () => {
    const id = "00000000-0000-4000-8000-0000000000b1";
    const render = (condition: SQL) =>
      new QueryBuilder().select({ id: persons.id }).from(persons).where(condition).toSQL();
    const occupationCondition = desiredOccupationsContainAny([id]);
    expect(occupationCondition).toBeDefined();
    expect(render(first(candidateProfileFilterConditions({ occupations: [id] })))).toEqual(
      render(occupationCondition as SQL),
    );
    expect(
      render(
        first(
          candidateProfileFilterConditions({
            officeFrequency: { min: "office_monthly", max: "office_3_4_days" },
          }),
        ),
      ),
    ).toEqual(render(desiredOfficeFrequencyIntersects({ lo: 1, hi: 3 })));
  });

  it("an empty skills/occupations/mobility/desiredLocation/desiredSalaries array throws RangeError synchronously — before any query", async () => {
    for (const filter of [
      { skills: [] },
      { occupations: [] },
      { mobility: [] },
      { desiredLocation: [] },
      { desiredSalaries: [] },
    ] satisfies CandidateProfileListFilter[]) {
      // The translation itself refuses (zero queries, structurally)…
      expect(() => candidateProfileFilterConditions(filter)).toThrow(RangeError);
      // …and the page read surfaces the same refusal.
      await expect(
        listCandidateProfilesPage(untouchable, { limit: 10, filter }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });

  it("the retired desiredSalaryMin/Max keys are unknown to the filter type (candidate-search-facets v2)", () => {
    // @ts-expect-error — the currency-blind scalar keys left the filter with 3.0.0.
    const filter: CandidateProfileListFilter = { desiredSalaryMin: 1 };
    expect(filter).toBeDefined();
  });
});

describe("countCandidateProfiles", () => {
  it("refuses an empty facet array with RangeError before touching the database", async () => {
    await expect(countCandidateProfiles(untouchable, { skills: [] })).rejects.toThrow(RangeError);
  });
});
