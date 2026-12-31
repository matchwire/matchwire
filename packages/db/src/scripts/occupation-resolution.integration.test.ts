import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { occupations } from "../schema";
import { createTestDb, first, type TestDb, truncateAll } from "../testing/harness";
import {
  getOrCreateOccupationByName,
  readJaVocabulary,
  resolveOccupationsByLabel,
} from "./occupation-resolution";

/**
 * Real-database coverage of the dev-dataset seed's word → occupation
 * resolution: a dataset word reaches the ESCO row through the committed ja
 * vocabulary's preferred OR synonym spelling (the table itself keeps only the
 * preferred one), and a word outside the vocabulary is left to the caller.
 */

const SRE_URI = "http://data.europa.eu/esco/occupation/cc867bee-ab5c-427f-9244-f7a204d9574b";

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
});

describe("resolveOccupationsByLabel", () => {
  it("a preferred spelling and a synonym-only spelling resolve to the same ESCO row; an unknown word is absent", async () => {
    const sre = readJaVocabulary().occupations[SRE_URI];
    if (sre?.preferred === undefined)
      throw new Error("the committed ja vocabulary lost its SRE entry");
    expect(sre.synonyms).toContain("SRE");
    expect(sre.preferred).not.toBe("SRE");
    const row = first(
      await t.db
        .insert(occupations)
        .values({
          escoUri: SRE_URI,
          nameEn: "site reliability engineer",
          nameJa: sre.preferred,
          nameZhHans: "网站可靠性工程师",
          nameZhHant: "網站可靠性工程師",
          normalizedAt: new Date(),
        })
        .returning({ id: occupations.id }),
    );

    const resolved = await resolveOccupationsByLabel(t.db, [
      sre.preferred,
      "SRE",
      "Banquet manager",
    ]);
    expect(resolved.get(sre.preferred)).toEqual({ id: row.id, name: sre.preferred });
    expect(resolved.get("SRE")).toEqual({ id: row.id, name: "SRE" });
    expect(resolved.has("Banquet manager")).toBe(false);
    expect(await t.db.select({ id: occupations.id }).from(occupations)).toHaveLength(1);
  });

  it("a vocabulary word whose ESCO row the import has not loaded is absent, not invented", async () => {
    const resolved = await resolveOccupationsByLabel(t.db, ["SRE"]);
    expect(resolved.size).toBe(0);
    expect(await t.db.select({ id: occupations.id }).from(occupations)).toHaveLength(0);
  });

  it("an empty word list reads nothing", async () => {
    expect((await resolveOccupationsByLabel(t.db, [], { source: "x", occupations: {} })).size).toBe(
      0,
    );
  });
});

describe("getOrCreateOccupationByName", () => {
  it("creates a tidied row without an ESCO uri once, and finds it again on a re-run", async () => {
    const made = await getOrCreateOccupationByName(t.db, "Banquet manager");
    expect(made.created).toBe(true);
    const again = await getOrCreateOccupationByName(t.db, "Banquet manager");
    expect(again).toEqual({ id: made.id, name: "Banquet manager", created: false });
    const [row] = await t.db.select().from(occupations);
    expect(row).toMatchObject({
      id: made.id,
      escoUri: null,
      nameJa: "Banquet manager",
      nameEn: "Banquet manager",
    });
    expect(row?.normalizedAt).not.toBeNull();
  });
});
