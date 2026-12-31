import { createHash } from "node:crypto";
import type { CandidateProfile, PrivateConditionCompileResult } from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addPrivateConditions,
  conditionResidueDigest,
  deletePrivateConditionRow,
  listPrivateConditionRows,
  residueConceptTagFrequencies,
  restorePrivateConditionRow,
  setPrivateConditionRowEnabled,
} from "./private-conditions";
import { candidatePrivateConditions, conditionCompileResidues, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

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

async function seedPerson(): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Yamada",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Yamada" },
        } as CandidateProfile,
      })
      .returning(),
  ).id;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

// Seed directly to isolate how the reader classifies the rows.
async function seedRow(
  personId: string,
  position: number,
  text: string,
  overrides: Partial<typeof candidatePrivateConditions.$inferInsert> = {},
) {
  await t.db.insert(candidatePrivateConditions).values({
    personId,
    text,
    position,
    classification: "subjective",
    enabled: true,
    rule: null,
    ...overrides,
  });
}

describe("the private-conditions row shape", () => {
  it("lists rows in display order", async () => {
    const personId = await seedPerson();
    expect(await listPrivateConditionRows(t.db, personId)).toEqual([]);

    await seedRow(personId, 1, "I only want fully remote jobs", {
      classification: "auto",
      enabled: true,
      rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none", "hybrid"] }] },
    });
    await seedRow(personId, 0, "I value a good company culture");

    const rows = await listPrivateConditionRows(t.db, personId);
    expect(rows.map((row) => row.text)).toEqual([
      "I value a good company culture",
      "I only want fully remote jobs",
    ]);
  });

  it("the classification CHECK rejects vocabulary escapes", async () => {
    const personId = await seedPerson();
    await expect(
      seedRow(personId, 0, "Something", {
        classification: "fit" as never,
      }),
    ).rejects.toThrow();
  });

  it("auto ⇔ rule — the CHECK forbids an unclassified middle state in both directions", async () => {
    const personId = await seedPerson();
    await expect(
      seedRow(personId, 0, "I can accept 8 million yen a year for engineering work", {
        classification: "auto",
        rule: null,
      }),
    ).rejects.toThrow();
    await expect(
      seedRow(personId, 0, "I value a good company culture", {
        classification: "subjective",
        rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none"] }] },
      }),
    ).rejects.toThrow();
  });

  it("the text length CHECK holds the short-string ceiling at the database too", async () => {
    const personId = await seedPerson();
    await expect(seedRow(personId, 0, "a".repeat(257))).rejects.toThrow();
  });
});

const AUTO_RELAX: PrivateConditionCompileResult = {
  classification: "auto",
  conceptTags: ["annual-salary", "occupation-scope"],
  rule: {
    kind: "relax_salary",
    accept: { currency: "JPY", min: 8_000_000 },
    scope: [{ field: "occupation", anyOfTerms: ["エンジニア", "engineer"] }],
  },
};

const SUBJECTIVE: PrivateConditionCompileResult = {
  classification: "subjective",
  conceptTags: ["company-culture"],
  rule: null,
};

/** A fake classify seam keyed by fragment text — the LLM stays out of the database's tests. */
const classifierFor = (map: Record<string, PrivateConditionCompileResult | null>) =>
  vi.fn(async (text: string) => (text in map ? (map[text] ?? null) : SUBJECTIVE));

