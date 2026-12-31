import { closeDb, occupations, upsertOccupationVocabulary } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { type JobFacts, jobFactsSchema, SUPPORTED_LOCALES } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { comparisonPrefsOf } from "./lib/comparison-rows";
import {
  displayOccupations,
  withDesiredOccupationNames,
  withOccupationNames,
} from "./occupation-names.server";

let t: TestDb;
let previousUrl: string | undefined;

const SRE_URI = "http://data.europa.eu/esco/occupation/test-names-sre";
const NAMES = {
  en: "site reliability engineer",
  ja: "サイト信頼性エンジニア",
  zhHans: "网站可靠性工程师",
  zhHant: "網站可靠性工程師",
} as const;
const COLUMN_OF = { en: "en", ja: "ja", "zh-Hans": "zhHans", "zh-Hant": "zhHant" } as const;
const GHOST = "00000000-0000-4000-8000-00000000ffff";

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

let sreId: string;

beforeEach(async () => {
  await truncateAll(t.db);
  await upsertOccupationVocabulary(t.db, {
    entries: [
      {
        escoUri: SRE_URI,
        names: NAMES,
      },
    ],
  });
  const [row] = await t.db
    .select({ id: occupations.id })
    .from(occupations)
    .where(eq(occupations.escoUri, SRE_URI));
  if (row === undefined) throw new Error("the seeded occupation is missing");
  sreId = row.id;
});

/** A job-facts fragment naming the seeded row by a stored name that differs from every column. */
function factsWithSre(): JobFacts {
  return jobFactsSchema.parse({
    title: "SRE",
    summary: null,
    published: true,
    occupations: [
      { id: sreId, name: "sre" },
      { id: GHOST, name: "Unlisted occupation" },
    ],
  });
}

describe("displayOccupations / withOccupationNames", () => {
  it("each locale reads its own column; a number the vocabulary does not know keeps the stored name", async () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(
        await displayOccupations(locale, [
          { id: sreId, name: "sre" },
          { id: GHOST, name: "Unlisted occupation" },
        ]),
        locale,
      ).toEqual([
        { id: sreId, name: NAMES[COLUMN_OF[locale]] },
        { id: GHOST, name: "Unlisted occupation" },
      ]);
    }
  });

  it("fills a job-facts fragment's occupations and passes null through (the job row is gone)", async () => {
    const filled = await withOccupationNames("zh-Hans", factsWithSre());
    expect(filled.occupations).toEqual([
      { id: sreId, name: NAMES.zhHans },
      { id: GHOST, name: "Unlisted occupation" },
    ]);
    expect(filled.title).toBe("SRE");
    expect(await withOccupationNames<JobFacts>("zh-Hans", null)).toBeNull();
    // A document without the key is returned without the key, never with an empty list.
    const { occupations: _dropped, ...bare } = factsWithSre();
    expect(await withOccupationNames("ja", bare as JobFacts)).toEqual(bare);
  });
});

describe("the comparison preferences", () => {
  it("comparisonPrefsOf reads the filled desired occupations (the person's side of the rows)", async () => {
    const prefs = comparisonPrefsOf(
      await withDesiredOccupationNames("zh-Hant", {
        desiredLocations: ["JP-13"],
        desiredOccupations: [{ id: sreId, name: "sre" }],
      }),
    );
    expect(prefs.desiredOccupations).toEqual([{ id: sreId, name: NAMES.zhHant }]);
    expect(prefs.desiredLocations).toEqual(["JP-13"]);
  });
});
