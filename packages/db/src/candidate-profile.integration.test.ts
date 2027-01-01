import {
  type CandidateProfileCommit,
  candidateProfileAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { latch, pair, observe } from "./testing/lock-race";
import {
  BASICS_NAME_REQUIRED_MESSAGE,
  BASICS_SUMMARY_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  desiredOccupationsWithinFacet,
  PERIOD_COMPLETION_MESSAGE,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  resolveDesiredSalaryRows,
  STRING_SHORT_MAX_LENGTH,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { repeatUpgrade } from "./testing/initial-schema";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import {
  CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS,
  candidateProfileFilterConditions,
  type CandidateProfileListFilter,
  desiredOccupationsContainAny,
  countCandidateProfiles,
  createCandidateProfile,
  DuplicatePersonEmailError,
  getCandidateProfile,
  getCandidateProfilesByIds,
  getCandidateProfilesByTokens,
  getPersonInterviewLeadTime,
  getPersonName,
  getPersonOnboardedAt,
  getPersonToken,
  getPersonTokensByIds,
  hasPersonToken,
  InvalidCursorError,
  listCandidateProfiles,
  listCandidateProfilesPage,
  markPersonOnboarded,
  ProfileSectionsInvalidError,
  ProfileVersionConflictError,
  saveCandidateProfile,
  saveCandidateProfileSections,
  resetCandidateProfileToIdentity,
  savePersonName,
  setPersonInterviewLeadTime,
} from "./candidate-profile";
import { saveIntent } from "./interests";
import { OccupationUnknownError } from "./occupations";
import { registerMatchDeclineCore } from "./match-declines";
import { type AnyDb, withTransaction } from "./transaction";
import {
  jobs,
  matchDeclines,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";
import { seedOccupationRows } from "./testing/occupation-rows";
import { restoreCommunityEdition } from "./testing/pair-milestones";

/**
 * Integration tests for the candidate-profile choke points against a real
 * database, as required by ADR-0056.
 */

/** A fixed occupation number; its row is seeded per test (the save chokes refuse a number without one). */
const SRE_ID = "00000000-0000-4000-8000-00000000005e";

const resume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Smith Hana" },
  work: [
    {
      name: "ACME Ltd.",
      position: "Senior Engineer",
      department: "Payments Platform Team",
      provenance: "provided",
    },
  ],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  ...overrides,
});

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  // The save chokes refuse an occupation number that names no row, so the
  // fixtures' hard-coded numbers get their rows here.
  await seedOccupationRows(t.db, [
    { id: SRE_ID },
    { id: "00000000-0000-4000-8000-00000000009d" },
    { id: "00000000-0000-4000-8000-0000000000b1" },
    { id: "00000000-0000-4000-8000-0000000000b2" },
    { id: "00000000-0000-4000-8000-0000000000e1" },
    { id: "00000000-0000-4000-8000-0000000000f1" },
  ]);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

const context = () => ({ organizationId });

describe("createCandidateProfile", () => {
  it("folds name whitespace in the person, version 1 and the profile read back", async () => {
    const created = await createCandidateProfile(t.db, {
      identityEmail: "hanako@example.com",
      resume: resume({ basics: { name: "Smith\t\u3000Hana" } }),
    });
    expect(created.version).toBe(1);

    const personRows = await t.db.select().from(persons).where(eq(persons.id, created.personId));
    expect(personRows).toHaveLength(1);
    expect(personRows[0]?.name).toBe("Smith Hana");
    expect(personRows[0]?.resume).toEqual(resume());
    expect(personRows[0]?.email).toBe("hanako@example.com");
    expect(personRows[0]?.subjectToken).toBeTruthy();

    const versionRows = await t.db
      .select()
      .from(profileVersions)
      .where(eq(profileVersions.personId, created.personId));
    expect(versionRows).toHaveLength(1);
    expect(versionRows[0]?.version).toBe(1);
    expect(versionRows[0]?.resume).toEqual(resume());

    const loaded = await getCandidateProfile(t.db, created.personId);
    expect(loaded).not.toBeNull();
    expect(loaded?.resume).toEqual(resume());
    expect(loaded?.version).toBe(1);
    expect(loaded?.updatedAt).toBeInstanceOf(Date);
  });

  it("rejects an invalid resume with ZodError and writes nothing", async () => {
    await expect(
      createCandidateProfile(t.db, {
        resume: { ...resume(), unknownKey: 1 } as never,
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
    expect(await t.db.select().from(persons)).toHaveLength(0);
    expect(await t.db.select().from(profileVersions)).toHaveLength(0);
  });

  it("normalizes the explicit identity email independently of the profile document", async () => {
    const profile = resume({ basics: { name: "Smith Hana" } });
    const created = await createCandidateProfile(t.db, {
      identityEmail: "  Foo@Bar.com ",
      resume: profile,
    });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, created.personId)));
    expect(person.email).toBe("foo@bar.com");
    expect(person.resume).toEqual(profile);
  });

  it.each(["", "   ", "not-an-email", "missing-domain@"])(
    "rejects invalid explicit identity email %j with zero writes",
    async (identityEmail) => {
      await expect(
        createCandidateProfile(t.db, { identityEmail, resume: resume() }),
      ).rejects.toMatchObject({ name: "ZodError" });
      expect(await t.db.select().from(persons)).toHaveLength(0);
      expect(await t.db.select().from(profileVersions)).toHaveLength(0);
    },
  );
});

describe("openToWork derivation in the write chokes (ADR-0084)", () => {
  it("createCandidateProfile silently normalizes a contradicting openToWork (import path)", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      // Non-disclosing intent × disclosure ON is an unrepresentable half-state.
      resume: resume({ mobility: "not_looking", openToWork: true }),
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect(stored.mobility).toBe("not_looking");
    expect("openToWork" in stored).toBe(false);
  });

  it("createCandidateProfile materializes openToWork from qualifying intent", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ mobility: "actively_looking" }),
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect((person.resume as CandidateProfile).openToWork).toBe(true);
  });

  it("saveCandidateProfile silently normalizes a contradicting openToWork (merge path)", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ mobility: "not_looking", openToWork: true }),
      expectedVersion: 1,
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect("openToWork" in stored).toBe(false);
    // The version snapshot stores the same normalized document.
    const versions = await t.db
      .select()
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect("openToWork" in (versions[1]!.resume as CandidateProfile)).toBe(false);
  });

  it("a consistent document round-trips verbatim (representation preserved)", async () => {
    const consistent = resume({ mobility: "actively_looking", openToWork: true });
    const { personId } = await createCandidateProfile(t.db, { resume: consistent });
    const loaded = await getCandidateProfile(t.db, personId);
    expect(loaded?.resume).toEqual(consistent);
  });
});

describe("language normalization in the write chokes (ADR-0174)", () => {
  it("a residual legacy language shape self-heals to code + common tier on the next save", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      // A legacy document may still arrive via merge/import: an aliased name
      // and deprecated cefr/jlpt heal BEFORE the parse instead of failing it.
      resume: resume({
        languages: [
          { language: "英語", cefr: "B2", provenance: "provided" },
          { language: "Japanese", fluency: "native", jlpt: "N1" },
        ],
      } as never),
      expectedVersion: 1,
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect(stored.languages).toEqual([
      { language: "en", fluency: "business", provenance: "provided" },
      { language: "ja", fluency: "native", provenance: "provided" },
    ]);
  });

  it("a name the vocabulary cannot own rejects the write loudly instead of vanishing", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ languages: [{ language: "Klingon" }] } as never),
        expectedVersion: 1,
      }),
    ).rejects.toThrow();
  });

  it("a coded document round-trips verbatim (representation preserved)", async () => {
    const coded = resume({
      languages: [{ language: "yue", fluency: "daily", provenance: "provided" }],
    });
    const { personId } = await createCandidateProfile(t.db, { resume: coded });
    const loaded = await getCandidateProfile(t.db, personId);
    expect(loaded?.resume).toEqual(coded);
  });
});

describe("education normalization in the write chokes (ADR-0176)", () => {
  it("a mappable studyType wording self-heals level on the next save; the raw wording is untouched", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      // The editor saves the locale's display wording as studyType and never
      // sends level: the choke derives it, overwriting a stale rung.
      resume: resume({
        education: [
          {
            institution: "University of Tokyo",
            studyType: "学士",
            provenance: "provided",
          },
          { institution: "Kyoto University", studyType: "修士", level: "bachelor" },
          { institution: "X University", studyType: "MBA", level: "master" },
        ],
      } as never),
      expectedVersion: 1,
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect(stored.education).toEqual([
      {
        institution: "University of Tokyo",
        studyType: "学士",
        level: "bachelor",
        provenance: "provided",
      },
      {
        institution: "Kyoto University",
        studyType: "修士",
        level: "master",
        provenance: "provided",
      },
      // Unmappable wording: the explicit level stands (raw text owns nothing).
      { institution: "X University", studyType: "MBA", level: "master", provenance: "provided" },
    ]);
  });

  it("an out-of-vocabulary level raw value rejects the write loudly instead of healing silently", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({
          education: [{ institution: "X University", studyType: "MBA", level: "Bachelor" }],
        } as never),
        expectedVersion: 1,
      }),
    ).rejects.toThrow();
  });
});

describe("period healing + completion in the write chokes", () => {
  const legacyWork = {
    name: "Former Employer Ltd.",
    position: "Software Engineer",
    startDate: "2021-04",
    provenance: "provided" as const,
  };
  const legacyEducation = {
    institution: "Tohoku University",
    startDate: "2017-04",
    provenance: "provided" as const,
  };

  // Insert directly so the write path cannot normalize the older document.
  const storeLegacyDocument = async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const legacy = {
      ...resume(),
      work: [legacyWork],
      education: [legacyEducation],
    };
    await t.db.update(persons).set({ resume: legacy }).where(eq(persons.id, personId));
    return { personId, legacy };
  };

  it("saving sections repairs a legacy start-only entry with missing current to current true", async () => {
    const { personId } = await storeLegacyDocument();

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 1,
    });
    expect(saved.resume.work).toEqual([{ ...legacyWork, current: true }]);
    expect(saved.resume.education).toEqual([{ ...legacyEducation, current: true }]);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect((person.resume as CandidateProfile).work?.[0]?.current).toBe(true);
  });

  it("saveCandidateProfile also repairs a legacy document to current true", async () => {
    const { personId, legacy } = await storeLegacyDocument();

    const saved = await saveCandidateProfile(t.db, {
      personId,
      resume: legacy,
      expectedVersion: 1,
    });
    expect(saved.resume.work).toEqual([{ ...legacyWork, current: true }]);
    expect(saved.resume.education).toEqual([{ ...legacyEducation, current: true }]);
  });

  it("repairs missing current on new start-only entries and rejects explicit false at the entry path", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });

    // current unspecified: the healing choke declares it ongoing.
    const healed = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { work: [legacyWork] },
      expectedVersion: 1,
    });
    expect(healed.resume.work).toEqual([{ ...legacyWork, current: true }]);

    // current: false explicit: a declared-but-incomplete period is refused.
    const error = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { work: [{ ...legacyWork, current: false }] },
      expectedVersion: 2,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ProfileSectionsInvalidError);
    expect((error as ProfileSectionsInvalidError).issues).toEqual([
      { path: "work.0", message: PERIOD_COMPLETION_MESSAGE, code: "custom" },
    ]);
    expect(await t.db.select().from(profileVersions)).toHaveLength(2);
  });

  it("createCandidateProfile still accepts empty basics during signup", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} },
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.name).toBe("");
    expect((person.resume as CandidateProfile).basics).toEqual({});
  });
});

/**
 * A value the 3.0.0 contract no longer types on `mobility` but a door may still
 * send (the choke folds it before the parse) — typed through `string` so the
 * fixture reads as the legacy input it is.
 */
const legacyMobility = (value: string) => value as CandidateProfile["mobility"];

describe("side-job mobility normalization in createCandidateProfile (ADR-0084)", () => {
  const storedDocuments = async (personId: string) => {
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const version = first(
      await t.db.select().from(profileVersions).where(eq(profileVersions.personId, personId)),
    );
    return {
      stored: person.resume as CandidateProfile,
      snapshot: version.resume as CandidateProfile,
    };
  };

  it("moves open_to_side_job onto sideJobDesire in persons.resume and the version-1 snapshot", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ mobility: legacyMobility("open_to_side_job") }),
    });
    const { stored, snapshot } = await storedDocuments(personId);
    // The stored document carries no mobility key at all (not `undefined`).
    expect("mobility" in stored).toBe(false);
    expect(stored.sideJobDesire).toBe("open");
    expect("mobility" in snapshot).toBe(false);
    expect(snapshot.sideJobDesire).toBe("open");
  });

  it("drops a contradicting openToWork alongside the side-job normalization", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ mobility: legacyMobility("open_to_side_job"), openToWork: true }),
    });
    const { stored, snapshot } = await storedDocuments(personId);
    expect("mobility" in stored).toBe(false);
    expect(stored.sideJobDesire).toBe("open");
    expect("openToWork" in stored).toBe(false);
    expect("openToWork" in snapshot).toBe(false);
  });
});

