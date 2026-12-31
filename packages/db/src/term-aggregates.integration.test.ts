import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deleteCandidateAccount } from "./candidate-account";
import {
  createCandidateProfile,
  saveCandidateProfile,
  saveCandidateProfileSections,
  savePersonName,
} from "./candidate-profile";
import { erasePerson } from "./delete-person";
import { certTerms, companyTerms, organizations, orgMemberships, skillTerms } from "./schema";
import {
  lookupSkillTermDisplays,
  searchCertTerms,
  searchCompanyTerms,
  searchSkillTerms,
  TERM_SUGGESTION_MIN_PERSON_COUNT,
} from "./term-aggregates";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { behindUncommitted, pair } from "./testing/lock-race";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Real-database coverage of the harvested skill-term aggregate (ADR-0155):
 * a write that adds or removes names recounts exactly those names in its own
 * transaction, the privacy-by-structure column set carries no person
 * identifier, and the typeahead read enforces the k-threshold without exposing
 * counts.
 */

const resume = (skills: ReadonlyArray<{ name: string }>): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Yamada" },
  skills: skills.map((skill) => ({ ...skill, provenance: "provided" as const })),
});

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.insert(organizations).values({ name: "organization A" });
});

async function person(skills: ReadonlyArray<{ name: string }>): Promise<string> {
  const created = await createCandidateProfile(t.db, { resume: resume(skills) });
  return created.personId;
}

async function allRows() {
  return await t.db.select().from(skillTerms).orderBy(skillTerms.normalized);
}

describe("the save-choke harvest (saveCandidateProfileSections)", () => {
  it("records ONLY the save's added names; display keeps the first spelling", async () => {
    const personId = await person([{ name: "TypeScript" }]);
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        skills: [
          { name: "TypeScript", provenance: "provided" },
          { name: "Go", provenance: "provided" },
        ],
      },
      expectedVersion: 1,
    });

    // TypeScript predates this save (created with the profile, before any
    // harvest ran) — only the added Go is recorded.
    const rows = await allRows();
    expect(rows.map((row) => row.display)).toEqual(["Go"]);
    expect(first(rows).normalized).toBe("go");
    expect(first(rows).personCount).toBe(1);

    // A respelling of an existing skill is not a new term; a new spelling of
    // Go by ANOTHER person keeps the first observed display.
    const otherId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId: otherId,
      sections: { skills: [{ name: "ＧＯ", provenance: "provided" }] },
      expectedVersion: 1,
    });
    const after = await allRows();
    expect(after.map((row) => row.display)).toEqual(["Go"]);
    expect(first(after).personCount).toBe(2);
  });

  it("person_count is the containment census over persons, including create-only holders", async () => {
    // Two persons hold the term via profile creation (no harvest fires there).
    await person([{ name: "Kubernetes" }]);
    await person([{ name: "kubernetes" }]);
    // The third adds it through the sections choke — the harvest counts ALL 3.
    const personId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [{ name: "Kubernetes", provenance: "provided" }] },
      expectedVersion: 1,
    });

    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(first(rows).personCount).toBe(3);
  });

  it("the row carries NO person identifier — privacy by structure, not policy", async () => {
    const personId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [{ name: "Rust", provenance: "provided" }] },
      expectedVersion: 1,
    });
    const result = await t.db.execute(sql`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'skill_terms'
      ORDER BY column_name
    `);
    const names = (result.rows as Array<{ column_name: string }>).map((row) => row.column_name);
    expect(names).toEqual(["display", "normalized", "person_count"]);
  });
});

