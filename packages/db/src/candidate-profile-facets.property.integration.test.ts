import { matchesCandidateSearchFacets } from "@matchwire/schema";
import fc from "fast-check";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  type CandidateProfileListFilter,
  listCandidateProfiles,
  listCandidateProfilesPage,
} from "./candidate-profile";
import { persons } from "./schema";
import { corpusFacetsArb, corpusProfileArb } from "./testing/candidate-profile-corpus";
import { createTestDb, type TestDb, truncateAll } from "./testing/harness";

/**
 * Property parity with a fixed fast-check seed and real Postgres (ADR-0056): over
 * a randomized schema-valid corpus × randomized facet combinations, the
 * SQL-pushed filtered page walk must yield EXACTLY the id sequence of the
 * legacy `listCandidateProfiles` scan folded through
 * `matchesCandidateSearchFacets` — the shared JS fold IS the parity oracle.
 *
 * The corpus arbitraries (alphabet = the documented case-folding parity
 * scope) are shared with the rule-application parity proof; see
 * `./testing/candidate-profile-corpus.ts`.
 */

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

it("filtered SQL page-walk id sequence ≡ listCandidateProfiles + matchesCandidateSearchFacets fold (fixed seed)", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(corpusProfileArb, { maxLength: 10 }),
      corpusFacetsArb,
      fc.integer({ min: 1, max: 3 }),
      async (profiles, facets, pageSize) => {
        await truncateAll(t.db);
        // Deterministic recency with deliberate collisions (three rows per
        // second) so the id tiebreak is exercised inside the walk.
        for (const [i, profile] of profiles.entries()) {
          await t.db.insert(persons).values({
            name: profile.basics.name ?? "",
            email: null,
            resume: profile,
            updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(i / 3))),
          });
        }

        const oracle = (await listCandidateProfiles(t.db))
          .filter((entry) => matchesCandidateSearchFacets(entry.profile, facets))
          .map((entry) => entry.personId);

        // The system under test: facet keys mapped VERBATIM onto the filter,
        // walked page by page.
        const filter: CandidateProfileListFilter = {
          ...(facets.skills !== undefined && { skills: facets.skills }),
          ...(facets.occupations !== undefined && { occupations: facets.occupations }),
          ...(facets.officeFrequency !== undefined && {
            officeFrequency: facets.officeFrequency,
          }),
          ...(facets.mobility !== undefined && { mobility: facets.mobility }),
          ...(facets.desiredLocation !== undefined && {
            desiredLocation: facets.desiredLocation,
          }),
          ...(facets.desiredSalaries !== undefined && {
            desiredSalaries: facets.desiredSalaries,
          }),
          ...(facets.employmentTypes !== undefined && {
            employmentTypes: facets.employmentTypes,
          }),
        };
        const walked: string[] = [];
        let cursor: string | undefined;
        do {
          const page = await listCandidateProfilesPage(t.db, {
            limit: pageSize,
            cursor,
            filter,
          });
          walked.push(...page.entries.map((entry) => entry.personId));
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);

        expect(walked).toEqual(oracle);
      },
    ),
    { seed: 20260468, numRuns: 30 },
  );
}, 180_000);