describe("saveCandidateProfile", () => {
  it("folds name whitespace on save and preserves the previous version and identity email", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      identityEmail: "identity@example.com",
      resume: resume(),
    });

    const updated = resume({
      basics: { name: "Hana Yamada" },
      education: [{ institution: "University of Tokyo", provenance: "provided" }],
    });
    const saved = await saveCandidateProfile(t.db, {
      personId,
      resume: { ...updated, basics: { name: "Hana  \t\u3000Yamada" } },
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);
    expect(saved.resume).toEqual(updated);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(updated);
    expect(person.name).toBe("Hana Yamada");
    expect(person.email).toBe("identity@example.com");

    const versions = await t.db
      .select({ version: profileVersions.version, resume: profileVersions.resume })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(versions).toEqual([
      { version: 1, resume: resume() },
      { version: 2, resume: updated },
    ]);
  });

  it("rejects a name over the limit before folding spaces and writes no version", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const name = `A${" ".repeat(STRING_SHORT_MAX_LENGTH - 1)}B`;
    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ basics: { name } }),
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ issues: [{ path: ["basics", "name"] }] });
    expect(await getCandidateProfile(t.db, personId)).toMatchObject({
      version: 1,
      resume: resume(),
    });
  });

  it("rejects an oversized basics.summary on whole-document writes including MCP imports", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });

    const over = resume({
      basics: { ...resume().basics, summary: "a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1) },
    });
    await expect(
      saveCandidateProfile(t.db, { personId, resume: over, expectedVersion: 1 }),
    ).rejects.toThrow();

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect((person.resume as CandidateProfile).basics.summary).toBeUndefined();
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("rejects an oversized basics.summary on creation", async () => {
    await expect(
      createCandidateProfile(t.db, {
        identityEmail: "over-ceiling@example.com",
        resume: resume({
          basics: {
            name: "Taro Limit",
            summary: "a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1),
          },
        }),
      }),
    ).rejects.toThrow();
  });

  it("does not derive identity email from profile saves", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      identityEmail: "identity@example.com",
      resume: resume(),
    });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics: { name: "Hana Yamada" } }),
      expectedVersion: 1,
    });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.email).toBe("identity@example.com");
  });

  it("rejects a crafted basics.email before any profile or identity write", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      identityEmail: "identity@example.com",
      resume: resume(),
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: {
          ...resume(),
          basics: { name: "Hana Yamada", email: "crafted@example.com" },
        } as never,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({ name: "ZodError" });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(resume());
    expect(person.email).toBe("identity@example.com");
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
    expect((await t.db.execute(sql`SELECT 1 FROM graphile_worker.jobs`)).rows).toHaveLength(0);
  });

  it("normalizes deprecated side-job mobility onto sideJobDesire before storing", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });

    const saved = await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ mobility: legacyMobility("open_to_side_job") }),
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);

    const loaded = await getCandidateProfile(t.db, personId);
    expect(loaded?.resume.mobility).toBeUndefined();
    expect(loaded?.resume.sideJobDesire).toBe("open");
    // The stored document carries no mobility key at all (not `undefined`).
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect("mobility" in (person.resume as CandidateProfile)).toBe(false);
  });

  it("rejects an invalid resume (unknown key / bad enum) with ZodError and writes nothing", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const before = first(await t.db.select().from(persons).where(eq(persons.id, personId)));

    for (const bad of [
      { ...resume(), unknownKey: 1 },
      resume({ mobility: "very_eager" as never }),
    ]) {
      await expect(
        saveCandidateProfile(t.db, {
          personId,
          resume: bad as never,
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject({ name: "ZodError" });
    }

    const after = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(after).toEqual(before);
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("throws ProfileVersionConflictError on an expectedVersion mismatch and writes nothing", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });

    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ mobility: "actively_looking" }),
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(resume());
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("serializes two concurrent saves — never a duplicate version", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });

    const results = await Promise.allSettled([
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ mobility: "actively_looking" }),
        expectedVersion: 1,
      }),
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ mobility: "not_looking" }),
        expectedVersion: 1,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    // FOR UPDATE serializes: the loser sees the winner's version and conflicts.
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const rejection of rejected) {
      expect(rejection.reason).toBeInstanceOf(ProfileVersionConflictError);
    }

    const versions = await t.db
      .select({ version: profileVersions.version })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(new Set(versions.map((row) => row.version)).size).toBe(versions.length);
    expect(versions.map((row) => row.version)).toEqual(
      Array.from({ length: versions.length }, (_, i) => i + 1),
    );
  });

  it("surfaces an identity-creation collision as DuplicatePersonEmailError", async () => {
    await createCandidateProfile(t.db, {
      identityEmail: "hanako@example.com",
      resume: resume(),
    });
    const other = await createCandidateProfile(t.db, {
      identityEmail: "taro@example.com",
      resume: resume({ basics: { name: "Taro Sato" } }),
    });
    expect(other.personId).toBeTruthy();

    await expect(
      createCandidateProfile(t.db, {
        identityEmail: "hanako@example.com",
        resume: resume({ basics: { name: "Same email" } }),
      }),
    ).rejects.toBeInstanceOf(DuplicatePersonEmailError);
  });
});

describe("saveCandidateProfileSections", () => {
  /** A richer stored document so "kept" sections are observable. */
  const storedResume = () =>
    resume({
      // A stored reference is the number alone: the fixture is what the choke keeps.
      desiredOccupations: [{ id: SRE_ID }],
      desiredLocations: ["JP-13"],
      currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
    });

  it("updating work alone preserves other sections, increments version and appends profile_versions", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });
    const nextWork = [
      { name: "Company B", position: "Platform Engineer", provenance: "provided" as const },
    ];

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { work: nextWork },
      expectedVersion: 1,
    });
    expect(saved.personId).toBe(personId);
    expect(saved.version).toBe(2);
    // previous = the pre-merge document; resume = what is now stored.
    expect(saved.previous).toEqual(storedResume());
    expect(saved.resume.work).toEqual(nextWork);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect(stored.work).toEqual(nextWork);
    // Every omitted section survives untouched.
    expect(stored.basics).toEqual(storedResume().basics);
    expect(stored.skills).toEqual(storedResume().skills);
    expect(stored.desiredOccupations).toEqual(storedResume().desiredOccupations);
    expect(stored.desiredLocations).toEqual(storedResume().desiredLocations);
    expect(stored.currentSalary).toEqual(storedResume().currentSalary);
    expect(stored).toEqual(saved.resume);

    const versions = await t.db
      .select({ version: profileVersions.version })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(versions.map((row) => row.version)).toEqual([1, 2]);
  });

  it("off-grid desired salary raises ProfileSectionsInvalidError at desiredSalaries.0.min without writes", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    const error = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredSalaries: [{ currency: "JPY", min: 5_050_000, unit: "YEAR" }] },
      expectedVersion: 1,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ProfileSectionsInvalidError);
    expect((error as ProfileSectionsInvalidError).issues).toMatchObject([
      { path: "desiredSalaries.0.min", code: "custom" },
    ]);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(storedResume());
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("allows unrelated section writes on profiles with existing off-grid rows", async () => {
    // A row stored before the grid existed (a free MCP integer): the grid
    // rides only the sections boundary where desiredSalaries itself enters,
    // so the whole-document re-parse must keep passing this document.
    const grandfathered = () =>
      resume({
        desiredSalaries: [{ currency: "JPY", min: 5_050_000, unit: "YEAR" }],
      });
    const { personId } = await createCandidateProfile(t.db, {
      resume: grandfathered(),
    });

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);
    expect(saved.resume.desiredSalaries).toEqual(grandfathered().desiredSalaries);
  });

  it("omitting a saved name from basics raises ProfileSectionsInvalidError at basics.name without writes", async () => {
    // A present basics replaces the stored basics wholesale, so a basics
    // write that omits name while one is stored would erase it: refused
    // before the merge on the stable message, nothing written (document,
    // denormalized persons.name and the version all stay).
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    for (const basics of [{}, { label: "Backend Engineer" }]) {
      const error = await saveCandidateProfileSections(t.db, {
        personId,
        sections: { basics },
        expectedVersion: 1,
      }).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(ProfileSectionsInvalidError);
      expect((error as ProfileSectionsInvalidError).issues).toEqual([
        { path: "basics.name", message: BASICS_NAME_REQUIRED_MESSAGE, code: "custom" },
      ]);
    }

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(storedResume());
    expect(person.name).toBe("Smith Hana");
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("allows nameless basics when no name exists yet", async () => {
    // Sign-up stores a nameless profile; a basics write from that
    // state has nothing to erase, so the summary lands, the version appends
    // and the denormalized name stays empty until a name arrives.
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ basics: {} }),
    });

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { basics: { summary: "Eight years in SRE." } },
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);
    expect(saved.resume.basics).toEqual({ summary: "Eight years in SRE." });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toMatchObject({ basics: { summary: "Eight years in SRE." } });
    expect((person.resume as { basics: { name?: string } }).basics.name).toBeUndefined();
    expect(person.name).toBe("");
    expect(await t.db.select().from(profileVersions)).toHaveLength(2);
  });

  it("accepts named basics and ignores the name rule when basics are absent", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    // No basics key: the rule is never consulted, even on a stored nameless doc.
    const conditionsOnly = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [{ name: "Go", provenance: "provided" }] },
      expectedVersion: 1,
    });
    expect(conditionsOnly.version).toBe(2);

    const renamed = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { basics: { name: "Hana Yamada" } },
      expectedVersion: 2,
    });
    expect(renamed.version).toBe(3);
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.name).toBe("Hana Yamada");
  });

  it("preserves a future v2 minor version without a name", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ schemaVersion: "4.2.0", basics: {} }),
    });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toMatchObject({ schemaVersion: "4.2.0", basics: {} });
  });

  it("empty skills clears the section and null currentSalary removes its key", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [], currentSalary: null },
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect(stored.skills).toEqual([]);
    expect("currentSalary" in stored).toBe(false);
    // Untouched sections still survive.
    expect(stored.work).toEqual(storedResume().work);
    expect(stored.desiredOccupations).toEqual(storedResume().desiredOccupations);
  });

  it("mismatched expectedVersion raises ProfileVersionConflictError without writes", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        sections: { skills: [] },
        expectedVersion: 2,
      }),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(storedResume());
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("duplicate desiredOccupations after merging raise ProfileSectionsInvalidError without writes", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        sections: {
          desiredOccupations: [
            { id: SRE_ID, name: "SRE" },
            { id: SRE_ID, name: "SRE" },
          ],
        },
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(ProfileSectionsInvalidError);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(storedResume());
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("oversized basics.summary raises ProfileSectionsInvalidError at basics.summary without writes", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    const error = await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        basics: { ...storedResume().basics, summary: "a".repeat(BASICS_SUMMARY_MAX_LENGTH + 1) },
      },
      expectedVersion: 1,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ProfileSectionsInvalidError);
    expect((error as ProfileSectionsInvalidError).issues.map((issue) => issue.path)).toContain(
      "basics.summary",
    );

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(storedResume());
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("oversized entry text raises ProfileSectionsInvalidError with custom code and no writes (ADR-0153)", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: storedResume(),
    });

    const error = await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        work: [
          {
            name: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
            position: "Engineer",
            provenance: "provided",
          },
        ],
      },
      expectedVersion: 1,
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ProfileSectionsInvalidError);
    const issues = (error as ProfileSectionsInvalidError).issues;
    expect(issues).toContainEqual({
      path: "work.0.name",
      message: `name must be at most ${STRING_SHORT_MAX_LENGTH} characters`,
      code: "custom",
    });

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.resume).toEqual(storedResume());
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("delegation preserves normalization, denormalized updates and transactional enqueueing", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      identityEmail: "identity@example.com",
      resume: storedResume(),
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: {
        basics: { name: "Hana Yamada" },
        // Derived openToWork materializes true at open_to_move or above.
        mobility: "actively_looking",
      },
      expectedVersion: 1,
    });
    expect(saved.resume.openToWork).toBe(true);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.name).toBe("Hana Yamada");
    expect(person.email).toBe("identity@example.com");
    expect((person.resume as CandidateProfile).openToWork).toBe(true);

    const jobs = await t.db.execute(sql`SELECT j.task_identifier FROM graphile_worker.jobs j`);
    const tasks = (jobs.rows as Array<{ task_identifier: string }>).map(
      (row) => row.task_identifier,
    );
    expect(tasks).toContain("rag:reindex_person");
  });
});