describe("recountPersonTerms (every write that adds or removes names)", () => {
  const COMPANY = "ACME株式会社";
  const NAMES = {
    skills: [{ name: "COBOL", provenance: "provided" as const }],
    work: [{ name: COMPANY, position: "Engineer", provenance: "provided" as const }],
    certificates: [{ name: "G検定", provenance: "provided" as const }],
  };
  const NO_NAMES = { skills: [], work: [], certificates: [] };

  /** A person at version 2 whose whole-document save stated one name of each kind. */
  async function holder(): Promise<string> {
    const personId = await person([]);
    await saveCandidateProfile(t.db, {
      personId,
      resume: { ...resume([]), ...NAMES },
      expectedVersion: 1,
    });
    return personId;
  }

  const removeBySections = async (db: AnyDb, personId: string) =>
    await saveCandidateProfileSections(db, { personId, sections: NO_NAMES, expectedVersion: 2 });
  const erase = async (db: AnyDb, personId: string) =>
    await erasePerson(db, personId, { deleteStoredObjects: async () => {} });

  /** The one stored count of each kind, in the order of {@link NAMES}; undefined for no row. */
  async function counts(): Promise<(number | undefined)[]> {
    const tables = [skillTerms, companyTerms, certTerms];
    const rows = await Promise.all(tables.map(async (table) => await t.db.select().from(table)));
    return rows.map((kind) => kind[0]?.personCount);
  }

  async function suggested(): Promise<string[]> {
    const hits = await Promise.all([
      searchSkillTerms(t.db, { query: "COBOL" }),
      searchCompanyTerms(t.db, { query: COMPANY }),
      searchCertTerms(t.db, { query: "G検定" }),
    ]);
    return hits.flat().map((hit) => hit.display);
  }

  it.each<[string, (personId: string) => Promise<unknown>]>([
    ["a section save", async (personId) => await removeBySections(t.db, personId)],
    [
      "a whole-document save, the write behind import_resume",
      async (personId) =>
        await saveCandidateProfile(t.db, { personId, resume: resume([]), expectedVersion: 2 }),
    ],
    ["an erasure", async (personId) => await erase(t.db, personId)],
    [
      "the close of the candidate side of a person with a seat",
      async (personId) => {
        const organization = first(await t.db.select().from(organizations));
        await t.db
          .insert(orgMemberships)
          .values({ organizationId: organization.id, personId, role: "member" });
        const closed = await deleteCandidateAccount(t.db, personId, {
          deleteStoredObjects: async () => {},
        });
        expect(closed).toEqual({ outcome: "closed" });
      },
    ],
  ])(
    "%s that removes a name lowers its count, and the last one deletes its row",
    async (_write, remove) => {
      const holders = [await holder(), await holder(), await holder()] as const;
      expect(await counts()).toEqual([3, 3, 3]);
      expect(await suggested()).toEqual(["COBOL", COMPANY, "G検定"]);

      await remove(holders[0]);
      expect(await counts()).toEqual([2, 2, 2]);
      expect(await suggested()).toEqual([]);

      await remove(holders[1]);
      await remove(holders[2]);
      expect(await counts()).toEqual([undefined, undefined, undefined]);
    },
  );

  it("a removed name that has no row gains none, though another person still states it", async () => {
    await person([{ name: "COBOL" }]);
    const personId = await person([{ name: "cobol" }]);
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [] },
      expectedVersion: 1,
    });
    expect(await allRows()).toEqual([]);
  });

  it("an erasure lowers the counts of a stored document that no longer parses", async () => {
    const kept = await holder();
    const erased = await holder();
    await t.db.execute(sql`
      UPDATE persons SET resume = resume || '{"schemaVersion": "unknown", "basics": 0}'::jsonb
      WHERE id = ${erased}
    `);
    await erase(t.db, erased);
    expect(await counts()).toEqual([1, 1, 1]);
    await erase(t.db, kept);
    expect(await counts()).toEqual([undefined, undefined, undefined]);
  });

  it("a write that rolls back leaves the counts as they were", async () => {
    const personId = await holder();
    await expect(
      withTransaction(t.db, async (tx) => {
        await removeBySections(tx, personId);
        throw new Error("rolled back");
      }),
    ).rejects.toThrow("rolled back");
    expect(await counts()).toEqual([1, 1, 1]);
  });

  it.each<[string, (db: AnyDb, personId: string) => Promise<unknown>]>([
    ["a save", removeBySections],
    ["an erasure", erase],
  ])("%s that overlaps another removal of the same name leaves no row", async (_write, remove) => {
    const [held, waiting] = [await holder(), await holder()];
    const { outcome } = await behindUncommitted(
      t,
      async (tx) => await removeBySections(tx, held),
      async (db) => await remove(db, waiting),
    );
    expect(outcome.error).toBeUndefined();
    expect(await counts()).toEqual([undefined, undefined, undefined]);
  });

  it("a save that changes none of the names does not wait for one that does", async () => {
    const [removing, renaming] = [await holder(), await holder()];
    await pair(t, async (a, b) => {
      await withTransaction(a, async (tx) => {
        await removeBySections(tx, removing);
        await savePersonName(b, { personId: renaming, name: "Hana Sato" });
      });
    });
    expect(await counts()).toEqual([1, 1, 1]);
  });
});