describe("addPrivateConditions — the compile-lane write verb", () => {
  it("splits at Japanese periods, classifies fragments in parallel and writes rows and residues once", async () => {
    const personId = await seedPerson();
    const classify = classifierFor({
      "JPY 8 million is acceptable for engineering roles": AUTO_RELAX,
    });

    const inserted = await addPrivateConditions(
      t.db,
      personId,
      "JPY 8 million is acceptable for engineering roles。I prefer a good company culture。",
      { classify },
    );

    expect(classify).toHaveBeenCalledTimes(2);
    expect(inserted.map((row) => [row.text, row.classification, row.enabled])).toEqual([
      ["JPY 8 million is acceptable for engineering roles", "auto", true],
      ["I prefer a good company culture", "subjective", true],
    ]);
    expect(inserted[0]?.rule).toEqual(AUTO_RELAX.rule);
    const residues = await t.db.select().from(conditionCompileResidues);
    expect(residues.map((row) => [row.fragment, row.kind, row.conceptTags])).toEqual([
      ["I prefer a good company culture", "subjective", ["company-culture"]],
    ]);
    expect(residues[0]?.digest).toBe(conditionResidueDigest("I prefer a good company culture"));
  });

  it("appends after existing rows and dedupes a re-added residue fragment", async () => {
    const personId = await seedPerson();
    const classify = classifierFor({});
    await addPrivateConditions(t.db, personId, "I value a good company culture", { classify });
    await deletePrivateConditionRow(
      t.db,
      personId,
      first(await listPrivateConditionRows(t.db, personId)).id,
    );
    await addPrivateConditions(t.db, personId, "I value a good company culture", { classify });
    expect(await t.db.select().from(conditionCompileResidues)).toHaveLength(1);
  });

  it("refuses the WHOLE save when any fragment fails classification — no partial rows, no residues", async () => {
    const personId = await seedPerson();
    const classify = classifierFor({ "Unclassified condition": null });
    await expect(
      addPrivateConditions(
        t.db,
        personId,
        "I value a good company culture\nUnclassified condition\n",
        { classify },
      ),
    ).rejects.toMatchObject({
      name: "PrivateConditionsRefusedError",
      reason: "classification_failed",
    });
    expect(await listPrivateConditionRows(t.db, personId)).toEqual([]);
    expect(await t.db.select().from(conditionCompileResidues)).toEqual([]);
  });

  it("refuses over the row ceiling before any LLM call is wasted on rows that cannot land", async () => {
    const personId = await seedPerson();
    for (let index = 0; index < 20; index++) {
      await seedRow(personId, index, `Existing condition ${index}`);
    }
    const classify = classifierFor({});
    await expect(
      addPrivateConditions(t.db, personId, "One more entry", { classify }),
    ).rejects.toMatchObject({ reason: "rows_limit" });
    expect(classify).not.toHaveBeenCalled();
    expect(await listPrivateConditionRows(t.db, personId)).toHaveLength(20);
  });

  it("refuses empty input and an over-ceiling fragment with typed reasons", async () => {
    const personId = await seedPerson();
    const classify = classifierFor({});
    await expect(addPrivateConditions(t.db, personId, " 。 ", { classify })).rejects.toMatchObject({
      reason: "empty_input",
    });
    await expect(
      addPrivateConditions(t.db, personId, "a".repeat(257), { classify }),
    ).rejects.toMatchObject({ reason: "text_too_long" });
    expect(classify).not.toHaveBeenCalled();
  });
});

