import { candidateLabels } from "./screen-labels";
import {
  type CandidateProfileCommit,
  candidateProfileAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { saveIntentTool } from "./interest-tools";
import { saveConditionsTool } from "./conditions-tools";
import {
  candidateAuthUsers,
  createCandidateProfile,
  occupations,
  organizations,
  persons,
  profileVersions,
  saveCandidateProfile,
  setPersonLocale,
} from "@matchwire/db";

import {
  createTestDb,
  first,
  seedOccupationRows,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  fromJsonResume,
  profileCompleteness,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, isNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import {
  getCandidateProfileTool,
  importResumeTool,
  updateCandidateProfileTool,
} from "./profile-tools";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import { type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, the three profile tools use their profile choke
 * points; the writes are decided by the credential alone. The reindex
 * enqueue rides the choke point's own transaction, observable in the
 * `graphile_worker` queue of the same test database.
 */

const baseResume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", summary: "Eight years in SRE." },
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

const PROFILE_IDENTITY_EMAIL = "identity@example.com";

/** An occupation reference (ADR-0237): the row's number plus the display name as selected. */
const SRE_OCCUPATION = { id: "00000000-0000-4000-8000-000000000001", name: "SRE" };

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  // The save chokes refuse an occupation number that names no row.
  await seedOccupationRows(t.db, [
    { ...SRE_OCCUPATION, escoUri: "http://data.europa.eu/esco/occupation/test-profile-sre" },
  ]);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "profile organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, {
    identityEmail: PROFILE_IDENTITY_EMAIL,
    resume: baseResume(),
  }));
  await t.db.insert(candidateAuthUsers).values({
    name: "Hana Smith",
    email: PROFILE_IDENTITY_EMAIL,
    emailVerified: true,
    personId,
  });
  // The setup create itself enqueued in-transaction; start every test with
  // an empty queue so assertions see only the test's own writes.
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
});

function candidateContext(boundTo: string = personId): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: boundTo, realm: "candidate" },
  };
}