describe("searchSkillTerms (the typeahead read)", () => {
  async function seedTerm(display: string, personCount: number): Promise<void> {
    await t.db.execute(sql`
      INSERT INTO skill_terms (normalized, display, person_count)
      VALUES (mw_normalize_skill_term(${display}), ${display}, ${personCount})
    `);
  }

  it("returns only terms at the k-threshold, and never the count itself", async () => {
    await seedTerm("TypeScript", TERM_SUGGESTION_MIN_PERSON_COUNT);
    await seedTerm("TypeScript Compiler API", TERM_SUGGESTION_MIN_PERSON_COUNT - 1);

    const hits = await searchSkillTerms(t.db, { query: "types" });
    expect(hits).toEqual([{ display: "TypeScript" }]);
  });

  it("orders prefix hits first, then census desc, then normalized asc", async () => {
    await seedTerm("Go", 3);
    await seedTerm("Google Cloud", 5);
    await seedTerm("Managed Go Runtime", 9);
    const hits = await searchSkillTerms(t.db, { query: "go" });
    // "Managed Go Runtime" matches only at a word boundary — prefix hits
    // outrank it whatever its census; within the prefix group the census
    // decides.
    expect(hits.map((hit) => hit.display)).toEqual(["Google Cloud", "Go", "Managed Go Runtime"]);
  });

  it("an ASCII query never matches mid-word; kana queries fold to the flat key", async () => {
    // "Django" contains "go" only mid-word — the ASCII lane must not see it.
    await seedTerm("Django", 9);
    await seedTerm("Go To Market", 4);
    const hits = await searchSkillTerms(t.db, { query: "go" });
    expect(hits.map((hit) => hit.display)).toEqual(["Go To Market"]);

    await seedTerm("サーバーサイド設計", 6);
    const kana = await searchSkillTerms(t.db, { query: "さーばー" });
    expect(kana.map((hit) => hit.display)).toEqual(["サーバーサイド設計"]);
  });

  it("respects the limit", async () => {
    await seedTerm("Go", 3);
    await seedTerm("Google Cloud", 5);
    const hits = await searchSkillTerms(t.db, { query: "go", limit: 1 });
    expect(hits).toHaveLength(1);
  });
});

describe("lookupSkillTermDisplays (the import-review alignment read)", () => {
  async function seedTerm(display: string, personCount: number): Promise<void> {
    await t.db.execute(sql`
      INSERT INTO skill_terms (normalized, display, person_count)
      VALUES (mw_normalize_skill_term(${display}), ${display}, ${personCount})
    `);
  }

  it("resolves multiple keys in one call at the k-threshold; below-threshold and unknown keys are absent", async () => {
    await seedTerm("TypeScript", TERM_SUGGESTION_MIN_PERSON_COUNT);
    await seedTerm("React", TERM_SUGGESTION_MIN_PERSON_COUNT + 2);
    await seedTerm("Niche Framework", TERM_SUGGESTION_MIN_PERSON_COUNT - 1);

    const map = await lookupSkillTermDisplays(t.db, [
      "typescript",
      "react",
      "nicheframework",
      "neverseen",
    ]);
    expect(map).toEqual(
      new Map([
        ["typescript", "TypeScript"],
        ["react", "React"],
      ]),
    );
    // No count in any shape: every value is the bare display string.
    for (const value of map.values()) expect(typeof value).toBe("string");
  });

  it("matches on the caller's pre-normalized key exactly (no re-normalization)", async () => {
    await seedTerm("サーバーサイド設計", TERM_SUGGESTION_MIN_PERSON_COUNT);
    // The stored key is the SQL fold of the display; only that exact key hits.
    const map = await lookupSkillTermDisplays(t.db, ["さーばーさいど設計", "サーバーサイド設計"]);
    expect(map).toEqual(new Map([["さーばーさいど設計", "サーバーサイド設計"]]));
  });

  it("empty input returns an empty map WITHOUT touching the database", async () => {
    const poisoned = {
      select() {
        throw new Error("db touched on empty input");
      },
    };
    const map = await lookupSkillTermDisplays(poisoned as never, []);
    expect(map).toEqual(new Map());
  });
});

describe("company_terms (the skill_terms mirror over work[].name)", () => {
  const work = (name: string) => ({
    name,
    position: "Engineer",
    provenance: "provided" as const,
  });

  it("harvests the save's added company names with an exact census and mirror structure", async () => {
    await person([]);
    const personId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId,
      // Two stints under two spellings of one name are one row.
      sections: { work: [work("ACME株式会社"), work("ＡＣＭＥ株式会社")] },
      expectedVersion: 1,
    });
    const rows = await t.db.select().from(companyTerms);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.display).toBe("ACME株式会社");
    expect(rows[0]?.personCount).toBe(1);

    // Another person's respelling re-censuses and keeps the display.
    const otherId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId: otherId,
      sections: { work: [work("ＡＣＭＥ株式会社")] },
      expectedVersion: 1,
    });
    const after = await t.db.select().from(companyTerms);
    expect(after).toHaveLength(1);
    expect(after[0]?.display).toBe("ACME株式会社");
    expect(after[0]?.personCount).toBe(2);
  });

  it("the census probe uses persons_company_names_idx (planner proof)", async () => {
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const result = await tx.execute(
        sql.raw(
          "EXPLAIN SELECT count(*) FROM persons " +
            "WHERE mw_normalized_company_names(resume) @> ARRAY['acme株式会社']",
        ),
      );
      const plan = (result.rows as Array<{ "QUERY PLAN": string }>)
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      expect(plan).toContain("persons_company_names_idx");
      expect(plan).not.toContain("Seq Scan on persons");
    });
  });

  it("searchCompanyTerms enforces the k-threshold and never returns counts", async () => {
    await t.db.execute(sql`
      INSERT INTO company_terms (normalized, display, person_count) VALUES
        (mw_normalize_skill_term('Hoge'), 'Hoge', ${TERM_SUGGESTION_MIN_PERSON_COUNT}),
        (mw_normalize_skill_term('Hoge Labs'), 'Hoge Labs', ${TERM_SUGGESTION_MIN_PERSON_COUNT - 1})
    `);
    const hits = await searchCompanyTerms(t.db, { query: "hoge" });
    expect(hits).toEqual([{ display: "Hoge" }]);
  });
});