describe("saveCandidateProfileSections — the edit form builds on the document read under the person's row lock", () => {
  const versionsOf = async (personId: string): Promise<number[]> =>
    (
      await t.db
        .select({ version: profileVersions.version })
        .from(profileVersions)
        .where(eq(profileVersions.personId, personId))
        .orderBy(asc(profileVersions.version))
    ).map((row) => row.version);
  const jobCountOf = async (personId: string): Promise<number> => {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM graphile_worker._private_jobs
          WHERE payload->>'personId' = ${personId}`,
    );
    return Number(result.rows[0]?.n ?? 0);
  };
  /** Everything a save could move: the person row, the version rows, the queued jobs. */
  const stateOf = async (personId: string) => ({
    person: first(await t.db.select().from(persons).where(eq(persons.id, personId))),
    versions: await versionsOf(personId),
    jobs: await jobCountOf(personId),
  });
  /** Run the saves in the given order behind the held person row; a timed-out wait still releases it. */
  async function inOrder<T>(
    personId: string,
    saves: ReadonlyArray<() => Promise<T>>,
  ): Promise<T[]> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const holder = t.db.transaction(async (tx) => {
      await tx
        .select({ id: persons.id })
        .from(persons)
        .where(eq(persons.id, personId))
        .for("update");
      held();
      await released;
    });
    await holding;
    const started: Array<Promise<T>> = [];
    try {
      for (const save of saves) {
        started.push(save());
        await waitForLockWaiters(t.db, started.length);
      }
    } finally {
      release();
      await holder;
      await Promise.allSettled(started);
    }
    return await Promise.all(started);
  }

  it("two edits land in order — the second is handed what the first stored, and both changes are kept", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const seen: CandidateProfile[] = [];
    const [firstSave, secondSave] = await inOrder(personId, [
      () =>
        saveCandidateProfileSections(t.db, {
          personId,
          edit: (current) => {
            seen.push(current);
            return { basics: { ...current.basics, label: "First title" } };
          },
        }),
      () =>
        saveCandidateProfileSections(t.db, {
          personId,
          edit: (current) => {
            seen.push(current);
            return { basics: { ...current.basics, summary: "Second introduction" } };
          },
        }),
    ]);

    expect(firstSave?.version).toBe(2);
    expect(secondSave?.version).toBe(3);
    expect(seen.map((document) => document.basics)).toEqual([
      { name: "Smith Hana" },
      { name: "Smith Hana", label: "First title" },
    ]);
    expect(secondSave?.previous.basics).toEqual({ name: "Smith Hana", label: "First title" });
    const stored = await getCandidateProfile(t.db, personId);
    expect(stored?.resume.basics).toEqual({
      name: "Smith Hana",
      label: "First title",
      summary: "Second introduction",
    });
    expect(await versionsOf(personId)).toEqual([1, 2, 3]);
  });

  it("an edit that returns null changes no row, appends no version, enqueues no job, and returns the current version", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const before = await stateOf(personId);

    const saved = await saveCandidateProfileSections(t.db, { personId, edit: () => null });

    expect(saved).toEqual({ personId, version: 1, previous: resume(), resume: resume() });
    expect(await stateOf(personId)).toEqual(before);
  });

  it("an edit that throws, or returns sections the contract rejects, changes no row", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const before = await stateOf(personId);

    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        edit: () => {
          throw new Error("the edit gave up");
        },
      }),
    ).rejects.toThrow("the edit gave up");
    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        edit: () => ({ desiredSalaries: [{ currency: "JPY", min: 5_050_000, unit: "YEAR" }] }),
      }),
    ).rejects.toBeInstanceOf(ProfileSectionsInvalidError);
    expect(await stateOf(personId)).toEqual(before);
  });

  it("an edit that drops a stored name is refused the way handed sections are, with zero writes", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const before = await stateOf(personId);

    const error = await saveCandidateProfileSections(t.db, {
      personId,
      edit: () => ({ basics: { summary: "Basics without name" } }),
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeInstanceOf(ProfileSectionsInvalidError);
    expect((error as ProfileSectionsInvalidError).issues).toEqual([
      { path: "basics.name", message: BASICS_NAME_REQUIRED_MESSAGE, code: "custom" },
    ]);
    expect(await stateOf(personId)).toEqual(before);
  });

  it("an edit with a version that has moved on is a conflict, and the edit never runs", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfileSections(t.db, {
      personId,
      sections: { skills: [] },
      expectedVersion: 1,
    });
    const before = await stateOf(personId);
    let ran = false;

    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        expectedVersion: 1,
        edit: () => {
          ran = true;
          return { skills: [{ name: "Go", provenance: "provided" as const }] };
        },
      }),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);

    expect(ran).toBe(false);
    expect(await stateOf(personId)).toEqual(before);
    const matching = await saveCandidateProfileSections(t.db, {
      personId,
      expectedVersion: 2,
      edit: () => ({ skills: [{ name: "Go", provenance: "provided" as const }] }),
    });
    expect(matching.version).toBe(3);
  });

  it("handed sections without a version are a conflict even past the types — only an edit may leave it out", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const before = await stateOf(personId);

    await expect(
      saveCandidateProfileSections(t.db, { personId, sections: { skills: [] } } as never),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);

    expect(await stateOf(personId)).toEqual(before);
  });

  it("an edit that writes on the document it was handed does not move the read the save compares with", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      edit: (current) => {
        delete current.basics.name;
        // A basics without a name: refused only while the stored name is still read as stored.
        return { basics: { summary: "Basics after writing to the supplied document" } };
      },
    }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(saved).toBeInstanceOf(ProfileSectionsInvalidError);
    const kept = await saveCandidateProfileSections(t.db, {
      personId,
      edit: (current) => {
        current.work?.splice(0);
        return { skills: [] };
      },
    });
    expect(kept.previous).toEqual(resume());
    expect(kept.resume.work).toEqual(resume().work);
    const stored = await getCandidateProfile(t.db, personId);
    expect(stored?.resume.work).toEqual(resume().work);
  });
});

describe("saveCandidateProfileSections prunes salary rows on location narrowing across entry points", () => {
  const jpy = { currency: "JPY", min: 5_000_000, unit: "YEAR" as const };
  const usd = { currency: "USD", min: 90_000, max: 140_000, unit: "YEAR" as const };
  const gbp = { currency: "GBP", min: 60_000, unit: "YEAR" as const };

  const storedVersions = async (personId: string) =>
    (
      await t.db
        .select({ version: profileVersions.version })
        .from(profileVersions)
        .where(eq(profileVersions.personId, personId))
        .orderBy(asc(profileVersions.version))
    ).map((row) => row.version);

  it("AC1 and AC7: narrowing JP and US to JP removes USD and preserves the original previous document", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP", "US"], desiredSalaries: [jpy, usd] }),
    });

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredLocations: ["JP"] },
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);
    expect(saved.previous.desiredSalaries).toEqual([jpy, usd]);
    expect(saved.resume.desiredSalaries).toEqual([jpy]);

    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    const stored = person.resume as CandidateProfile;
    expect(stored.desiredSalaries).toEqual([jpy]);
    expect(stored.desiredLocations).toEqual(["JP"]);
    expect(await storedVersions(personId)).toEqual([1, 2]);
  });

  it("AC2: narrowing retains an on-demand GBP row unrelated to locations", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP", "US"], desiredSalaries: [jpy, gbp] }),
    });
    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredLocations: ["JP"] },
      expectedVersion: 1,
    });
    expect(saved.resume.desiredSalaries).toEqual([jpy, gbp]);
  });

  it("AC3: prunes echoed saved rows in the same call as in MCP", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP", "US"], desiredSalaries: [jpy, usd] }),
    });
    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredLocations: ["JP"], desiredSalaries: [jpy, usd] },
      expectedVersion: 1,
    });
    expect(saved.resume.desiredSalaries).toEqual([jpy]);
  });

  it("AC4: widening, reordering or omitting locations preserves the merged rows", async () => {
    const widenFrom = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP"], desiredSalaries: [jpy, usd] }),
    });
    const widened = await saveCandidateProfileSections(t.db, {
      personId: widenFrom.personId,
      sections: { desiredLocations: ["JP", "US"] },
      expectedVersion: 1,
    });
    expect(widened.resume.desiredSalaries).toEqual([jpy, usd]);

    const reorderFrom = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP", "US"], desiredSalaries: [jpy, usd] }),
    });
    const reordered = await saveCandidateProfileSections(t.db, {
      personId: reorderFrom.personId,
      sections: { desiredLocations: ["US", "JP"] },
      expectedVersion: 1,
    });
    expect(reordered.resume.desiredSalaries).toEqual([jpy, usd]);
    expect(reordered.resume.desiredLocations).toEqual(["US", "JP"]);

    const rowsOnlyFrom = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP"], desiredSalaries: [jpy] }),
    });
    const rowsOnly = await saveCandidateProfileSections(t.db, {
      personId: rowsOnlyFrom.personId,
      sections: { desiredSalaries: [jpy, usd] },
      expectedVersion: 1,
    });
    expect(rowsOnly.resume.desiredSalaries).toEqual([jpy, usd]);
  });

  it("AC5: absent previous.desiredLocations leaves no derived rows to prune", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredSalaries: [usd] }),
    });
    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredLocations: ["JP"] },
      expectedVersion: 1,
    });
    expect(saved.resume.desiredSalaries).toEqual([usd]);
    expect(saved.resume.desiredLocations).toEqual(["JP"]);
  });

  it("AC6: pruning all rows saves the same document as locationChangeSubmission with empty desiredSalaries", async () => {
    const viaChoke = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["US"], desiredSalaries: [usd] }),
    });
    const pruned = await saveCandidateProfileSections(t.db, {
      personId: viaChoke.personId,
      sections: { desiredLocations: ["JP"] },
      expectedVersion: 1,
    });

    const viaWeb = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["US"], desiredSalaries: [usd] }),
    });
    const webShape = await saveCandidateProfileSections(t.db, {
      personId: viaWeb.personId,
      sections: { desiredLocations: ["JP"], desiredSalaries: [] },
      expectedVersion: 1,
    });

    expect(pruned.resume).toEqual(webShape.resume);
    expect(resolveDesiredSalaryRows(pruned.resume)).toEqual([]);
    const stored = first(await t.db.select().from(persons).where(eq(persons.id, viaChoke.personId)))
      .resume as CandidateProfile;
    expect(stored).toEqual(
      first(await t.db.select().from(persons).where(eq(persons.id, viaWeb.personId))).resume,
    );
  });

  it("AC11: saveCandidateProfile replaces the full document and retains every supplied salary row", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP", "US"], desiredSalaries: [jpy, usd] }),
    });
    const saved = await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ desiredLocations: ["JP"], desiredSalaries: [usd] }),
      expectedVersion: 1,
    });
    expect(saved.resume.desiredSalaries).toEqual([usd]);
    expect(saved.resume.desiredLocations).toEqual(["JP"]);
  });
});

describe("a name removed through the whole-document choke (ADR-0188)", () => {
  it("stores an empty persons.name", async () => {
    // The sections choke refuses dropping a STORED name,
    // so the explicit-erasure pairing is exercised on the whole-document
    // choke, where the document contract keeps basics.name optional.
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics: { label: "nameless" } }),
      expectedVersion: 1,
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.name).toBe("");
  });
});

describe("savePersonName (ADR-0188)", () => {
  it("trims the display name, updates name and resume.basics.name together and advances profile_versions once", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "Old Name", label: "PM" } }),
    });
    const saved = await savePersonName(t.db, { personId, name: " Smith Hana " });
    expect(saved).toEqual({ version: 2, name: "Smith Hana" });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(person.name).toBe("Smith Hana");
    expect(person.resume.basics).toEqual({ name: "Smith Hana", label: "PM" });
    const versions = await t.db
      .select({ version: profileVersions.version })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(versions.map((row) => row.version)).toEqual([1, 2]);
  });

  it("rejects whitespace without writes and missing people with RangeError", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await expect(savePersonName(t.db, { personId, name: " \t " })).rejects.toThrow(RangeError);
    expect((await getCandidateProfile(t.db, personId))?.version).toBe(1);
    await expect(
      savePersonName(t.db, { personId: "11111111-1111-4111-8111-111111111111", name: "Smith" }),
    ).rejects.toThrow(RangeError);
  });
});

describe("all readers use one complete profile after retirement of employer projections", () => {
  const storedResume = () =>
    resume({
      publications: [{ name: "Introduction to distributed systems", provenance: "provided" }],
      currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
    });

  it("single reads return every section without a separate employer reader", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: storedResume() });

    const record = await getCandidateProfile(t.db, personId);
    expect(record?.resume.publications).toEqual(storedResume().publications);
    expect(record?.resume.currentSalary).toEqual(storedResume().currentSalary);
    expect(record?.version).toBe(1);
  });

  it("bulk reads also return every section", async () => {
    const one = await createCandidateProfile(t.db, { resume: storedResume() });
    const two = await createCandidateProfile(t.db, { resume: storedResume() });

    const entries = await getCandidateProfilesByIds(t.db, [one.personId, two.personId]);
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.profile.publications).toEqual(storedResume().publications);
      expect(entry.profile.currentSalary).toEqual(storedResume().currentSalary);
    }
  });
});

describe("getPersonToken", () => {
  it("returns the person's subject_token", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(await getPersonToken(t.db, personId)).toBe(person.subjectToken);
  });

  it("returns null for a nonexistent id", async () => {
    const nonexistent = await getPersonToken(t.db, "11111111-1111-4111-8111-111111111111");
    expect(nonexistent).toBeNull();
  });
});

describe("hasPersonToken", () => {
  it("is true for an existing subject_token", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
    expect(await hasPersonToken(t.db, person.subjectToken)).toBe(true);
  });

  it("is false for a nonexistent token", async () => {
    const nonexistent = await hasPersonToken(t.db, "11111111-1111-4111-8111-111111111111");
    expect(nonexistent).toBe(false);
  });
});

describe("markPersonOnboarded / getPersonOnboardedAt", () => {
  it("getPersonOnboardedAt is null before onboarding, a Date after", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    expect(await getPersonOnboardedAt(t.db, personId)).toBeNull();
    await markPersonOnboarded(t.db, { personId });
    const onboardedAt = await getPersonOnboardedAt(t.db, personId);
    expect(onboardedAt).toBeInstanceOf(Date);
  });

  it("is idempotent — a second call keeps the first-pass timestamp AND does not bump the profile version", async () => {
    const { personId, version } = await createCandidateProfile(t.db, {
      resume: resume(),
    });
    await markPersonOnboarded(t.db, { personId });
    const first = await getPersonOnboardedAt(t.db, personId);
    await markPersonOnboarded(t.db, { personId });
    const second = await getPersonOnboardedAt(t.db, personId);
    expect(second).toEqual(first);
    // SETTING write — never a profile-contract write (no version bump).
    expect(await getCandidateProfile(t.db, personId)).toMatchObject({ version });
  });

  it("an invisible person (nonexistent / non-UUID) refuses with zero writes", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    // Nonexistent + non-UUID both refuse the same way (no existence oracle).
    await expect(
      markPersonOnboarded(t.db, { personId: "11111111-1111-4111-8111-111111111111" }),
    ).rejects.toThrow(RangeError);
    await expect(markPersonOnboarded(t.db, { personId: "not-a-uuid" })).rejects.toThrow(RangeError);
    // The real person stays un-onboarded — the refusals wrote nothing.
    expect(await getPersonOnboardedAt(t.db, personId)).toBeNull();
  });
});

describe("getPersonName", () => {
  it("reads the display name directly — the staff shell's menu identity anchor", async () => {
    const [person] = await t.db
      .insert(persons)
      .values({
        name: "Taro Verify",
        email: "staff-name@example.com",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Verify" } },
      })
      .returning({ id: persons.id });
    if (person === undefined) throw new Error("person insert failed");
    expect(await getPersonName(t.db, person.id)).toBe("Taro Verify");
  });

  it("a missing person and a malformed id both read null — indistinguishable, fail closed", async () => {
    expect(await getPersonName(t.db, "11111111-1111-4111-8111-111111111111")).toBeNull();
    expect(await getPersonName(t.db, "not-a-uuid")).toBeNull();
  });
});

describe("listCandidateProfiles", () => {
  it("returns every person (service-global), updatedAt desc with id tiebreak, profiles parsed", async () => {
    const first_ = await createCandidateProfile(t.db, {
      // openToWork derives from mobility intent rather than storing an independent preference.
      resume: resume({
        basics: { name: "Earlier update" },
        mobility: "open_to_move",
        openToWork: true,
      }),
    });
    const second = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "Later update" } }),
    });

    // Deterministic recency: push each person's updatedAt apart explicitly.
    const older = new Date("2026-01-01T00:00:00Z");
    const newer = new Date("2026-02-01T00:00:00Z");
    await t.db.update(persons).set({ updatedAt: older }).where(eq(persons.id, first_.personId));
    await t.db.update(persons).set({ updatedAt: newer }).where(eq(persons.id, second.personId));

    const entries = await listCandidateProfiles(t.db);
    expect(entries.map((entry) => entry.personId)).toEqual([second.personId, first_.personId]);
    expect(entries.map((entry) => entry.name)).toEqual(["Later update", "Earlier update"]);
    // The parsed canonical profile rides along for the shared facet fold.
    expect(entries[1]?.profile.openToWork).toBe(true);
    // The card identity is the subject_token, never bare PII columns.
    const personRow = first(
      await t.db.select().from(persons).where(eq(persons.id, second.personId)),
    );
    expect(entries[0]?.personToken).toBe(personRow.subjectToken);
  });

  it("breaks an updatedAt tie by id, ascending", async () => {
    const a = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "A" } }),
    });
    const b = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "B" } }),
    });
    const same = new Date("2026-03-01T00:00:00Z");
    await t.db.update(persons).set({ updatedAt: same });

    const entries = await listCandidateProfiles(t.db);
    const expected = [a.personId, b.personId].sort((x, y) => x.localeCompare(y));
    expect(entries.map((entry) => entry.personId)).toEqual(expected);
  });
});

describe("listCandidateProfilesPage", () => {
  /** Seed n persons with strictly descending recency (person 0 = most recent). */
  async function seedRecency(
    n: number,
    overridesAt: (i: number) => Partial<CandidateProfile> = () => ({}),
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) {
      const { personId } = await createCandidateProfile(t.db, {
        resume: resume({
          basics: { name: `person ${i}` },
          ...overridesAt(i),
        }),
      });
      await t.db
        .update(persons)
        .set({ updatedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, n - i)) })
        .where(eq(persons.id, personId));
      ids.push(personId);
    }
    return ids;
  }

  /** Page to exhaustion, returning the concatenated personId sequence. */
  async function walkPages(limit: number, filter?: CandidateProfileListFilter): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listCandidateProfilesPage(t.db, { limit, cursor, filter });
      ids.push(...page.entries.map((entry) => entry.personId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return ids;
  }

  it("first page returns the n most recent in (updatedAt desc, id asc) order with a cursor; the final page has nextCursor null", async () => {
    const ids = await seedRecency(5);

    const page1 = await listCandidateProfilesPage(t.db, { limit: 3 });
    expect(page1.entries.map((entry) => entry.personId)).toEqual(ids.slice(0, 3));
    expect(page1.nextCursor).not.toBeNull();
    // Entries carry the full list shape (parsed profile + token).
    expect(page1.entries[0]?.profile.basics.name).toBe("person 0");
    expect(page1.entries[0]?.personToken).toBeTruthy();

    const page2 = await listCandidateProfilesPage(t.db, {
      limit: 3,
      cursor: page1.nextCursor ?? undefined,
    });
    expect(page2.entries.map((entry) => entry.personId)).toEqual(ids.slice(3));
    expect(page2.nextCursor).toBeNull();

    // An exactly-full final page also terminates (no phantom empty page).
    const exact = await listCandidateProfilesPage(t.db, { limit: 5 });
    expect(exact.entries).toHaveLength(5);
    expect(exact.nextCursor).toBeNull();
  });

  it("cursor walk over identical-updatedAt rows yields exactly the listCandidateProfiles sequence — no duplicates, no skips", async () => {
    await seedRecency(7);
    // Rows 2..4 share one timestamp — the id tiebreak must carry the walk
    // across the tie without skipping or repeating.
    const tied = new Date(Date.UTC(2026, 0, 1, 0, 0, 3, 500));
    const all = await listCandidateProfiles(t.db);
    for (const entry of all.slice(2, 5)) {
      await t.db.update(persons).set({ updatedAt: tied }).where(eq(persons.id, entry.personId));
    }

    const expected = (await listCandidateProfiles(t.db)).map((entry) => entry.personId);
    for (const limit of [1, 2, 3]) {
      const walked = await walkPages(limit);
      expect(walked).toEqual(expected);
      expect(new Set(walked).size).toBe(7);
    }
  });

  it("rows differing only in microseconds are neither skipped nor repeated across a page boundary", async () => {
    const [a, b] = await seedRecency(2);
    // µs-apart timestamps a JS Date cannot represent: the cursor must carry
    // the Postgres text form, or the boundary row is skipped/repeated.
    await t.db
      .update(persons)
      .set({ updatedAt: sql`'2026-04-01 00:00:00.123457+00'::timestamptz` })
      .where(eq(persons.id, a ?? ""));
    await t.db
      .update(persons)
      .set({ updatedAt: sql`'2026-04-01 00:00:00.123456+00'::timestamptz` })
      .where(eq(persons.id, b ?? ""));

    const page1 = await listCandidateProfilesPage(t.db, { limit: 1 });
    expect(page1.entries.map((entry) => entry.personId)).toEqual([a]);
    const page2 = await listCandidateProfilesPage(t.db, {
      limit: 1,
      cursor: page1.nextCursor ?? undefined,
    });
    expect(page2.entries.map((entry) => entry.personId)).toEqual([b]);
  });

  it("the listing is service-global: a cursor replayed under another org's context continues the same walk", async () => {
    const aIds = await seedRecency(3);
    const bCreated = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "B org person" } }),
    });
    // Older than every seeded row, so it lands at the end of the global walk.
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2025, 0, 1)) })
      .where(eq(persons.id, bCreated.personId));

    const aPage = await listCandidateProfilesPage(t.db, { limit: 2 });
    expect(aPage.entries.map((entry) => entry.personId)).toEqual(aIds.slice(0, 2));

    const replayed = await listCandidateProfilesPage(t.db, {
      limit: 10,
      cursor: aPage.nextCursor ?? undefined,
    });
    expect(replayed.entries.map((entry) => entry.personId)).toEqual([aIds[2], bCreated.personId]);
    expect(replayed.nextCursor).toBeNull();
  });

  it("a garbage cursor throws the typed InvalidCursorError — no raw SQL/JSON/Zod error escapes", async () => {
    await seedRecency(1);
    const encode = (value: unknown) =>
      Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const garbage = [
      "***not-base64url***",
      encode("a string"),
      encode({ foo: 1 }),
      encode({ updatedAt: "2026-04-01 00:00:00+00" }), // id missing
      encode({ updatedAt: "not a pg timestamptz text", id: crypto.randomUUID() }),
      encode({ updatedAt: "2026-04-01 00:00:00.123456+00", id: "not-a-uuid" }),
      // Shape-valid but semantically invalid timestamps: these pass the
      // decode regex and must be caught as the Postgres cast refusal.
      encode({ updatedAt: "2026-13-01 00:00:00+00", id: crypto.randomUUID() }),
      encode({ updatedAt: "2026-02-30 00:00:00+00", id: crypto.randomUUID() }),
      encode({ updatedAt: "2026-04-01 25:00:00+00", id: crypto.randomUUID() }),
    ];
    for (const cursor of garbage) {
      await expect(listCandidateProfilesPage(t.db, { limit: 10, cursor })).rejects.toBeInstanceOf(
        InvalidCursorError,
      );
    }
  });

  it("rejects limit 0, -1, 1.5, and 101 with RangeError; accepts 1 and 100", async () => {
    await seedRecency(2);
    for (const limit of [0, -1, 1.5, 101]) {
      await expect(listCandidateProfilesPage(t.db, { limit })).rejects.toBeInstanceOf(RangeError);
    }
    expect((await listCandidateProfilesPage(t.db, { limit: 1 })).entries).toHaveLength(1);
    expect((await listCandidateProfilesPage(t.db, { limit: 100 })).entries).toHaveLength(2);
  });

  it("parses ONLY fetched rows: an invalid-resume row outside page 1 does not break page 1", async () => {
    const ids = await seedRecency(2);
    // Raw-seeded schema-violating resume, older than every valid row: the
    // legacy full scan would throw on it from ANY read.
    await t.db.insert(persons).values({
      name: "Broken row",
      email: null,
      resume: { broken: true } as never,
      updatedAt: new Date(Date.UTC(2020, 0, 1)),
    });

    const page1 = await listCandidateProfilesPage(t.db, { limit: 2 });
    expect(page1.entries.map((entry) => entry.personId)).toEqual(ids);

    // A page that fetches the corrupt row still fails loudly.
    await expect(
      listCandidateProfilesPage(t.db, {
        limit: 2,
        cursor: page1.nextCursor ?? undefined,
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
  });

  it("filter.openToWork returns only strictly matching profiles, across multiple pages", async () => {
    const ids = await seedRecency(6, (i) =>
      // openToWork is true only when derived from qualifying intent.
      i % 2 === 0
        ? { mobility: "open_to_move" as const, openToWork: true }
        : i === 1
          ? { openToWork: false }
          : {},
    );
    const openIds = [ids[0], ids[2], ids[4]];

    const walked = await walkPages(2, { openToWork: true });
    expect(walked).toEqual(openIds);
    // false matches only the explicit false — a profile without the field
    // matches neither (the JS `profile.openToWork === value` semantics).
    expect(await walkPages(2, { openToWork: false })).toEqual([ids[1]]);
  });
});

describe("CandidateProfileListFilter facet predicates", () => {
  /** Seed one choke-point-written person; returns its id. */
  async function seed(overrides: Partial<CandidateProfile>): Promise<string> {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({
        basics: { name: "facet person" },
        ...overrides,
      }),
    });
    return personId;
  }

  /** One max-size page under `filter`, as a sorted id array (order-free set compare). */
  async function idsFor(filter: CandidateProfileListFilter): Promise<string[]> {
    const page = await listCandidateProfilesPage(t.db, { limit: 100, filter });
    expect(page.nextCursor).toBeNull();
    return page.entries.map((entry) => entry.personId).sort();
  }

  it("skills: all-of with normalized exact match (stored side folds in SQL, wanted side in TS); a missing wanted name or a skill-less profile excludes", async () => {
    const both = await seed({
      skills: [
        { name: "TypeScript", provenance: "provided" },
        { name: "graphql", provenance: "provided" },
      ],
    });
    const one = await seed({ skills: [{ name: "tYpEsCrIpT", provenance: "provided" }] });
    await seed({ skills: undefined });

    expect(await idsFor({ skills: ["TYPESCRIPT"] })).toEqual([both, one].sort());
    // all-of: one missing wanted name excludes.
    expect(await idsFor({ skills: ["typescript", "GraphQL"] })).toEqual([both]);
    expect(await idsFor({ skills: ["typescript", "GraphQL", "Rust"] })).toEqual([]);
  });

  it("skills: full-width, whitespace-embedded, and katakana/hiragana spellings match under the shared normalization — still exact, never substring", async () => {
    const wide = await seed({
      skills: [{ name: "Ｔｙｐｅ Ｓｃｒｉｐｔ", provenance: "provided" }],
    });
    const kana = await seed({ skills: [{ name: "パイソン", provenance: "provided" }] });

    expect(await idsFor({ skills: ["typescript"] })).toEqual([wide]);
    expect(await idsFor({ skills: ["TYPE　SCRIPT"] })).toEqual([wide]);
    expect(await idsFor({ skills: ["ぱいそん"] })).toEqual([kana]);
    expect(await idsFor({ skills: ["ﾊﾟｲｿﾝ"] })).toEqual([kana]);
    // Exact term under normalization — a normalized prefix never matches.
    expect(await idsFor({ skills: ["type"] })).toEqual([]);
  });

  it("skills floor: at/above the floor stays, below/unrated/absent fall out, spellings normalize, and any one same-name entry at the floor suffices", async () => {
    const atFloor = await seed({
      skills: [{ name: "Rust", proficiency: { scale: "mw7", level: 4 }, provenance: "provided" }],
    });
    const above = await seed({
      // Full-width spelling with a rated level — the floor compares across
      // the shared normalization like the name itself.
      skills: [
        { name: "Ｒｕｓｔ", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
      ],
    });
    const below = await seed({
      skills: [{ name: "rust", proficiency: { scale: "mw7", level: 3 }, provenance: "provided" }],
    });
    const unrated = await seed({ skills: [{ name: "RUST", provenance: "provided" }] });
    // Insert a legacy row directly. Current validation forbids duplicate normalized skill
    // names.
    const doubled = first(
      await t.db
        .insert(persons)
        .values({
          name: "Normalized duplicate",
          email: null,
          resume: resume({
            basics: { name: "Normalized duplicate" },
            skills: [
              { name: "rust", provenance: "provided" },
              { name: "Rust", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" },
            ],
          }),
        })
        .returning(),
    ).id;
    await seed({ skills: [{ name: "Go", provenance: "provided" }] });

    expect(await idsFor({ skills: [{ name: "rust", minLevel: 4 }] })).toEqual(
      [atFloor, above, doubled].sort(),
    );
    expect(await idsFor({ skills: [{ name: "rust", minLevel: 6 }] })).toEqual([above]);
    // The same names WITHOUT a floor keep the plain presence semantics.
    expect(await idsFor({ skills: ["rust"] })).toEqual(
      [atFloor, above, below, unrated, doubled].sort(),
    );
  });

  it("skills floor: mixed plain and floored entries AND-compose in one axis", async () => {
    const both = await seed({
      skills: [
        { name: "TypeScript", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" },
        { name: "GraphQL", provenance: "provided" },
      ],
    });
    await seed({
      // GraphQL present but the floored TypeScript sits below the floor.
      skills: [
        { name: "typescript", proficiency: { scale: "mw7", level: 2 }, provenance: "provided" },
        { name: "graphql", provenance: "provided" },
      ],
    });
    await seed({
      // Floor satisfied but the plain name is absent.
      skills: [
        { name: "TypeScript", proficiency: { scale: "mw7", level: 7 }, provenance: "provided" },
      ],
    });

    expect(await idsFor({ skills: ["graphql", { name: "typescript", minLevel: 4 }] })).toEqual([
      both,
    ]);
  });

  it("occupations: any-of over occupation numbers — absent, empty, and an unlisted number exclude (fail closed); the conditions-surface predicate is the same function", async () => {
    const backend = "00000000-0000-4000-8000-0000000000b1";
    const frontend = "00000000-0000-4000-8000-0000000000f1";
    const other = "00000000-0000-4000-8000-0000000000e1";
    const ghost = "00000000-0000-4000-8000-000000000099";
    const hit = await seed({
      desiredOccupations: [
        { id: backend, name: "Backend developer" },
        { id: other, name: "Anything" },
      ],
    });
    await seed({ desiredOccupations: [{ id: frontend, name: "Frontend" }] });
    // The backend's display name under another number: the name never participates.
    await seed({ desiredOccupations: [{ id: other, name: "Backend developer" }] });
    await seed({ desiredOccupations: [] });
    await seed({});

    expect(await idsFor({ occupations: [backend] })).toEqual([hit]);
    expect(await idsFor({ occupations: [backend, ghost] })).toEqual([hit]);
    expect(await idsFor({ occupations: [ghost] })).toEqual([]);
  });

  it("officeFrequency: range intersection with absent = match — the conditions-surface polarity, boundaries inclusive", async () => {
    const hybrid = await seed({
      desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" },
    });
    const remote = await seed({
      desiredOfficeFrequency: { min: "remote_only", max: "remote_only" },
    });
    const noPreference = await seed({});

    // Intersects hybrid at the boundary level and always keeps no-preference.
    expect(
      await idsFor({ officeFrequency: { min: "office_3_4_days", max: "office_daily" } }),
    ).toEqual([hybrid, noPreference].sort());
    expect(await idsFor({ officeFrequency: { min: "remote_only", max: "remote_only" } })).toEqual(
      [remote, noPreference].sort(),
    );
    expect(
      await idsFor({ officeFrequency: { min: "office_daily_remote_ok", max: "office_daily" } }),
    ).toEqual([noPreference]);
  });

  it("desiredSalaries: per-currency overlap over the rows — no row in the currency = no condition, conjunction across rows", async () => {
    const jpyAndUsd = await seed({
      desiredSalaries: [
        { currency: "JPY", min: 600, max: 800, unit: "YEAR" },
        { currency: "USD", min: 150, unit: "YEAR" },
      ],
    });
    const jpyOnly = await seed({ desiredSalaries: [{ currency: "JPY", min: 700, unit: "YEAR" }] });
    const boundary = await seed({ desiredSalaries: [{ currency: "JPY", min: 600, unit: "YEAR" }] });
    // The EMPTY list is a stored spelling of "no salary condition".
    const emptiedRows = await seed({ desiredSalaries: [] });
    const nothing = await seed({});
    const everyone = [jpyAndUsd, jpyOnly, boundary, emptiedRows, nothing].sort();

    // JPY rows [600,800] / [700,700] / [600,600] all overlap [600, ∞); [] and
    // absent have no JPY row = no condition.
    expect(await idsFor({ desiredSalaries: [{ currency: "JPY", min: 600 }] })).toEqual(everyone);
    // A ceiling below every JPY row keeps only the row-less profiles.
    expect(await idsFor({ desiredSalaries: [{ currency: "JPY", max: 599 }] })).toEqual(
      [emptiedRows, nothing].sort(),
    );
    // Other-currency row: only the USD-holding profile can fail it.
    expect(await idsFor({ desiredSalaries: [{ currency: "USD", max: 149 }] })).toEqual(
      [jpyOnly, boundary, emptiedRows, nothing].sort(),
    );
    // Conjunction: a passing JPY row AND a failing USD row exclude the row profile.
    expect(
      await idsFor({
        desiredSalaries: [
          { currency: "JPY", min: 600 },
          { currency: "USD", max: 149 },
        ],
      }),
    ).toEqual([jpyOnly, boundary, emptiedRows, nothing].sort());
    // Boundary: a floor of 601 drops the [600,600] row but keeps [600,800].
    expect(await idsFor({ desiredSalaries: [{ currency: "JPY", min: 601 }] })).toEqual(
      [jpyAndUsd, jpyOnly, emptiedRows, nothing].sort(),
    );
  });

  it("mobility: any-of gated fail-closed on openToWork — false/absent openToWork and absent mobility exclude", async () => {
    const open = await seed({ openToWork: true, mobility: "actively_looking" });
    // Gate-closed states paired with intent that would derive openToWork are unwritable through the choke
    // points. Seed them raw to prove the SQL gate remains fail-closed for legacy or corrupt rows.
    await t.db.insert(persons).values([
      {
        name: "Explicit false row",
        email: null,
        resume: resume({
          basics: { name: "Explicit false row" },
          openToWork: false,
          mobility: "actively_looking",
        }),
      },
      {
        name: "Missing gate row",
        email: null,
        resume: resume({ basics: { name: "Missing gate row" }, mobility: "actively_looking" }),
      },
    ]);
    await seed({ openToWork: true }); // mobility absent → no match

    expect(await idsFor({ mobility: ["open_to_move", "actively_looking"] })).toEqual([open]);
  });

  it("desiredLocation: any-overlap matches; disjoint sets and an absent desiredLocations exclude (fail closed)", async () => {
    const kanto = await seed({ desiredLocations: ["JP-13", "JP-14"] });
    await seed({ desiredLocations: ["JP-27"] });
    await seed({});

    expect(await idsFor({ desiredLocation: ["JP-13", "JP-01"] })).toEqual([kanto]);
    expect(await idsFor({ desiredLocation: ["JP-01"] })).toEqual([]);
  });

  it("predicates AND-compose (with and without openToWork) and a filtered cursor walk yields no duplicates and no skips across id-tiebreak rows", async () => {
    const matching: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      matching.push(
        await seed({
          skills: [{ name: "TypeScript", provenance: "provided" }],
          openToWork: true,
          mobility: "actively_looking",
          desiredLocations: ["JP-13"],
        }),
      );
    }
    // Near-misses, one per axis.
    await seed({
      skills: undefined,
      openToWork: true,
      mobility: "actively_looking",
      desiredLocations: ["JP-13"],
    }); // no skills
    // Gate closed: this is unwritable through the chokes, so seed a raw legacy row.
    await t.db.insert(persons).values({
      name: "gate closed",
      email: null,
      resume: resume({
        basics: { name: "gate closed" },
        skills: [{ name: "TypeScript", provenance: "provided" }],
        openToWork: false,
        mobility: "actively_looking",
        desiredLocations: ["JP-13"],
      }),
    });
    await seed({
      skills: [{ name: "TypeScript", provenance: "provided" }],
      openToWork: true,
      mobility: "actively_looking",
      desiredLocations: ["JP-27"],
    }); // disjoint location
    // All matching rows share ONE timestamp — the walk must cross the
    // id-tiebreak boundary without skipping or repeating.
    const tied = new Date(Date.UTC(2026, 3, 1));
    for (const id of matching) {
      await t.db.update(persons).set({ updatedAt: tied }).where(eq(persons.id, id));
    }

    const filter: CandidateProfileListFilter = {
      skills: ["typescript"],
      mobility: ["actively_looking"],
      desiredLocation: ["JP-13", "JP-01"],
    };
    expect(await idsFor(filter)).toEqual([...matching].sort());
    expect(await idsFor({ ...filter, openToWork: true })).toEqual([...matching].sort());
    expect(await idsFor({ ...filter, openToWork: false })).toEqual([]);

    const walked: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listCandidateProfilesPage(t.db, { limit: 1, cursor, filter });
      walked.push(...page.entries.map((entry) => entry.personId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect([...walked].sort()).toEqual([...matching].sort());
    expect(new Set(walked).size).toBe(matching.length);
  });

  it("desiredOccupationsContainAny ≡ desiredOccupationsWithinFacet over seeded rows — listed / other / mixed / [] / absent", async () => {
    // The SQL≡SQL pin in candidate-profile.test.ts says the facet and the conditions surface
    // share one predicate; this one says the TS mirror the facet fold reads
    // (`desiredOccupationsWithinFacet`) admits the SAME persons as that predicate over real
    // rows, polarity included: `[]` and absent are OUT on both
    // sides (fail closed on the low side), a mixed list passes through its listed number.
    const LISTED = "00000000-0000-4000-8000-0000000000b1";
    const OTHER = "00000000-0000-4000-8000-0000000000b2";
    const corpus: { label: string; profile: CandidateProfile }[] = [
      {
        label: "listed",
        profile: resume({ desiredOccupations: [{ id: LISTED, name: "Listed" }] }),
      },
      { label: "other", profile: resume({ desiredOccupations: [{ id: OTHER, name: "Other" }] }) },
      {
        label: "mixed",
        profile: resume({
          desiredOccupations: [
            { id: OTHER, name: "Other" },
            { id: LISTED, name: "Listed" },
          ],
        }),
      },
      { label: "empty", profile: resume({ desiredOccupations: [] }) },
      { label: "absent", profile: resume() },
    ];
    const seeded = new Map<string, (typeof corpus)[number]>();
    for (const entry of corpus) {
      const row = first(
        await t.db
          .insert(persons)
          .values({ name: entry.label, email: null, resume: entry.profile })
          .returning({ id: persons.id }),
      );
      seeded.set(row.id, entry);
    }
    const condition = desiredOccupationsContainAny([LISTED]);
    if (condition === undefined) throw new Error("a non-empty id list yields a predicate");
    const sqlIds = (await t.db.select({ id: persons.id }).from(persons).where(condition)).map(
      (row) => row.id,
    );
    const tsIds = [...seeded.entries()]
      .filter(([, entry]) =>
        desiredOccupationsWithinFacet(entry.profile.desiredOccupations, [LISTED]),
      )
      .map(([id]) => id);
    expect(sqlIds.sort()).toEqual(tsIds.sort());
    expect(sqlIds.map((id) => seeded.get(id)?.label).sort()).toEqual(["listed", "mixed"]);
  });

  it("mw_normalized_skill_names is TOTAL: missing key, non-array, and non-object/name-less elements yield '{}' — and a skills query over the raw rows succeeds", async () => {
    const cases: Array<{ doc: unknown; expected: string[] }> = [
      { doc: { broken: true }, expected: [] }, // skills key missing
      { doc: { skills: "not an array" }, expected: [] }, // non-array
      { doc: { skills: [123, { noName: 1 }, null] }, expected: [] }, // name-less elements
      { doc: { skills: [{ name: "COBOL" }, 42] }, expected: ["cobol"] }, // mixed
      // Corrupt LEVEL shapes on a valid name: the floor residual's CASE
      // guard must make the ::numeric cast unreachable, never error, and
      // never match — probed by the floored query below (these rows pass
      // the name prune, so the residual really runs over them).
      {
        doc: { skills: [{ name: "COBOL", proficiency: { level: "expert" } }] },
        expected: ["cobol"],
      },
      { doc: { skills: [{ name: "COBOL", proficiency: "high" }] }, expected: ["cobol"] },
    ];
    for (const { doc, expected } of cases) {
      const result = await t.db.execute(
        sql`SELECT mw_normalized_skill_names(${JSON.stringify(doc)}::jsonb) AS names`,
      );
      expect((result.rows[0] as { names: string[] }).names).toEqual(expected);
    }

    // The scalar itself: NFKC + lower + whitespace strip + katakana→hiragana
    // — the exact fold order of the TS twin.
    const folded = await t.db.execute(
      sql`SELECT mw_normalize_skill_term('Ｔｙｐｅ Ｓｃｒｉｐｔ') AS wide, mw_normalize_skill_term(${"ﾊﾟｲｿﾝ"}) AS narrow, mw_normalize_skill_term('パイソン') AS kata`,
    );
    expect(folded.rows[0]).toEqual({ wide: "typescript", narrow: "ぱいそん", kata: "ぱいそん" });

    // Raw-seed the corrupt shapes as real rows: a skills-facet query neither
    // errors on them nor matches them. Inserting them also exercises the GIN
    // expression index against malformed source data.
    for (const { doc } of cases) {
      await t.db.insert(persons).values({
        name: "raw row",
        email: null,
        resume: doc as never,
        updatedAt: new Date(Date.UTC(2020, 0, 1)),
      });
    }
    const valid = await seed({ skills: [{ name: "TypeScript", provenance: "provided" }] });
    expect(await idsFor({ skills: ["typescript"] })).toEqual([valid]);

    // The FLOORED twin over the same raw rows: the corrupt-level COBOL rows
    // survive the name prune, so the residual provably runs over them —
    // no error, no match; only a schema-valid at-floor row matches.
    const ratedCobol = await seed({
      skills: [{ name: "cobol", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" }],
    });
    expect(await idsFor({ skills: [{ name: "COBOL", minLevel: 3 }] })).toEqual([ratedCobol]);
  });
});

describe("exclusion predicates", () => {
  /** Seed one choke-point-written person; returns its id. */
  async function seed(overrides: Partial<CandidateProfile> = {}): Promise<string> {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({
        basics: { name: "exclusion person" },
        ...overrides,
      }),
    });
    return personId;
  }

  /** Attach an org membership to an existing person (the invitation shape). */
  async function makeMember(personId: string): Promise<void> {
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId, role: "member" });
  }

  /** One max-size page under `filter`, as a sorted id array (order-free set compare). */
  async function idsFor(filter: CandidateProfileListFilter): Promise<string[]> {
    const page = await listCandidateProfilesPage(t.db, { limit: 100, filter });
    expect(page.nextCursor).toBeNull();
    return page.entries.map((entry) => entry.personId).sort();
  }

  it("excludeClosedOrgMembers: closed member omitted, openToWork member kept, non-members untouched whatever their openToWork; count agrees with the page", async () => {
    const closedMember = await seed(); // openToWork absent = closed
    await makeMember(closedMember);
    const explicitlyClosedMember = await seed({ openToWork: false });
    await makeMember(explicitlyClosedMember);
    // openToWork is true only when derived from qualifying intent.
    const openMember = await seed({ mobility: "open_to_move", openToWork: true });
    await makeMember(openMember);
    const closedCandidate = await seed(); // no membership — never affected
    const openCandidate = await seed({ mobility: "open_to_move", openToWork: true });

    const expected = [openMember, closedCandidate, openCandidate].sort();
    expect(await idsFor({ excludeClosedOrgMembers: true })).toEqual(expected);
    // The aggregate shares the same predicate translation.
    expect(await countCandidateProfiles(t.db, { excludeClosedOrgMembers: true })).toBe(3);
    // false behaves like absent — no predicate, all five rows.
    expect(await idsFor({ excludeClosedOrgMembers: false })).toHaveLength(5);
    expect(await idsFor({})).toHaveLength(5);
  });

  it("excludePersonId omits exactly that row in the page AND the count; a non-UUID refuses with RangeError before any query", async () => {
    const viewer = await seed();
    const other = await seed();

    expect(await idsFor({ excludePersonId: viewer })).toEqual([other]);
    expect(await countCandidateProfiles(t.db, { excludePersonId: viewer })).toBe(1);

    expect(() => candidateProfileFilterConditions({ excludePersonId: "not-a-uuid" })).toThrow(
      RangeError,
    );
    await expect(
      listCandidateProfilesPage(t.db, {
        limit: 10,
        filter: { excludePersonId: "not-a-uuid" },
      }),
    ).rejects.toBeInstanceOf(RangeError);
  });

  it("exclusions AND-compose with each other and the facet predicates", async () => {
    const viewer = await seed({ skills: [{ name: "TypeScript", provenance: "provided" }] });
    const openMember = await seed({
      mobility: "open_to_move", // openToWork derives from this qualifying intent.
      openToWork: true,
      skills: [{ name: "TypeScript", provenance: "provided" }],
    });
    await makeMember(openMember);
    const closedMember = await seed({ skills: [{ name: "TypeScript", provenance: "provided" }] });
    await makeMember(closedMember);
    const candidate = await seed({ skills: [{ name: "TypeScript", provenance: "provided" }] });
    await seed({ skills: [{ name: "Rust", provenance: "provided" }] }); // facet near-miss

    const filter: CandidateProfileListFilter = {
      skills: ["typescript"],
      excludePersonId: viewer,
      excludeClosedOrgMembers: true,
    };
    expect(await idsFor(filter)).toEqual([openMember, candidate].sort());
    expect(await countCandidateProfiles(t.db, filter)).toBe(2);
  });
});

describe("countCandidateProfiles", () => {
  /** Seed one choke-point-written person; returns its id. */
  async function seed(overrides: Partial<CandidateProfile> = {}): Promise<string> {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({
        basics: { name: "count person" },
        ...overrides,
      }),
    });
    return personId;
  }

  it("returns the seeded match total, unfiltered and filtered", async () => {
    await seed({ skills: [{ name: "TypeScript", provenance: "provided" }] });
    await seed({ skills: [{ name: "tYpEsCrIpT", provenance: "provided" }] });
    await seed({ skills: [{ name: "Rust", provenance: "provided" }] });

    expect(await countCandidateProfiles(t.db)).toBe(3);
    // Case-insensitive exact skill match — the shared predicate semantics.
    expect(await countCandidateProfiles(t.db, { skills: ["TYPESCRIPT"] })).toBe(2);
    expect(await countCandidateProfiles(t.db, { skills: ["Go"] })).toBe(0);
  });

  it("agrees with listCandidateProfilesPage under the same filter: count ≥ one page's entries and equals the exhaustive walk", async () => {
    const filter: CandidateProfileListFilter = { skills: ["typescript"] };
    for (let i = 0; i < 4; i += 1) {
      await seed({ skills: [{ name: "TypeScript", provenance: "provided" }] });
    }
    await seed({ skills: [{ name: "Rust", provenance: "provided" }] });

    const count = await countCandidateProfiles(t.db, filter);
    const page = await listCandidateProfilesPage(t.db, { limit: 2, filter });
    expect(count).toBeGreaterThanOrEqual(page.entries.length);

    let walked = 0;
    let cursor: string | undefined;
    do {
      const walkedPage = await listCandidateProfilesPage(t.db, {
        limit: 2,
        cursor,
        filter,
      });
      walked += walkedPage.entries.length;
      cursor = walkedPage.nextCursor ?? undefined;
    } while (cursor !== undefined);
    expect(count).toBe(walked);
    expect(count).toBe(4);
  });

  it("mobility carries the ADR-0084 fail-closed gate: an openToWork=false or gate-less profile is never counted", async () => {
    await seed({ openToWork: true, mobility: "actively_looking" });
    // These gate-closed rows are unwritable through the choke points; raw legacy fixtures prove that the SQL
    // gate still fails closed.
    await t.db.insert(persons).values([
      {
        name: "Explicit false row",
        email: null,
        resume: resume({
          basics: { name: "Explicit false row" },
          openToWork: false,
          mobility: "actively_looking",
        }),
      },
      {
        name: "Missing gate row",
        email: null,
        resume: resume({ basics: { name: "Missing gate row" }, mobility: "actively_looking" }),
      },
    ]);

    expect(await countCandidateProfiles(t.db, { mobility: ["actively_looking"] })).toBe(1);
  });

  it("counts every person in the service (persons are service-global)", async () => {
    await seed();
    await seed();
    await createCandidateProfile(t.db, { resume: resume({ basics: { name: "third person" } }) });

    expect(await countCandidateProfiles(t.db)).toBe(3);
  });
});

describe("getCandidateProfilesByIds", () => {
  it("returns exactly the requested ids in (updatedAt desc, id asc) order; unknown ids are silently omitted; another org's person resolves alike", async () => {
    const a = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "A" } }),
    });
    const b = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "B" } }),
    });
    const c = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "C" } }),
    });
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2026, 1, 1)) })
      .where(eq(persons.id, b.personId));
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2026, 0, 1)) })
      .where(eq(persons.id, a.personId));
    await t.db.insert(organizations).values({ name: "organization B" });
    const foreign = await createCandidateProfile(t.db, { resume: resume() });
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2025, 0, 1)) })
      .where(eq(persons.id, foreign.personId));

    const entries = await getCandidateProfilesByIds(t.db, [
      a.personId,
      b.personId,
      foreign.personId, // persons are service-global → included
      "11111111-1111-4111-8111-111111111111", // unknown → omitted
    ]);
    // b is more recent than a, which is more recent than foreign; c was never requested.
    expect(entries.map((entry) => entry.personId)).toEqual([
      b.personId,
      a.personId,
      foreign.personId,
    ]);
    expect(entries.map((entry) => entry.personId)).not.toContain(c.personId);
    expect(entries[0]?.profile.basics.name).toBe("B");
    expect(entries[0]?.personToken).toBeTruthy();
  });

  it("returns [] for [] without error", async () => {
    expect(await getCandidateProfilesByIds(t.db, [])).toEqual([]);
  });

  it("rejects more than the id cap with RangeError; exactly the cap is accepted", async () => {
    const ids = Array.from({ length: CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(getCandidateProfilesByIds(t.db, ids)).rejects.toBeInstanceOf(RangeError);
    expect(await getCandidateProfilesByIds(t.db, ids.slice(0, 500))).toEqual([]);
  });

  it("throws ZodError when it fetches an invalid resume", async () => {
    const broken = first(
      await t.db
        .insert(persons)
        .values({ name: "Broken row", email: null, resume: { broken: true } as never })
        .returning(),
    );
    await expect(getCandidateProfilesByIds(t.db, [broken.id])).rejects.toMatchObject({
      name: "ZodError",
    });
  });
});

describe("getPersonTokensByIds", () => {
  const tokenOf = async (personId: string) =>
    first(
      await t.db
        .select({ token: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId)),
    ).token;

  it("maps requested ids to subject_tokens; unknown ids are silently omitted", async () => {
    const a = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "A" } }),
    });
    const b = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "B" } }),
    });
    const foreign = await createCandidateProfile(t.db, { resume: resume() });

    const tokens = await getPersonTokensByIds(t.db, [
      a.personId,
      b.personId,
      foreign.personId, // persons are service-global → included
      "11111111-1111-4111-8111-111111111111", // unknown → omitted
    ]);

    expect(tokens).toEqual(
      new Map([
        [a.personId, await tokenOf(a.personId)],
        [b.personId, await tokenOf(b.personId)],
        [foreign.personId, await tokenOf(foreign.personId)],
      ]),
    );
  });

  it("returns an empty map for [] without touching the database", async () => {
    expect(await getPersonTokensByIds(t.db, [])).toEqual(new Map());
  });

  it("rejects more than the id cap with RangeError; exactly the cap is accepted", async () => {
    const ids = Array.from({ length: CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(getPersonTokensByIds(t.db, ids)).rejects.toBeInstanceOf(RangeError);
    expect(
      await getPersonTokensByIds(t.db, ids.slice(0, CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS)),
    ).toEqual(new Map());
  });
});

describe("getCandidateProfilesByTokens", () => {
  const tokenOf = async (personId: string) =>
    first(
      await t.db
        .select({ token: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId)),
    ).token;

  it("returns exactly the requested tokens in (updatedAt desc, id asc) order; unknown tokens are silently omitted; another org's person resolves alike", async () => {
    const a = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "A" } }),
    });
    const b = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "B" } }),
    });
    const c = await createCandidateProfile(t.db, {
      resume: resume({ basics: { name: "C" } }),
    });
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2026, 1, 1)) })
      .where(eq(persons.id, b.personId));
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2026, 0, 1)) })
      .where(eq(persons.id, a.personId));
    await t.db.insert(organizations).values({ name: "organization B" });
    const foreign = await createCandidateProfile(t.db, { resume: resume() });
    await t.db
      .update(persons)
      .set({ updatedAt: new Date(Date.UTC(2025, 0, 1)) })
      .where(eq(persons.id, foreign.personId));

    const entries = await getCandidateProfilesByTokens(t.db, [
      await tokenOf(a.personId),
      await tokenOf(b.personId),
      await tokenOf(foreign.personId), // persons are service-global → included
      crypto.randomUUID(), // unknown → omitted
    ]);
    // b is more recent than a, which is more recent than foreign; c was never requested.
    expect(entries.map((entry) => entry.personId)).toEqual([
      b.personId,
      a.personId,
      foreign.personId,
    ]);
    expect(entries.map((entry) => entry.personId)).not.toContain(c.personId);
    expect(entries[0]?.profile.basics.name).toBe("B");
    expect(entries[0]?.personToken).toBe(await tokenOf(b.personId));
  });

  it("returns [] for [] without touching the DB", async () => {
    // A poisoned db proves the empty fast path never opens a connection.
    expect(await getCandidateProfilesByTokens(null as never, [])).toEqual([]);
  });

  it("rejects more than the token cap with RangeError; exactly the cap is accepted", async () => {
    const tokens = Array.from({ length: CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(getCandidateProfilesByTokens(t.db, tokens)).rejects.toBeInstanceOf(RangeError);
    expect(
      await getCandidateProfilesByTokens(
        t.db,
        tokens.slice(0, CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS),
      ),
    ).toEqual([]);
  });

  it("throws ZodError when it fetches an invalid resume", async () => {
    const broken = first(
      await t.db
        .insert(persons)
        .values({ name: "Broken row", email: null, resume: { broken: true } as never })
        .returning(),
    );
    await expect(getCandidateProfilesByTokens(t.db, [broken.subjectToken])).rejects.toMatchObject({
      name: "ZodError",
    });
  });
});

describe("candidate-profile pagination index", () => {
  it("creates persons_updated_at_id_idx on (updated_at DESC, id)", async () => {
    const result = await t.db.execute(
      sql`SELECT indexdef FROM pg_indexes WHERE indexname = 'persons_updated_at_id_idx'`,
    );
    const [row] = result.rows as Array<{ indexdef: string }>;
    expect(row?.indexdef).toContain(
      "ON public.persons USING btree (updated_at DESC NULLS LAST, id)",
    );
  });
});

// Pool rules and job fit counts rely on these same indexed filters.
describe("planner proof for each single-facet index", () => {
  /** Single-quoted SQL literal (probe arguments are test-controlled). */
  function toLiteral(value: unknown): string {
    if (typeof value === "number") return String(value);
    const raw = Array.isArray(value)
      ? `{${value.map((element) => `"${String(element)}"`).join(",")}}`
      : String(value);
    return `'${raw.replaceAll("'", "''")}'`;
  }

  /**
   * EXPLAIN a single-facet probe whose WHERE fragment comes from the same
   * code path the page query uses ({@link candidateProfileFilterConditions}).
   * EXPLAIN is a utility statement and cannot carry bind parameters, so the
   * probe is PREPAREd and EXPLAIN EXECUTEd with literal arguments inside one
   * transaction (an early EXECUTE plans with the actual values — the custom
   * plan, i.e. the production planning shape). `enable_seqscan = off` makes
   * "no usable index" show up as a disabled Seq Scan instead of a plausible
   * plan, so the index-name assertion cannot pass vacuously.
   */
  async function explainProbe(filter: CandidateProfileListFilter): Promise<string> {
    const conditions = candidateProfileFilterConditions(filter);
    expect(conditions).toHaveLength(1);
    return await t.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const probe = tx.select({ id: persons.id }).from(persons).where(conditions[0]);
      const { sql: text, params } = probe.toSQL();
      await tx.execute(sql.raw(`PREPARE test_planner_probe AS ${text}`));
      const result = await tx.execute(
        sql.raw(`EXPLAIN EXECUTE test_planner_probe(${params.map(toLiteral).join(", ")})`),
      );
      await tx.execute(sql.raw("DEALLOCATE test_planner_probe"));
      return (result.rows as Array<{ "QUERY PLAN": string }>)
        .map((row) => row["QUERY PLAN"])
        .join("\n");
    });
  }

  it("skills @> probe scans persons_skill_names_idx (GIN)", async () => {
    const plan = await explainProbe({ skills: ["typescript", "rust"] });
    expect(plan).toContain("persons_skill_names_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("a floored skills entry keeps the GIN name prune (the EXISTS floor is a residual filter, still one fragment)", async () => {
    const plan = await explainProbe({
      skills: ["typescript", { name: "rust", minLevel: 4 }],
    });
    expect(plan).toContain("persons_skill_names_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("desiredLocation ?| probe scans persons_desired_locations_idx (GIN)", async () => {
    const plan = await explainProbe({ desiredLocation: ["JP-13", "JP-01"] });
    expect(plan).toContain("persons_desired_locations_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("mobility any-of probe scans persons_mobility_open_idx (partial btree — the constant gate proves the predicate)", async () => {
    const plan = await explainProbe({ mobility: ["open_to_move", "actively_looking"] });
    expect(plan).toContain("persons_mobility_open_idx");
    expect(plan).not.toContain("Seq Scan");
  });

  it("occupations @> probe scans persons_desired_occupations_idx (GIN)", async () => {
    const plan = await explainProbe({ occupations: ["00000000-0000-4000-8000-0000000000b1"] });
    expect(plan).toContain("persons_desired_occupations_idx");
    expect(plan).not.toContain("Seq Scan");
  });
});

describe("normalized email after an upgrade", () => {
  it("preserves normalized and null addresses on repeat", async () => {
    const mixed = first(
      await t.db
        .insert(persons)
        .values({ name: "Legacy Mixed", email: "foo@bar.com", resume: resume() })
        .returning(),
    );
    const lower = first(
      await t.db
        .insert(persons)
        .values({ name: "Already Lower", email: "ok@example.com", resume: resume() })
        .returning(),
    );
    const noEmail = first(
      await t.db
        .insert(persons)
        .values({ name: "No Email", email: null, resume: resume() })
        .returning(),
    );

    await repeatUpgrade(t);

    const emailOf = async (id: string) =>
      first(await t.db.select({ email: persons.email }).from(persons).where(eq(persons.id, id)))
        .email;
    expect(await emailOf(mixed.id)).toBe("foo@bar.com");
    expect(await emailOf(lower.id)).toBe("ok@example.com");
    expect(await emailOf(noEmail.id)).toBeNull();

    await repeatUpgrade(t);
    expect(await emailOf(mixed.id)).toBe("foo@bar.com");
  });
});

describe("same-transaction job enqueueing", () => {
  /** Queued job rows (task + ids-only payload) for one person, insertion-ordered. */
  async function queuedJobs(
    personId: string,
  ): Promise<Array<{ task: string; payload: Record<string, unknown> }>> {
    // graphile-worker 0.17: the observability view carries the task
    // identifier; payloads live in the private table it fronts. The schema
    // pre-exists in every test database from the harness template, so this
    // whole file passing WITHOUT any worker having run is the bootstrap
    // proof for a fresh database.
    const result = await t.db.execute(
      sql`SELECT j.task_identifier AS task, p.payload
          FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          ORDER BY p.id`,
    );
    return (result.rows as Array<{ task: string; payload: Record<string, unknown> }>).filter(
      (row) => row.payload.personId === personId,
    );
  }

  it("a committed create/save enqueues exactly one reindex job, ids-only, atomically — the retired rule task never rides (ADR-0141)", async () => {
    const created = await createCandidateProfile(t.db, { resume: resume() });
    const payload = { personId: created.personId };
    expect(await queuedJobs(created.personId)).toEqual([{ task: "rag:reindex_person", payload }]);

    await saveCandidateProfile(t.db, {
      personId: created.personId,
      resume: resume({ basics: { name: "Smith Hana" } }),
      expectedVersion: 1,
    });
    // The save also rides the person-cycle wake (its own AC suite below).
    expect(await queuedJobs(created.personId)).toEqual([
      { task: "rag:reindex_person", payload },
      { task: "rag:reindex_person", payload },
      { task: "agent:person_cycle", payload },
    ]);
  });

  it("a rolled-back save (version conflict) leaves ZERO new job rows", async () => {
    const created = await createCandidateProfile(t.db, { resume: resume() });
    const before = (await queuedJobs(created.personId)).length;

    await expect(
      saveCandidateProfile(t.db, {
        personId: created.personId,
        resume: resume(),
        expectedVersion: 99, // stale
      }),
    ).rejects.toThrow(ProfileVersionConflictError);

    expect((await queuedJobs(created.personId)).length).toBe(before);
  });

  it("fail-closed: with graphile_worker.add_job unavailable, the save rejects AND nothing persists", async () => {
    // A throwaway database so dropping the queue schema poisons nothing else.
    const iso = await createTestDb();
    try {
      await iso.db.execute(sql`DROP SCHEMA graphile_worker CASCADE`);
      await iso.db.insert(organizations).values({ name: "iso organization" });

      await expect(createCandidateProfile(iso.db, { resume: resume() })).rejects.toThrow();

      // The enqueue failure rolled the WHOLE write back: no person, no version.
      expect(await iso.db.select().from(persons)).toHaveLength(0);
      expect(await iso.db.select().from(profileVersions)).toHaveLength(0);
    } finally {
      await iso.drop();
    }
  });
});

describe("person-cycle enqueueing on the person's own events", () => {
  /** Pending `agent:person_cycle` rows for one person — task/payload/key straight off the queue. */
  async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return result.rows;
  }

  /** All queued task identifiers for one person, insertion-ordered. */
  async function queuedTasks(personId: string): Promise<string[]> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE j.payload->>'personId' = ${personId}
          ORDER BY j.id`,
    );
    return (result.rows as Array<{ task: string }>).map((row) => row.task);
  }

  it("AC1: an ordinary edit enqueues exactly one keyed ids-only cycle row, beside the reindex", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics: { name: "Hana Yamada" } }),
      expectedVersion: 1,
    });
    expect(await pendingCycleRows(personId)).toEqual([
      { task: PERSON_CYCLE_TASK, payload: { personId }, key: personCycleJobKey(personId) },
    ]);
    expect(await queuedTasks(personId)).toEqual([
      "rag:reindex_person",
      "rag:reindex_person",
      PERSON_CYCLE_TASK,
    ]);
  });

  it("AC2: saveIntent raising mobility off→on rides the funnel and enqueues a cycle", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveIntent(t.db, {
      personId,
      expectedVersion: 1,
      intent: { mobility: "actively_looking" },
    });
    expect(await pendingCycleRows(personId)).toHaveLength(1);
  });

  it("AC3: a pure intent downgrade (mobility on→off, nothing else) enqueues NO cycle — the reindex still rides", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ mobility: "actively_looking" }),
    });
    await saveIntent(t.db, {
      personId,
      expectedVersion: 1,
      intent: { mobility: "not_looking" },
    });
    expect(await pendingCycleRows(personId)).toHaveLength(0);
    expect(await queuedTasks(personId)).toEqual(["rag:reindex_person", "rag:reindex_person"]);
  });

  it("AC4: a downgrade sharing one write with a conditions change IS an event — only the pure downgrade is excluded", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ mobility: "open_to_move" }),
    });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ mobility: "not_looking", desiredEmploymentTypes: ["CONTRACTOR"] }),
      expectedVersion: 1,
    });
    expect(await pendingCycleRows(personId)).toHaveLength(1);
  });

  it("AC5: createCandidateProfile enqueues no cycle — activation belongs to the onboarding flip", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    expect(await pendingCycleRows(personId)).toHaveLength(0);
    expect(await queuedTasks(personId)).toEqual(["rag:reindex_person"]);
  });

  it("AC6: the first onboarding flip enqueues one cycle; the idempotent re-call enqueues none", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await markPersonOnboarded(t.db, { personId });
    expect(await pendingCycleRows(personId)).toEqual([
      { task: PERSON_CYCLE_TASK, payload: { personId }, key: personCycleJobKey(personId) },
    ]);

    // Drain the queue so a keyed re-enqueue could not hide behind the
    // job_key replace — a repeat call must write NOTHING, not "one row".
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await markPersonOnboarded(t.db, { personId });
    expect(await pendingCycleRows(personId)).toHaveLength(0);
  });

  it("AC9: a version-conflict rollback leaves zero cycle rows (atomicity)", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ basics: { name: "Hana Yamada" } }),
        expectedVersion: 99, // stale
      }),
    ).rejects.toThrow(ProfileVersionConflictError);
    expect(await pendingCycleRows(personId)).toHaveLength(0);
  });

  it("AC10: two eligible events in a row fold into ONE pending cycle row (job_key replace)", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics: { name: "Hana Yamada" } }),
      expectedVersion: 1,
    });
    await markPersonOnboarded(t.db, { personId });
    expect(await pendingCycleRows(personId)).toHaveLength(1);
  });
});

describe("requirements_unmet lapse hook in saveCandidateProfile (ADR-0137)", () => {
  async function seedDeclinedPair(
    kind: "requirements_unmet" | "company_unfit" | "timing_not_now",
    tag = "hanako",
  ) {
    // Per-pair identity: the email column is unique, and one test seeds two pairs.
    const basics = { name: `Smith ${tag}` };
    const { personId } = await createCandidateProfile(t.db, {
      identityEmail: `${tag}@example.com`,
      resume: resume({ basics }),
    });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding SRE",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const decline = await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(tx, context(), {
        personId,
        seat: { kind: "job", jobId: job.id },
        kind,
        ...(kind === "company_unfit" && { note: "Not a fit" }),
        ...(kind === "timing_not_now" && { resumeAt: new Date(Date.now() + 86_400_000) }),
      }),
    );
    return { personId, declineId: decline.id, basics };
  }

  async function declineRow(id: string) {
    return first(await t.db.select().from(matchDeclines).where(eq(matchDeclines.id, id)));
  }

  it("AC-9: re-saving the SAME occupation numbers — with a name in another language, then with none, over a pre-strip document that still carried a name — never lapses; a different number does", async () => {
    const { personId, declineId, basics } = await seedDeclinedPair(
      "requirements_unmet",
      "shokushu",
    );
    // A pre-strip document: the stored reference still carries a writer's name.
    await t.db
      .update(persons)
      .set({ resume: resume({ basics, desiredOccupations: [{ id: SRE_ID, name: "SRE" }] }) })
      .where(eq(persons.id, personId));
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({
        basics,
        desiredOccupations: [{ id: SRE_ID, name: "Site Reliability Engineer" }],
      }),
      expectedVersion: 1,
    });
    expect((await declineRow(declineId)).lapsedAt).toBeNull();
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics, desiredOccupations: [{ id: SRE_ID }] }),
      expectedVersion: 2,
    });
    expect((await declineRow(declineId)).lapsedAt).toBeNull();
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({
        basics,
        desiredOccupations: [{ id: "00000000-0000-4000-8000-00000000009d" }],
      }),
      expectedVersion: 3,
    });
    const row = await declineRow(declineId);
    expect(row.lapsedAt).toBeInstanceOf(Date);
    expect(row.lapseCause).toBe("profile_changed");
  });

  it("a matching-relevant save (skills) lapses requirements_unmet with cause profile_changed", async () => {
    const { personId, declineId, basics } = await seedDeclinedPair("requirements_unmet");
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics, skills: [{ name: "Rust", provenance: "provided" }] }),
      expectedVersion: 1,
    });
    const row = await declineRow(declineId);
    expect(row.lapsedAt).toBeInstanceOf(Date);
    expect(row.lapseCause).toBe("profile_changed");
  });

  it("a desiredEmploymentTypes-only save lapses requirements_unmet (the axis mirrors the job's employmentType)", async () => {
    const { personId, declineId, basics } = await seedDeclinedPair("requirements_unmet", "koyou");
    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ basics, desiredEmploymentTypes: ["CONTRACTOR"] }),
      expectedVersion: 1,
    });
    const row = await declineRow(declineId);
    expect(row.lapsedAt).toBeInstanceOf(Date);
    expect(row.lapseCause).toBe("profile_changed");
  });

  it("a save that changes NO matching-relevant content does not lapse (identity/prose stays out)", async () => {
    const { personId, declineId, basics } = await seedDeclinedPair("requirements_unmet");
    await saveCandidateProfile(t.db, {
      personId,
      // Same matching projection; only the name (identity) changes.
      resume: resume({ basics: { ...basics, name: "Hana Yamada" } }),
      expectedVersion: 1,
    });
    expect((await declineRow(declineId)).lapsedAt).toBeNull();
  });

  it("company_unfit and timing_not_now never lapse on content change", async () => {
    const company = await seedDeclinedPair("company_unfit", "company");
    await saveCandidateProfile(t.db, {
      personId: company.personId,
      resume: resume({
        basics: company.basics,
        skills: [{ name: "Go", provenance: "provided" }],
      }),
      expectedVersion: 1,
    });
    expect((await declineRow(company.declineId)).lapsedAt).toBeNull();

    const timing = await seedDeclinedPair("timing_not_now", "timing");
    await saveCandidateProfile(t.db, {
      personId: timing.personId,
      resume: resume({
        basics: timing.basics,
        skills: [{ name: "Zig", provenance: "provided" }],
      }),
      expectedVersion: 1,
    });
    expect((await declineRow(timing.declineId)).lapsedAt).toBeNull();
  });

  it("the sections merge path rides the same hook (single merge point)", async () => {
    const { personId, declineId } = await seedDeclinedPair("requirements_unmet");
    await saveCandidateProfileSections(t.db, {
      personId,
      expectedVersion: 1,
      sections: { skills: [{ name: "Haskell", provenance: "provided" }] },
    });
    const row = await declineRow(declineId);
    expect(row.lapsedAt).toBeInstanceOf(Date);
    expect(row.lapseCause).toBe("profile_changed");
  });
});

describe("interview lead time setting", () => {
  async function seedLeadTimePerson() {
    const created = await createCandidateProfile(t.db, { resume: resume() });
    return created.personId;
  }

  /** drizzle wraps the pg error — the constraint name sits in the cause chain. */
  function chainMessages(error: unknown): string {
    const chain: string[] = [];
    for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
      chain.push(cursor.message);
    }
    return chain.join(" | ");
  }

  it("saves, reads, and clears the pair without touching resume or the profile version", async () => {
    const personId = await seedLeadTimePerson();
    expect(await getPersonInterviewLeadTime(t.db, personId)).toBeNull();

    await setPersonInterviewLeadTime(t.db, {
      personId,
      leadTime: { value: 36, unit: "hour" },
    });
    expect(await getPersonInterviewLeadTime(t.db, personId)).toEqual({
      value: 36,
      unit: "hour",
    });
    const [row] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(row?.interviewLeadTimeValue).toBe(36);
    expect(row?.interviewLeadTimeUnit).toBe("hour");
    expect(row?.resume).toEqual(resume());

    await setPersonInterviewLeadTime(t.db, { personId, leadTime: null });
    expect(await getPersonInterviewLeadTime(t.db, personId)).toBeNull();
    const [cleared] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(cleared?.interviewLeadTimeValue).toBeNull();
    expect(cleared?.interviewLeadTimeUnit).toBeNull();
  });

  it("refuses an over-ceiling or malformed pair at the boundary (zero writes)", async () => {
    const personId = await seedLeadTimePerson();
    for (const leadTime of [
      { value: 15, unit: "day" as const },
      { value: 337, unit: "hour" as const },
      { value: -1, unit: "day" as const },
      { value: 1.5, unit: "hour" as const },
    ]) {
      await expect(setPersonInterviewLeadTime(t.db, { personId, leadTime })).rejects.toThrow();
    }
    const [row] = await t.db.select().from(persons).where(eq(persons.id, personId));
    expect(row?.interviewLeadTimeValue).toBeNull();
    expect(row?.interviewLeadTimeUnit).toBeNull();
  });

  it("refuses garbage and unknown person ids as one indistinguishable refusal", async () => {
    for (const personId of ["not-a-uuid", "00000000-0000-4000-8000-00000000dead"]) {
      await expect(
        setPersonInterviewLeadTime(t.db, { personId, leadTime: { value: 1, unit: "day" } }),
      ).rejects.toThrow(RangeError);
    }
  });

  it("reads null for garbage and unknown person ids (no existence oracle)", async () => {
    expect(await getPersonInterviewLeadTime(t.db, "not-a-uuid")).toBeNull();
    expect(
      await getPersonInterviewLeadTime(t.db, "00000000-0000-4000-8000-00000000dead"),
    ).toBeNull();
  });

  it("mirrors the boundary rules as DB CHECKs (pair / unit / per-unit ceiling)", async () => {
    const personId = await seedLeadTimePerson();
    const attempts: { set: Record<string, unknown>; constraint: string }[] = [
      {
        set: { interviewLeadTimeValue: 1, interviewLeadTimeUnit: null },
        constraint: "persons_interview_lead_time_pair_check",
      },
      {
        set: { interviewLeadTimeValue: null, interviewLeadTimeUnit: "day" },
        constraint: "persons_interview_lead_time_pair_check",
      },
      {
        set: { interviewLeadTimeValue: 1, interviewLeadTimeUnit: "week" },
        constraint: "persons_interview_lead_time_unit_check",
      },
      {
        set: { interviewLeadTimeValue: 15, interviewLeadTimeUnit: "day" },
        constraint: "persons_interview_lead_time_value_check",
      },
      {
        set: { interviewLeadTimeValue: 337, interviewLeadTimeUnit: "hour" },
        constraint: "persons_interview_lead_time_value_check",
      },
      {
        set: { interviewLeadTimeValue: -1, interviewLeadTimeUnit: "hour" },
        constraint: "persons_interview_lead_time_value_check",
      },
    ];
    for (const attempt of attempts) {
      const error = await t.db
        .update(persons)
        .set(attempt.set)
        .where(eq(persons.id, personId))
        .then(
          () => undefined,
          (e: unknown) => e,
        );
      expect(error, JSON.stringify(attempt.set)).toBeDefined();
      expect(chainMessages(error)).toContain(attempt.constraint);
    }
    // The boundary maxima themselves pass.
    await t.db
      .update(persons)
      .set({ interviewLeadTimeValue: 14, interviewLeadTimeUnit: "day" })
      .where(eq(persons.id, personId));
    await t.db
      .update(persons)
      .set({ interviewLeadTimeValue: 336, interviewLeadTimeUnit: "hour" })
      .where(eq(persons.id, personId));
  });
});

describe("occupation references are stored by number alone", () => {
  const OPS_ID = "00000000-0000-4000-8000-00000000009d";
  const named = [
    { id: SRE_ID, name: "SRE" },
    { id: OPS_ID, name: "IT Operations" },
  ];
  const numbers = [{ id: SRE_ID }, { id: OPS_ID }];
  const storedOf = async (personId: string) =>
    (
      first(await t.db.select().from(persons).where(eq(persons.id, personId)))
        .resume as CandidateProfile
    ).desiredOccupations;

  it("createCandidateProfile, saveCandidateProfile and saveCandidateProfileSections each drop the names and keep the numbers in order; [] stays []", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredOccupations: named }),
    });
    expect(await storedOf(personId)).toEqual(numbers);

    const saved = await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ desiredOccupations: [...named].reverse() }),
      expectedVersion: 1,
    });
    expect(saved.resume.desiredOccupations).toEqual([...numbers].reverse());
    expect(await storedOf(personId)).toEqual([...numbers].reverse());

    const sections = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: named },
      expectedVersion: 2,
    });
    expect(sections.resume.desiredOccupations).toEqual(numbers);
    expect(await storedOf(personId)).toEqual(numbers);

    await saveCandidateProfile(t.db, {
      personId,
      resume: resume({ desiredOccupations: [] }),
      expectedVersion: 3,
    });
    expect(await storedOf(personId)).toEqual([]);

    // The version history holds the same documents: every version stored the numbers alone.
    const history = await t.db
      .select({ version: profileVersions.version, resume: profileVersions.resume })
      .from(profileVersions)
      .where(eq(profileVersions.personId, personId))
      .orderBy(asc(profileVersions.version));
    expect(history.map((row) => (row.resume as CandidateProfile).desiredOccupations)).toEqual([
      numbers,
      [...numbers].reverse(),
      numbers,
      [],
    ]);

    // A save that carries no list keeps the key absent (absent is "not yet set").
    await saveCandidateProfile(t.db, { personId, resume: resume(), expectedVersion: 4 });
    const latest = first(await t.db.select().from(persons).where(eq(persons.id, personId)))
      .resume as CandidateProfile;
    expect("desiredOccupations" in latest).toBe(false);
  });
});

describe("the candidate chokes refuse an occupation number that names no row", () => {
  const GHOST = "00000000-0000-4000-8000-00000000c0de";
  const GHOST_2 = "00000000-0000-4000-8000-00000000c0df";
  const versionCountOf = async (personId: string) =>
    (await t.db.select().from(profileVersions).where(eq(profileVersions.personId, personId)))
      .length;
  const storedOf = async (personId: string) =>
    first(
      await t.db.select({ resume: persons.resume }).from(persons).where(eq(persons.id, personId)),
    ).resume as CandidateProfile;

  it("AC1 — saveCandidateProfile throws OccupationUnknownError naming the numbers in input order and leaves persons.resume and profile_versions untouched", async () => {
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredOccupations: [{ id: SRE_ID }] }),
    });
    const error = await saveCandidateProfile(t.db, {
      personId,
      // (The write schema already refuses a duplicated number; deduplication
      // of the listed ids is the check's own pin in occupations.integration.)
      resume: resume({ desiredOccupations: [{ id: SRE_ID }, { id: GHOST }, { id: GHOST_2 }] }),
      expectedVersion: 1,
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OccupationUnknownError);
    expect((error as OccupationUnknownError).ids).toEqual([GHOST, GHOST_2]);
    expect((await storedOf(personId)).desiredOccupations).toEqual([{ id: SRE_ID }]);
    expect(await versionCountOf(personId)).toBe(1);
  });

  it("AC2 — saveCandidateProfileSections (a conditions-only write) refuses the same way and writes nothing; numbers with rows save as before", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        sections: { desiredOccupations: [{ id: GHOST, name: "Ghost" }] },
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(OccupationUnknownError);
    expect((await storedOf(personId)).desiredOccupations).toBeUndefined();
    expect(await versionCountOf(personId)).toBe(1);

    const saved = await saveCandidateProfileSections(t.db, {
      personId,
      sections: { desiredOccupations: [{ id: SRE_ID, name: "SRE" }] },
      expectedVersion: 1,
    });
    expect(saved.version).toBe(2);
    expect((await storedOf(personId)).desiredOccupations).toEqual([{ id: SRE_ID }]);
  });

  it("AC3 — createCandidateProfile refuses and inserts no person; [] and an absent list issue no check and save", async () => {
    await expect(
      createCandidateProfile(t.db, { resume: resume({ desiredOccupations: [{ id: GHOST }] }) }),
    ).rejects.toBeInstanceOf(OccupationUnknownError);
    expect(await t.db.select().from(persons)).toHaveLength(0);
    await createCandidateProfile(t.db, { resume: resume({ desiredOccupations: [] }) });
    await createCandidateProfile(t.db, { resume: resume() });
    expect(await t.db.select().from(persons)).toHaveLength(2);
  });

  it("AC6 — a version conflict wins over an unknown number on both candidate chokes", async () => {
    const { personId } = await createCandidateProfile(t.db, { resume: resume() });
    await expect(
      saveCandidateProfile(t.db, {
        personId,
        resume: resume({ desiredOccupations: [{ id: GHOST }] }),
        expectedVersion: 7,
      }),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);
    await expect(
      saveCandidateProfileSections(t.db, {
        personId,
        sections: { desiredOccupations: [{ id: GHOST }] },
        expectedVersion: 7,
      }),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);
    expect(await versionCountOf(personId)).toBe(1);
  });
});

describe("committed candidate transitions", () => {
  const ui = { source: "ui", operation: {} } as const;
  const mcp = { source: "mcp", operation: null } as const;
  const open = resume({ sideJobDesire: "open", desiredLocations: ["JP"] });

  async function listen() {
    const hook = oneAfterCommitHook<CandidateProfileCommit>();
    onTestFinished(restoreCommunityEdition);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(candidateProfileAfterCommitSlot, [hook]);
    });
    return hook.calls;
  }

  it("distinguishes education, re-entry and a reset even at the same version", async () => {
    const calls = await listen();
    const empty = { ...open, work: [] };
    const { personId } = await createCandidateProfile(t.db, { resume: empty });
    const finish = () => markPersonOnboarded(t.db, { personId }, ui);
    await finish();
    await finish();
    const save = (expectedVersion: number, profile: CandidateProfile) =>
      saveCandidateProfile(t.db, { personId, expectedVersion, resume: profile }, mcp);
    await save(1, {
      ...open,
      work: [],
      education: [{ institution: "University", provenance: "provided" }],
    });
    await expect(save(1, open)).rejects.toThrow(ProfileVersionConflictError);
    await save(2, empty);
    await save(3, open);
    await save(4, open);
    await resetCandidateProfileToIdentity(t.db, personId);
    await finish();
    await save(1, open);
    expect(
      calls.map((c) => [c.version, c.materialAdded, c.onboardingCompleted, c.matchingReady]),
    ).toEqual([
      [1, false, true, false],
      [2, true, false, true],
      [4, true, false, true],
      [1, false, true, false],
      [2, true, false, true],
    ]);
    const rows = await t.db.select().from(profileVersions).orderBy(asc(profileVersions.version));
    expect(calls[1]?.versionId).not.toBe(calls[4]?.versionId);
    expect(calls[4]).toEqual({
      ...mcp,
      personId,
      version: 2,
      versionId: rows[1]?.id,
      writtenAt: expect.stringMatching(/\.\d{6}Z$/),
      matchingReady: true,
      materialAdded: true,
      onboardingCompleted: false,
    });
  });

  it.each([true, false])(
    "observes the winner after a lock wait (profile first: %s)",
    async (profileFirst) => {
      const calls = await listen();
      const { personId } = await createCandidateProfile(t.db, {
        resume: resume({ sideJobDesire: "open" }),
      });
      const save = (db: AnyDb) =>
        saveCandidateProfileSections(
          db,
          { personId, expectedVersion: 1, sections: { desiredLocations: ["JP"] } },
          mcp,
        );
      const finish = (db: AnyDb) => markPersonOnboarded(db, { personId }, ui);
      await pair(t, async (a, b, blocked, hold, jobs) => {
        // Begin the eventual last writer first. Pause before it tries to lock the person.
        const start = latch();
        const transact = b.transaction.bind(b);
        b.transaction = (work) =>
          transact(async (tx) => {
            await tx.execute(sql`SELECT now()`);
            start.release();
            await hold.wait();
            return work(tx);
          });
        const waiting = observe(jobs, profileFirst ? finish(b) : save(b).then(() => {}));
        await start.wait();
        const bound = await withTransaction(a, async (tx) => {
          if (profileFirst) await save(tx);
          else await finish(tx);
          hold.release();
          await blocked();
          return first((await tx.execute(sql`select clock_timestamp()::text as stamp`)).rows).stamp;
        });
        expect((await waiting).error).toBeUndefined();
        expect(calls).toMatchObject([
          {
            personId,
            version: 2,
            matchingReady: true,
            onboardingCompleted: profileFirst,
            source: profileFirst ? "ui" : "mcp",
          },
        ]);
        const at = first([...calls]).writtenAt;
        expect(
          first(
            (await a.execute(sql`select ${at}::timestamptz >= ${bound}::timestamptz as ordered`))
              .rows,
          ).ordered,
        ).toBe(true);
      });
    },
  );

  it("does not announce an inner save if the outer write rolls back", async () => {
    const calls = await listen();
    const { personId } = await createCandidateProfile(t.db, {
      resume: resume({ desiredLocations: ["JP"] }),
    });
    await expect(
      withTransaction(t.db, async (tx) => {
        await markPersonOnboarded(tx, { personId }, ui);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await markPersonOnboarded(t.db, { personId });
    await t.db.execute(
      sql`ALTER TABLE availability_signals ADD CONSTRAINT reject_signal CHECK(false)`,
    );
    const input = { personId, expectedVersion: 1, intent: { sideJobDesire: "open" as const } };
    try {
      await expect(saveIntent(t.db, input, ui)).rejects.toThrow();
    } finally {
      await t.db.execute(sql`ALTER TABLE availability_signals DROP CONSTRAINT reject_signal`);
    }
    expect(calls).toEqual([]);
    await saveIntent(t.db, input, ui);
    await saveIntent(
      t.db,
      { ...input, expectedVersion: 2, intent: { sideJobDesire: "not_open" } },
      ui,
    );
    await saveIntent(t.db, { ...input, expectedVersion: 3 }, ui);
    expect(calls).toMatchObject([
      { version: 2, matchingReady: true },
      { version: 4, matchingReady: true },
    ]);
  });
});