describe("delete / restore / toggle verbs", () => {
  it("delete returns the snapshot and restore re-inserts it byte-identical without re-classifying", async () => {
    const personId = await seedPerson();
    const classify = classifierFor({
      "I can accept 8 million yen a year for engineering work": AUTO_RELAX,
    });
    const [row] = await addPrivateConditions(
      t.db,
      personId,
      "I can accept 8 million yen a year for engineering work",
      {
        classify,
      },
    );
    if (row === undefined) throw new Error("row not inserted");

    const snapshot = await deletePrivateConditionRow(t.db, personId, row.id);
    expect(snapshot).toEqual({
      text: row.text,
      position: row.position,
      classification: "auto",
      enabled: true,
      rule: row.rule,
    });
    expect(await listPrivateConditionRows(t.db, personId)).toEqual([]);

    const restored = await restorePrivateConditionRow(t.db, personId, snapshot);
    expect(classify).toHaveBeenCalledTimes(1);
    expect([restored.text, restored.classification, restored.rule]).toEqual([
      row.text,
      "auto",
      row.rule,
    ]);
  });

  it("delete refuses an unknown or foreign row; restore refuses an incoherent snapshot", async () => {
    const personId = await seedPerson();
    const otherId = await seedPerson();
    await seedRow(otherId, 0, "Another person's terms");
    const foreign = first(await listPrivateConditionRows(t.db, otherId));
    await expect(deletePrivateConditionRow(t.db, personId, foreign.id)).rejects.toMatchObject({
      reason: "row_not_found",
    });
    await expect(deletePrivateConditionRow(t.db, personId, "not-a-uuid")).rejects.toMatchObject({
      reason: "row_not_found",
    });
    await expect(
      restorePrivateConditionRow(t.db, personId, {
        text: "Broken snapshot",
        position: 0,
        classification: "auto",
        enabled: true,
        rule: null,
      }),
    ).rejects.toMatchObject({ reason: "invalid_snapshot" });
  });

  it("toggles only auto rows — a non-auto row refuses not_auto_row", async () => {
    const personId = await seedPerson();
    const classify = classifierFor({ "I only want fully remote jobs": AUTO_RELAX });
    await addPrivateConditions(
      t.db,
      personId,
      "I only want fully remote jobs\nI value a good company culture\n",
      {
        classify,
      },
    );
    const [auto, subjective] = await listPrivateConditionRows(t.db, personId);
    if (auto === undefined || subjective === undefined) throw new Error("rows not inserted");

    const paused = await setPrivateConditionRowEnabled(t.db, personId, auto.id, false);
    expect(paused.enabled).toBe(false);
    const resumed = await setPrivateConditionRowEnabled(t.db, personId, auto.id, true);
    expect(resumed.enabled).toBe(true);
    await expect(
      setPrivateConditionRowEnabled(t.db, personId, subjective.id, false),
    ).rejects.toMatchObject({ reason: "not_auto_row" });
  });
});

describe("condition_compile_residues", () => {
  it("dedupes the same fragment per person via the digest unique — upsert-ignore semantics", async () => {
    const personId = await seedPerson();
    const fragment = "I value a good company culture";
    const values = {
      personId,
      fragment,
      kind: "subjective" as const,
      conceptTags: ["company-culture"],
      digest: sha256(fragment),
    };
    await t.db.insert(conditionCompileResidues).values(values);
    await t.db.insert(conditionCompileResidues).values(values).onConflictDoNothing();
    const rows = await t.db.select().from(conditionCompileResidues);
    expect(rows).toHaveLength(1);
  });

  it("aggregates concept-tag frequencies, most-asked first — the promotion pipeline's demand signal", async () => {
    const personA = await seedPerson();
    const personB = await seedPerson();
    const classify = classifierFor({});
    await addPrivateConditions(
      t.db,
      personA,
      "I value a good company culture\nI prefer a retirement plan\n",
      {
        classify: vi.fn(async (text: string) =>
          text === "I prefer a retirement plan"
            ? { classification: "unsupported" as const, conceptTags: ["severance-pay"], rule: null }
            : SUBJECTIVE,
        ),
      },
    );
    await addPrivateConditions(t.db, personB, "Prefer a compatible culture", { classify });
    expect(await residueConceptTagFrequencies(t.db)).toEqual([
      { tag: "company-culture", count: 2 },
      { tag: "severance-pay", count: 1 },
    ]);
  });

  it("rejects auto as a residue kind and a non-sha256 digest", async () => {
    const personId = await seedPerson();
    await expect(
      t.db.insert(conditionCompileResidues).values({
        personId,
        fragment: "Something",
        kind: "auto" as never,
        conceptTags: [],
        digest: sha256("Something"),
      }),
    ).rejects.toThrow();
    await expect(
      t.db.insert(conditionCompileResidues).values({
        personId,
        fragment: "Something",
        kind: "subjective",
        conceptTags: [],
        digest: "not-a-digest",
      }),
    ).rejects.toThrow();
  });
});