describe("cert_terms (the skill_terms mirror over certificates[].name)", () => {
  const certificate = (name: string) => ({ name, provenance: "provided" as const });

  it("harvests the save's added certificate names with an exact census and mirror structure", async () => {
    await person([]);
    const personId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { certificates: [certificate("G検定")] },
      expectedVersion: 1,
    });
    const rows = await t.db.select().from(certTerms);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.display).toBe("G検定");
    expect(rows[0]?.personCount).toBe(1);

    // Another person's respelling re-censuses and keeps the first-observed
    // display (full-width folds to the same key).
    const otherId = await person([]);
    await saveCandidateProfileSections(t.db, {
      personId: otherId,
      sections: { certificates: [certificate("Ｇ検定")] },
      expectedVersion: 1,
    });
    const after = await t.db.select().from(certTerms);
    expect(after).toHaveLength(1);
    expect(after[0]?.display).toBe("G検定");
    expect(after[0]?.personCount).toBe(2);
  });

  it("the census probe uses persons_certificate_names_idx (planner proof)", async () => {
    await t.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const result = await tx.execute(
        sql.raw(
          "EXPLAIN SELECT count(*) FROM persons " +
            "WHERE mw_normalized_certificate_names(resume) @> ARRAY['Applied IT Engineer']",
        ),
      );
      const plan = (result.rows as Array<{ "QUERY PLAN": string }>)
        .map((row) => row["QUERY PLAN"])
        .join("\n");
      expect(plan).toContain("persons_certificate_names_idx");
      expect(plan).not.toContain("Seq Scan on persons");
    });
  });

  async function seedCertTerm(display: string, personCount: number): Promise<void> {
    await t.db.execute(sql`
      INSERT INTO cert_terms (normalized, display, person_count)
      VALUES (mw_normalize_skill_term(${display}), ${display}, ${personCount})
    `);
  }

  it("searchCertTerms enforces the k-threshold and never returns counts", async () => {
    await seedCertTerm("AWS Certified Solutions Architect", TERM_SUGGESTION_MIN_PERSON_COUNT);
    await seedCertTerm("AWS Certified DevOps Engineer", TERM_SUGGESTION_MIN_PERSON_COUNT - 1);
    const hits = await searchCertTerms(t.db, { query: "aws" });
    expect(hits).toEqual([{ display: "AWS Certified Solutions Architect" }]);
  });

  it("orders prefix hits first, then census desc, then normalized asc — the skills shape", async () => {
    await seedCertTerm("PMP", 3);
    await seedCertTerm("PMI-ACP", 5);
    await seedCertTerm("Certified PMP Trainer", 9);
    const hits = await searchCertTerms(t.db, { query: "pm" });
    // "Certified PMP Trainer" matches only at a word boundary — prefix hits
    // outrank it whatever its census; within the prefix group the census
    // decides.
    expect(hits.map((hit) => hit.display)).toEqual(["PMI-ACP", "PMP", "Certified PMP Trainer"]);
  });

  it("an ASCII query never matches mid-word; kana queries match as a flat substring", async () => {
    // "Scrum Alliance CSPO" contains "po" only mid-word (cspo) — the ASCII
    // lane must not see it.
    await seedCertTerm("Scrum Alliance CSPO", 9);
    await seedCertTerm("PO Certification", 4);
    const hits = await searchCertTerms(t.db, { query: "po" });
    expect(hits.map((hit) => hit.display)).toEqual(["PO Certification"]);

    await seedCertTerm("ネットワークスペシャリスト", 6);
    const kana = await searchCertTerms(t.db, { query: "すぺしゃ" });
    expect(kana.map((hit) => hit.display)).toEqual(["ネットワークスペシャリスト"]);
  });
});
