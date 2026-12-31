import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createCandidateProfile,
  getCandidateProfile,
  getCandidateProfileForOrganization,
  saveCandidateProfile,
} from "./candidate-profile";
import { grantConsent } from "./consent";
import { organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";
import type { AnyDb } from "./transaction";

/**
 * Real-database coverage (ADR-0056) of the candidate profile reads returning
 * the document and the version of the SAME save. The race is ordered: a save
 * runs to its end but stays uncommitted, holding the version table exclusively,
 * and the read starts behind it; the save commits only once the read is
 * proven waiting. A read that takes the document and the version in separate
 * statements gets the document from before the save and the version from after
 * it — a pair whose version check a stale save then passes.
 *
 * Each document names the version it was saved as in its one work entry's
 * position, so a returned pair is consistent exactly when the two agree.
 */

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

const resumeAt = (version: number, skills: string[] = []): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
  work: [{ name: "ACME Ltd.", position: `v${version}`, provenance: "provided" }],
  skills: skills.map((name) => ({ name, provenance: "provided" })),
});

const positionOf = (resume: { work?: { position?: string }[] }) => resume.work?.[0]?.position;

const personAtVersion1 = async () =>
  (await createCandidateProfile(t.db, { resume: resumeAt(1) })).personId;

/** `read` raced behind a save of version 2 over the person's version 1 that commits while it waits. */
async function readBehindSave<T>(personId: string, read: (b: AnyDb) => Promise<T>): Promise<T> {
  const { outcome } = await behindUncommitted(
    t,
    async (tx) => {
      await saveCandidateProfile(tx, { personId, resume: resumeAt(2), expectedVersion: 1 });
      await tx.execute(sql`LOCK TABLE profile_versions IN ACCESS EXCLUSIVE MODE`);
    },
    read,
  );
  if (outcome.error !== undefined) throw outcome.error;
  return outcome.value as T;
}

describe("the candidate profile reads return the document and version of one save", () => {
  it("the person's own read returns the committed save's pair, and a save built on it keeps that save's content", async () => {
    const personId = await personAtVersion1();
    const read = await readBehindSave(personId, (b) => getCandidateProfile(b, personId));
    expect(read).not.toBeNull();
    expect({ position: positionOf(read?.resume ?? {}), version: read?.version }).toEqual({
      position: "v2",
      version: 2,
    });

    // The edit a caller builds from that pair passes the version check and
    // keeps what the save it raced wrote.
    const resume = read?.resume ?? resumeAt(0);
    await saveCandidateProfile(t.db, {
      personId,
      resume: { ...resume, skills: [{ name: "TypeScript", provenance: "provided" }] },
      expectedVersion: read?.version ?? 0,
    });
    const after = await getCandidateProfile(t.db, personId);
    expect({
      position: positionOf(after?.resume ?? {}),
      skills: after?.resume.skills?.map((skill) => skill.name),
      version: after?.version,
    }).toEqual({ position: "v2", skills: ["TypeScript"], version: 3 });
  });

  it("an organization's read returns one save's pair on the full arm and on the anonymous arm", async () => {
    const full = first(
      await t.db.insert(organizations).values({ name: "full organization" }).returning(),
    ).id;
    const anonymous = first(
      await t.db.insert(organizations).values({ name: "anonymous organization" }).returning(),
    ).id;
    const pairs = [];
    for (const organizationId of [full, anonymous]) {
      const personId = await personAtVersion1();
      await grantConsent(t.db, {
        personId,
        actorPersonId: personId,
        granteeOrganizationId: full,
        level: "full",
      });
      const read = await readBehindSave(personId, (b) =>
        getCandidateProfileForOrganization(b, { organizationId }, personId),
      );
      pairs.push({
        level: read?.level,
        position: positionOf(read?.resume ?? {}),
        version: read?.version,
      });
    }
    expect(pairs).toEqual([
      { level: "full", position: "v2", version: 2 },
      { level: "anonymous", position: "v2", version: 2 },
    ]);
  });

  it("a person with no version row reads as version 0, and an unknown person as null", async () => {
    const { id } = first(
      await t.db
        .insert(persons)
        .values({ name: "", resume: resumeAt(0) })
        .returning(),
    );
    const organizationId = first(
      await t.db.insert(organizations).values({ name: "organization" }).returning(),
    ).id;
    expect((await getCandidateProfile(t.db, id))?.version).toBe(0);
    expect((await getCandidateProfileForOrganization(t.db, { organizationId }, id))?.version).toBe(
      0,
    );
    const unknown = "00000000-0000-4000-8000-000000000000";
    expect(await getCandidateProfile(t.db, unknown)).toBeNull();
    expect(await getCandidateProfileForOrganization(t.db, { organizationId }, unknown)).toBeNull();
  });
});