// The candidate face is where the profile writes live.
async function connectedClient(ctx: ToolContext = candidateContext()) {
  return await connectTools(
    [
      getCandidateProfileTool,
      updateCandidateProfileTool,
      importResumeTool,
      saveIntentTool,
      saveConditionsTool,
    ],
    ctx,
  );
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/** One call under a credential bound to the person it names — any person, unknown ones included. */
async function callAs(
  name: string,
  args: Record<string, unknown> & { personId: string },
): Promise<ToolCallResult> {
  const { client, close } = await connectedClient(candidateContext(args.personId));
  try {
    return await call(client, name, args);
  } finally {
    await close();
  }
}

/**
 * `rag:reindex_person` payloads for THIS test's person (the queue is emptied
 * in beforeEach; the schema always exists — the harness template installs
 * it, because queue setup is idempotent).
 */
async function reindexPayloads(): Promise<Array<Record<string, unknown>>> {
  // graphile-worker 0.17: the observability view carries the task
  // identifier; payloads live in the private table it fronts.
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'rag:reindex_person'`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>)
    .map((row) => row.payload)
    .filter((payload) => payload.personId === personId);
}

async function storedResume(): Promise<unknown> {
  return first(await t.db.select().from(persons).where(eq(persons.id, personId))).resume;
}

async function versionCount(): Promise<number> {
  return (await t.db.select().from(profileVersions)).length;
}

describe("get_candidate_profile", () => {
  it("returns schema-valid structuredContent with the stored profile, version, and completeness", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_candidate_profile", { personId });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent?.screenLabels).toEqual(candidateLabels);
      expect(result.content[0]?.text).toBe(JSON.stringify(result.structuredContent));
      const output = z.object(getCandidateProfileTool.outputSchema).parse(result.structuredContent);
      expect(output.personId).toBe(personId);
      expect(output.profile).toEqual(baseResume());
      expect(output.version).toBe(1);
      expect(output.completeness).toEqual(profileCompleteness(baseResume()));
    } finally {
      await close();
    }
  });

  it("refuses only a nonexistent id; a person created under another org context resolves (persons are service-global)", async () => {
    await t.db.insert(organizations).values({ name: "other organization" });
    const foreign = await createCandidateProfile(t.db, {
      resume: baseResume({ basics: { name: "Taro External" } }),
    });

    const nonexistent = await callAs("get_candidate_profile", {
      personId: crypto.randomUUID(),
    });
    expect(nonexistent.isError).toBe(true);
    expect(first(nonexistent.content).text).toBe("no such person");
    expect(nonexistent.structuredContent).toBeUndefined();
    expect(JSON.stringify(nonexistent.content)).not.toContain("screenLabels");
    // Every isError result carries the machine-readable envelope.
    expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
      code: "not_found",
    });
    // A real person resolves under ANY org context: id-only lookup, no
    // per-org existence boundary left to leak.
    const resolved = await callAs("get_candidate_profile", {
      personId: foreign.personId,
    });
    expect(resolved.isError).toBeUndefined();
    const output = z.object(getCandidateProfileTool.outputSchema).parse(resolved.structuredContent);
    expect(output.personId).toBe(foreign.personId);
    expect(output.profile).toEqual(baseResume({ basics: { name: "Taro External" } }));
  });
});

describe("get_candidate_profile states what matching lacks", () => {
  /** The document a self sign-up stores: intent on, nothing else. */
  const signUpResume = (): CandidateProfile => ({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Hana Smith" },
    mobility: "open_to_move",
  });

  async function readMatching(client: Client): Promise<unknown> {
    const result = await call(client, "get_candidate_profile", { personId });
    expect(result.isError).toBeUndefined();
    z.object(getCandidateProfileTool.outputSchema).parse(result.structuredContent);
    return result.structuredContent?.matching;
  }

  it("a person as sign-up stores them lacks an entry, a location and setup, and not intent", async () => {
    await t.db.update(persons).set({ resume: signUpResume() });
    const { client, close } = await connectedClient();
    try {
      // The exact keys: the block carries the verdict and the list, nothing else.
      expect(await readMatching(client)).toStrictEqual({
        running: false,
        lacks: ["entry", "desired_location", "setup"],
      });
    } finally {
      await close();
    }
  });

  it("a person whose four needs are met reads as running with an empty list", async () => {
    // The setup time is set on the row: the write that the screen makes is walled off from this package.
    await t.db.update(persons).set({
      resume: baseResume({ mobility: "open_to_move", desiredLocations: ["JP-13"] }),
      onboardedAt: sql`now()`,
    });
    const { client, close } = await connectedClient();
    try {
      expect(await readMatching(client)).toStrictEqual({ running: true, lacks: [], lens: "full" });
    } finally {
      await close();
    }
  });

  it("a person who is not looking and wants a side job reads as running for side jobs only", async () => {
    await t.db.update(persons).set({
      resume: baseResume({
        mobility: "not_looking",
        sideJobDesire: "open",
        desiredLocations: ["JP-13"],
      }),
      onboardedAt: sql`now()`,
    });
    const { client, close } = await connectedClient();
    try {
      expect(await readMatching(client)).toStrictEqual({
        running: true,
        lacks: [],
        lens: "side_job_only",
      });
    } finally {
      await close();
    }
  });

  it("a person who is not looking and wants no side job reads intent first", async () => {
    await t.db.update(persons).set({ resume: { ...signUpResume(), mobility: "not_looking" } });
    const { client, close } = await connectedClient();
    try {
      expect(await readMatching(client)).toStrictEqual({
        running: false,
        lacks: ["intent", "entry", "desired_location", "setup"],
      });
    } finally {
      await close();
    }
  });

  it("a write works before setup is finished: a saved location leaves the list, and setup stays", async () => {
    await t.db.update(persons).set({ resume: signUpResume() });
    const { client, close } = await connectedClient();
    try {
      const saved = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredLocations: ["JP-13"],
      });
      expect(saved.isError).not.toBe(true);
      expect(await readMatching(client)).toStrictEqual({
        running: false,
        lacks: ["entry", "setup"],
      });
    } finally {
      await close();
    }
  });
});

describe("get_candidate_profile after removal of organization-specific field settings", () => {
  const richResume = () =>
    baseResume({
      publications: [{ name: "Introduction to distributed systems", provenance: "provided" }],
      currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
    });

  it("the person's own key reads every section at full level", async () => {
    await t.db.update(persons).set({ resume: richResume() });
    const { client, close } = await connectedClient(candidateContext());
    try {
      const result = await call(client, "get_candidate_profile", { personId });
      expect(result.isError).toBeUndefined();
      const output = z.object(getCandidateProfileTool.outputSchema).parse(result.structuredContent);
      expect(output.level).toBe("full");
      expect(output.profile).toEqual(richResume());
    } finally {
      await close();
    }
  });
});

describe("update_candidate_profile writes", () => {
  const updated = () =>
    baseResume({
      basics: { name: "Hana Smith", summary: "Nine years in SRE." },
    });

  it("an off-grid desired-salary min refuses at input validation with zero writes — door ③ carries the step grid", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "update_candidate_profile", {
        personId,
        // 5,050,000 is off the JPY 100,000 grid.
        profile: { desiredSalaries: [{ currency: "JPY", min: 5_050_000, unit: "YEAR" }] },
        expectedVersion: 1,
      });
      expect(result.isError).toBe(true);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });

  it("the retired desiredSalary section is an unknown key: refused at input validation with zero writes, while desiredSalaries saves (3.0.0)", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "update_candidate_profile", {
        personId,
        profile: { desiredSalary: { currency: "JPY", min: 8_000_000, unit: "YEAR" } },
        expectedVersion: 1,
      });
      expect(refused.isError).toBe(true);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);

      const saved = await call(client, "update_candidate_profile", {
        personId,
        profile: { desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }] },
        expectedVersion: 1,
      });
      expect(saved.isError).toBeUndefined();
      expect(await storedResume()).toMatchObject({
        desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
      });
      expect(await versionCount()).toBe(2);
    } finally {
      await close();
    }
  });

  it("saves: version appended, resume replaced, reindex job enqueued ids-only", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "update_candidate_profile", {
        personId,
        profile: updated(),
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        personId,
        version: 2,
      });

      expect(await storedResume()).toEqual(updated());
      const versions = await t.db.select().from(profileVersions);
      expect(versions.map((row) => row.version).sort()).toEqual([1, 2]);

      // The queue payload contains ids only, never the document.
      expect(await reindexPayloads()).toEqual([{ personId }]);
    } finally {
      await close();
    }
  });

  it("a stale expectedVersion refuses with a distinguishable conflict naming expected and latest", async () => {
    const { client, close } = await connectedClient();
    try {
      const passed = await call(client, "update_candidate_profile", {
        personId,
        profile: updated(),
        expectedVersion: 1,
      });
      expect(passed.isError).toBeUndefined();

      const conflicted = await call(client, "update_candidate_profile", {
        personId,
        profile: baseResume({ mobility: "open_to_move" }),
        expectedVersion: 1, // stale: latest is now 2
      });
      expect(conflicted.isError).toBe(true);
      expect(first(conflicted.content).text).toMatch(/expected version 1.*latest is 2/);
      expect(await versionCount()).toBe(2);
    } finally {
      await close();
    }
  });

  it("an unknown person is refused with the not-found sentence", async () => {
    const nonexistent = await callAs("update_candidate_profile", {
      personId: crypto.randomUUID(),
      profile: updated(),
      expectedVersion: 1,
    });
    expect(nonexistent.isError).toBe(true);
    expect(first(nonexistent.content).text).toBe("no such person");
  });
});

describe("update_candidate_profile section merge", () => {
  it("submitting work alone preserves basics, skills, desiredOccupations and other sections", async () => {
    // Seed sections beyond the baseResume so "kept" is observable.
    const { client, close } = await connectedClient();
    try {
      const seeded = await call(client, "update_candidate_profile", {
        personId,
        profile: {
          desiredOccupations: [SRE_OCCUPATION],
          desiredLocations: ["JP-13"],
        },
        expectedVersion: 1,
      });
      expect(seeded.isError).toBeUndefined();

      const nextWork = [
        { name: "Company B", position: "Platform Engineer", provenance: "provided" },
      ];
      const result = await call(client, "update_candidate_profile", {
        personId,
        profile: { work: nextWork },
        expectedVersion: 2,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ personId, version: 3 });

      const stored = (await storedResume()) as CandidateProfile;
      expect(stored.work).toEqual(nextWork);
      // The Issue's headline acceptance: every omitted section survives.
      expect(stored.basics).toEqual(baseResume().basics);
      expect(stored.skills).toEqual(baseResume().skills);
      expect(stored.desiredOccupations).toEqual([{ id: SRE_OCCUPATION.id }]);
      expect(stored.desiredLocations).toEqual(["JP-13"]);
    } finally {
      await close();
    }
  });

  it("AC21: resolves name-only occupations, merges spelling variants and stores IDs alone even when names accompany them", async () => {
    const userRows = async () =>
      await t.db
        .select({
          id: occupations.id,
          nameJa: occupations.nameJa,
          normalizedAt: occupations.normalizedAt,
        })
        .from(occupations)
        .where(isNull(occupations.escoUri));
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "update_candidate_profile", {
        personId,
        profile: {
          desiredOccupations: [
            SRE_OCCUPATION,
            { name: "Party planner" },
            { name: "Party　planner" },
          ],
        },
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ personId, version: 2 });
      const stored = (await storedResume()) as CandidateProfile;
      expect(stored.desiredOccupations).toHaveLength(2);
      expect(stored.desiredOccupations?.[0]).toEqual({ id: SRE_OCCUPATION.id });
      expect(stored.desiredOccupations?.[1]).toEqual({ id: expect.any(String) });
      const createdId = stored.desiredOccupations?.[1]?.id;
      expect(await userRows()).toEqual([
        { id: createdId, nameJa: "Party planner", normalizedAt: null },
      ]);
      // Every other section survives the merge untouched.
      expect(stored.basics).toEqual(baseResume().basics);
      expect(stored.work).toEqual(baseResume().work);

      // A keyless word refuses before the save: version and rows unchanged.
      const refused = await call(client, "update_candidate_profile", {
        personId,
        profile: { desiredOccupations: [{ name: "・" }] },
        expectedVersion: 2,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "occupation_text_invalid",
      });
      expect(await versionCount()).toBe(2);
      expect(await userRows()).toHaveLength(1);

      const nameless = await call(client, "update_candidate_profile", {
        personId,
        profile: { desiredOccupations: [{ id: createdId }] },
        expectedVersion: 2,
      });
      expect(nameless.isError).toBeUndefined();
      expect(nameless.structuredContent).toEqual({ personId, version: 3 });
      expect(((await storedResume()) as CandidateProfile).desiredOccupations).toEqual([
        { id: createdId },
      ]);
      expect(await versionCount()).toBe(3);
    } finally {
      await close();
    }
  });

  it("collapses regions contained in desiredLocations countries before saving", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "update_candidate_profile", {
        personId,
        profile: { desiredLocations: ["JP", "JP-13", "US"] },
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      const stored = (await storedResume()) as CandidateProfile;
      // The shared write choke folds the contained region; order survives.
      expect(stored.desiredLocations).toEqual(["JP", "US"]);
    } finally {
      await close();
    }
  });

  it("explicit empty skills clears the section and null currentSalary deletes the key", async () => {
    const { client, close } = await connectedClient();
    try {
      const seeded = await call(client, "update_candidate_profile", {
        personId,
        profile: {
          currentSalary: { currency: "JPY", amount: 5_500_000, provenance: "provided" },
        },
        expectedVersion: 1,
      });
      expect(seeded.isError).toBeUndefined();

      const cleared = await call(client, "update_candidate_profile", {
        personId,
        profile: { skills: [], currentSalary: null },
        expectedVersion: 2,
      });
      expect(cleared.isError).toBeUndefined();

      const stored = (await storedResume()) as CandidateProfile;
      expect(stored.skills).toEqual([]);
      expect("currentSalary" in stored).toBe(false);
      expect(stored.work).toEqual(baseResume().work);
    } finally {
      await close();
    }
  });

  it("legacy submissions containing every section still match full replacements", async () => {
    const { client, close } = await connectedClient();
    try {
      // Every key of the stored document is present — replace-equivalent.
      const whole = baseResume({
        basics: { name: "Hana Smith", summary: "Ten years in SRE." },
        work: [{ name: "Company C Ltd.", position: "SRE Lead", provenance: "provided" }],
        skills: [{ name: "Go", provenance: "provided" }],
      });
      const result = await call(client, "update_candidate_profile", {
        personId,
        profile: whole,
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({ personId, version: 2 });
      expect(await storedResume()).toEqual(whole);
    } finally {
      await close();
    }
  });

  it("rejects duplicate desiredOccupations at wire validation without writes", async () => {
    // The sections schema reuses the document schema's per-section
    // validators, so a per-section invariant violation refuses at input
    // validation — nothing written.
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "update_candidate_profile", {
        personId,
        profile: {
          desiredOccupations: [
            SRE_OCCUPATION,
            { ...SRE_OCCUPATION, name: "Site reliability engineer" },
          ],
        },
        expectedVersion: 1,
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/unique/i);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });

  it("maps ProfileSectionsInvalidError on merge to refused/invalid_profile with no writes", async () => {
    // The choke's own re-parse guard (defense in depth behind the input
    // schema): drive the handler directly with a section set the wire schema
    // would already refuse, and observe the translation. (A duplicated
    // occupation id no longer reaches the choke — the handler's resolution
    // folds occupations on id — so the non-clearable
    // desiredLocations carries the case.)
    let refusal: unknown;
    try {
      await updateCandidateProfileTool.handler(
        {
          personId,
          profile: { desiredLocations: [] },
          expectedVersion: 1,
        },
        candidateContext(),
      );
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ToolRefusedError);
    expect((refusal as ToolRefusedError).payload).toEqual({
      code: "refused",
      reason: "invalid_profile",
    });
    expect((refusal as ToolRefusedError).message).toMatch(/invalid/);
    expect(await storedResume()).toEqual(baseResume());
    expect(await versionCount()).toBe(1);
  });

  it("allows the person to save optional sections including publications", async () => {
    const { client, close } = await connectedClient();
    try {
      const saved = await call(client, "update_candidate_profile", {
        personId,
        profile: {
          publications: [{ name: "Introduction to distributed systems", provenance: "provided" }],
        },
        expectedVersion: 1,
      });
      expect(saved.isError).toBeFalsy();
      expect(await storedResume()).toMatchObject({
        publications: [{ name: "Introduction to distributed systems", provenance: "provided" }],
      });
      expect(await versionCount()).toBe(2);
    } finally {
      await close();
    }
  });

  it("rejects basics without a name at the wire boundary without writes", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "update_candidate_profile", {
        personId,
        profile: { basics: { label: "Backend Engineer" } },
        expectedVersion: 1,
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/name/);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });

  it("maps current false without an end date to refused/invalid_profile instead of internal", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "update_candidate_profile", {
        personId,
        profile: {
          work: [
            {
              name: "ACME Ltd.",
              position: "SRE",
              startDate: "2020-04",
              current: false,
              provenance: "provided",
            },
          ],
        },
        expectedVersion: 1,
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "invalid_profile",
      });
      expect(first(refused.content).text).not.toMatch(/failed/);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });
});

describe("occupation references ride in the person's saved language", () => {
  const GHOST = "00000000-0000-4000-8000-00000000f001";
  const NAMELESS = "00000000-0000-4000-8000-00000000f002";

  /** One vocabulary row with a distinct name per language: the answer's name tells the reader's language apart. */
  const NAMES = {
    nameEn: "Site reliability engineer",
    nameJa: "サイト信頼性エンジニア",
    nameZhHans: "网站可靠性工程师",
    nameZhHant: "網站可靠性工程師",
  };
  async function seedSreRow(): Promise<string> {
    return first(
      await t.db
        .insert(occupations)
        .values({ ...NAMES, normalizedAt: new Date() })
        .returning({ id: occupations.id }),
    ).id;
  }

  it("get_candidate_profile: the person's own key over an en connection reads the zh-Hant column; a row-less number keeps its stored name, then its number; the stored document is untouched (AC-3, AC-5)", async () => {
    const sreId = await seedSreRow();
    await setPersonLocale(t.db, { personId, locale: "zh-Hant" });
    const stored = [
      { id: sreId, name: "SRE" },
      { id: GHOST, name: "typed word" },
      { id: NAMELESS },
    ];
    await t.db
      .update(persons)
      .set({ resume: baseResume({ desiredOccupations: stored }) })
      .where(eq(persons.id, personId));
    const expected = [
      { id: sreId, name: "網站可靠性工程師" },
      { id: GHOST, name: "typed word" },
      { id: NAMELESS, name: NAMELESS },
    ];
    // The person's own bound key, over an en connection: the bound person's language.
    const own = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId, realm: "candidate" },
      locale: "en",
    });
    try {
      const result = await call(own.client, "get_candidate_profile", { personId });
      expect(result.isError).toBeUndefined();
      const output = z.object(getCandidateProfileTool.outputSchema).parse(result.structuredContent);
      expect(output.level).toBe("full");
      expect(result.structuredContent?.otherPartyText).toEqual({
        fields: ["profile.desiredOccupations[].name"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      expect(output.profile.desiredOccupations).toEqual(expected);
    } finally {
      await own.close();
    }
    expect((await storedResume()) as CandidateProfile).toMatchObject({
      desiredOccupations: stored,
    });
  });

  it("import_resume answers the saved document with the person's-language names while storing the number alone (AC-3, AC-7)", async () => {
    const sreId = await seedSreRow();
    await setPersonLocale(t.db, { personId, locale: "zh-Hant" });
    const { client, close } = await connectedClient({ ...candidateContext(), locale: "en" });
    try {
      const result = await call(client, "import_resume", {
        personId,
        resume: {
          basics: { name: "Hana Smith" },
          x_matchwire: { desiredOccupations: [{ id: sreId, name: "SRE" }] },
        },
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      const output = z.object(importResumeTool.outputSchema).parse(result.structuredContent);
      expect(result.structuredContent?.otherPartyText).toEqual({
        fields: ["profile.desiredOccupations[].name"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      expect(output.profile.desiredOccupations).toEqual([{ id: sreId, name: "網站可靠性工程師" }]);
      expect(((await storedResume()) as CandidateProfile).desiredOccupations).toEqual([
        { id: sreId },
      ]);
    } finally {
      await close();
    }
  });
});

describe("import_resume", () => {
  const document = {
    basics: {
      name: "Hana Smith",
      email: "ignored-import@example.com",
      summary: "Eight years in SRE.",
    },
    work: [
      {
        name: "ACME Ltd.",
        position: "SRE",
        startDate: "2020-04-01",
        x_matchwire: { provenance: "provided", department: "Infrastructure Team", team: "SRE-1" },
      },
    ],
    education: [{ institution: "University of Tokyo", studyType: "学士", startDate: "2011-04" }],
    skills: [
      {
        name: "Kubernetes",
        x_matchwire: { provenance: "observed", proficiency: { scale: "mw7", level: 5 } },
      },
    ],
    x_matchwire: {
      // An old-major (v2) document: the boundary upcaster folds the retired
      // jlpt onto fluency and the retired single range onto one row.
      schemaVersion: "2.6.0",
      languages: [{ language: "Japanese", jlpt: "N1" }],
      desiredSalary: { min: 8_000_000, max: 10_000_000 },
    },
  };

  // The importer infers a level from studyType and preserves the original wording. A start
  // date without an end date marks the entry as ongoing.
  const educationAfterChoke = [
    {
      institution: "University of Tokyo",
      studyType: "学士",
      level: "bachelor",
      startDate: "2011-04",
      current: true,
      provenance: "provided",
    },
  ];

  it("projects, saves, and reindexes — provenance and JP fields preserved", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "import_resume", {
        personId,
        resume: document,
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      const output = z.object(importResumeTool.outputSchema).parse(result.structuredContent);

      // The returned AND stored profile are the documented-lossy projection
      // (the boundary upcaster already folded the retired jlpt onto the
      // common ladder and the retired range onto one row, ADR-0065 D5) plus
      // the write choke's education / period healing.
      const projected = fromJsonResume(document);
      const expected = {
        ...projected,
        education: educationAfterChoke,
        // The start-only work entry heals to ongoing at the choke.
        work: projected.work?.map((entry) => ({ ...entry, current: true })),
      };
      expect(output.profile).toEqual(expected);
      expect(output.version).toBe(2);
      expect(await storedResume()).toEqual(expected);
      expect(
        first(
          await t.db.select({ email: persons.email }).from(persons).where(eq(persons.id, personId)),
        ).email,
      ).toBe(PROFILE_IDENTITY_EMAIL);
      expect(
        first(await t.db.select({ email: candidateAuthUsers.email }).from(candidateAuthUsers))
          .email,
      ).toBe(PROFILE_IDENTITY_EMAIL);

      // Provenance tags and JP fields survived end-to-end.
      expect(expected.work?.[0]).toMatchObject({
        provenance: "provided",
        department: "Infrastructure Team",
        team: "SRE-1",
      });
      expect(expected.skills?.[0]).toMatchObject({
        provenance: "observed",
        proficiency: { scale: "mw7", level: 5 },
      });
      // The legacy free-text name in x_matchwire healed onto its code and the
      // retired jlpt folded onto the ladder at the boundary; the retired range
      // became one row and the document was raised to the current version.
      expect(projected.languages).toEqual([
        { language: "ja", fluency: "fluent", provenance: "provided" },
      ]);
      expect(projected.desiredSalaries).toEqual([
        { currency: "JPY", min: 8_000_000, max: 10_000_000, unit: "YEAR" },
      ]);
      expect("desiredSalary" in projected).toBe(false);
      expect(projected.schemaVersion).toBe(CANDIDATE_PROFILE_VERSION);

      expect(await reindexPayloads()).toEqual([{ personId }]);
    } finally {
      await close();
    }
  });

  it("refuses a nameless resume while a name is stored — typed, nothing written", async () => {
    // Import is a whole-document replace, so a nameless document would erase
    // the STORED display name: refused in the choke write-schema envelope
    // (refused/invalid_profile), naming basics.name, zero-write.
    const namelessDocument = {
      basics: { summary: "Profile without a name" },
      x_matchwire: { schemaVersion: "3.0.0" },
    };
    expect(fromJsonResume(namelessDocument).basics.name).toBeUndefined();

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "import_resume", {
        personId,
        resume: namelessDocument,
        expectedVersion: 1,
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error).toEqual({
        code: "refused",
        reason: "invalid_profile",
      });
      expect(first(result.content).text).toMatch(/basics\.name/);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });

  it("imports a nameless resume for a person with no stored name — version 2, persons.name stays empty", async () => {
    // The state sign-up stores, stood through the whole-document
    // path (the legitimate erase route, ADR-0188). Nothing to erase, so the
    // nameless document saves and the name can arrive on a later write.
    await saveCandidateProfile(t.db, {
      personId,
      resume: baseResume({ basics: { summary: "Eight years in SRE." } }),
      expectedVersion: 1,
    });
    const namelessDocument = {
      basics: { summary: "Profile without a name" },
      skills: [{ name: "Go" }],
    };
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "import_resume", {
        personId,
        resume: namelessDocument,
        expectedVersion: 2,
      });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ personId, version: 3 });
      const stored = (await storedResume()) as CandidateProfile;
      expect(stored.basics).toEqual({ summary: "Profile without a name" });
      expect(stored.skills).toMatchObject([{ name: "Go" }]);
      expect(first(await t.db.select().from(persons).where(eq(persons.id, personId))).name).toBe(
        "",
      );
      expect(await versionCount()).toBe(3);
    } finally {
      await close();
    }
  });

  it("maps storage schema failures to refused/invalid_profile instead of internal", async () => {
    const { client, close } = await connectedClient();
    try {
      // Projects fine and passes the name refine, but the write boundary's
      // fold-uniqueness rejects it inside the choke.
      const foldDuplicate = {
        basics: { name: "Hana Smith" },
        skills: [{ name: "Go" }, { name: "ＧＯ" }],
      };
      const result = await call(client, "import_resume", {
        personId,
        resume: foldDuplicate,
        expectedVersion: 1,
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error).toEqual({
        code: "refused",
        reason: "invalid_profile",
      });
      expect(first(result.content).text).not.toMatch(/failed/);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });

  it("surfaces the projector's Zod issues for an unprojectable document — nothing written", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "import_resume", {
        personId,
        // An absent name projects fine now that it is optional; a
        // whitespace-only one is the spelling the contract still rejects.
        resume: { basics: { name: "   ", summary: "Whitespace-only name" } },
        expectedVersion: 1,
      });
      expect(result.isError).toBe(true);
      // The Zod issues are safe and useful for this caller bug.
      expect(first(result.content).text).toMatch(/name/);
      expect(await storedResume()).toEqual(baseResume());
      expect(await versionCount()).toBe(1);
    } finally {
      await close();
    }
  });

  it("full resume restoration accepts documents with publications", async () => {
    const { client, close } = await connectedClient();
    try {
      const withPublications = {
        ...document,
        publications: [
          { name: "Introduction to distributed systems", publisher: "Technical Press" },
        ],
      };
      const result = await call(client, "import_resume", {
        personId,
        resume: withPublications,
        expectedVersion: 1,
      });
      expect(result.isError).toBeUndefined();
      const output = z.object(importResumeTool.outputSchema).parse(result.structuredContent);
      expect(output.version).toBe(2);
      expect(output.profile.publications?.[0]).toMatchObject({
        name: "Introduction to distributed systems",
      });
      const reProjected = fromJsonResume(withPublications);
      expect(await storedResume()).toEqual({
        ...reProjected,
        education: educationAfterChoke,
        // The start-only work entry heals to ongoing at the choke.
        work: reProjected.work?.map((entry) => ({ ...entry, current: true })),
      });
    } finally {
      await close();
    }
  });
});

describe("an occupation id that names no row refuses the profile writers", () => {
  const GHOST_ID = "00000000-0000-4000-8000-00000000c0de";

  it("update_candidate_profile and import_resume answer refused/occupation_unknown naming the numbers; the version and the stored list stay", async () => {
    const { client, close } = await connectedClient();
    try {
      const updated = await call(client, "update_candidate_profile", {
        personId,
        profile: { desiredOccupations: [SRE_OCCUPATION, { id: GHOST_ID, name: "Ghost" }] },
        expectedVersion: 1,
      });
      expect(updated.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(updated)).error).toEqual({
        code: "refused",
        reason: "occupation_unknown",
        details: { ids: [GHOST_ID] },
      });

      const imported = await call(client, "import_resume", {
        personId,
        resume: {
          basics: { name: "Hana Smith" },
          x_matchwire: { desiredOccupations: [{ id: GHOST_ID }] },
        },
        expectedVersion: 1,
      });
      expect(imported.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(imported)).error).toEqual({
        code: "refused",
        reason: "occupation_unknown",
        details: { ids: [GHOST_ID] },
      });

      const read = await call(client, "get_candidate_profile", { personId });
      expect(read.isError).toBeUndefined();
      expect((read.structuredContent as { version: number }).version).toBe(1);
      expect(((await storedResume()) as CandidateProfile).desiredOccupations).toEqual(
        baseResume().desiredOccupations,
      );
    } finally {
      await close();
    }
  });
});

it("pairs all four candidate writes with their committed versions without a web visit", async () => {
  const hook = oneAfterCommitHook<CandidateProfileCommit>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(candidateProfileAfterCommitSlot, [hook]);
  });
  await t.db.update(persons).set({ onboardedAt: new Date() }).where(eq(persons.id, personId));
  const { client, close } = await connectedClient();
  onTestFinished(close);
  const update = "update_candidate_profile";
  const save = async (name: string, expectedVersion: number, fields: Record<string, unknown>) => {
    const result = await call(client, name, { personId, expectedVersion, ...fields });
    expect(result.structuredContent).toMatchObject({ version: expectedVersion + 1 });
  };
  await save(update, 1, { profile: { work: [] } });
  await save(update, 2, { profile: { work: baseResume().work } });
  await save("save_intent", 3, { intent: { mobility: "open_to_move" } });
  await save("save_conditions", 4, { desiredLocations: ["JP"] });
  await save("save_intent", 5, { intent: { mobility: "not_looking" } });
  await save("save_intent", 6, { intent: { sideJobDesire: "open" } });
  await save(update, 7, { profile: { work: [] } });
  const imported = { resume: { basics: { name: "A" }, work: [{ name: "B", position: "SRE" }] } };
  expect(
    (await call(client, "import_resume", { personId, ...imported, expectedVersion: 7 })).isError,
  ).toBe(true);
  await save("import_resume", 8, imported);
  expect(hook.calls.map((c) => [c.version, c.materialAdded, c.matchingReady])).toEqual([
    [3, true, false],
    [5, false, true],
    [7, false, true],
    [9, true, false],
  ]);
  for (const fact of hook.calls)
    expect(fact).toMatchObject({ personId, source: "mcp", operation: null });
});
