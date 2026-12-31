import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { candidateAuthUsers, organizations, orgMemberships, persons } from "./schema";
import { hasCandidateAccount, listSoleAdminOrganizations } from "./self-erasure-eligibility";
import { createTestDb, first, truncateAll, type TestDb } from "./testing/harness";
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

async function seedPerson(name: string): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        email: `${name}-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
      })
      .returning(),
  ).id;
}

describe("hasCandidateAccount", () => {
  it("checks candidate_auth_users presence independently of resume presence", async () => {
    // BOTH persons carry a resume (invitation acceptance always creates a
    // candidate profile), so the predicate must not read profile presence.
    const orgOnly = await seedPerson("orgonly");
    const dual = await seedPerson("dual");
    await t.db
      .insert(candidateAuthUsers)
      .values({ name: "dual", email: `dual-${randomUUID()}@example.com`, personId: dual });

    expect(await hasCandidateAccount(t.db, orgOnly)).toBe(false);
    expect(await hasCandidateAccount(t.db, dual)).toBe(true);
  });
});

describe("listSoleAdminOrganizations", () => {
  it("detects sole administrators in other organizations beyond the local lastAdmin check", async () => {
    const person = await seedPerson("admin");
    const peer = await seedPerson("peer");
    const [sharedOrg, soloOrg, memberOrg] = (
      await t.db
        .insert(organizations)
        .values([
          { name: "Joint Admin Organization" },
          { name: "Sole Admin Organization" },
          { name: "Member Organization" },
        ])
        .returning()
    ).map((row) => row.id);
    const isSeedFailed =
      sharedOrg === undefined || soloOrg === undefined || memberOrg === undefined;
    if (isSeedFailed) {
      throw new Error("seed failed");
    }
    await t.db.insert(orgMemberships).values([
      // Shared admin seat: a second admin exists, so NOT sole.
      { organizationId: sharedOrg, personId: person, role: "admin" },
      { organizationId: sharedOrg, personId: peer, role: "admin" },
      // Sole admin elsewhere: the case the session-org lastAdmin flag misses.
      { organizationId: soloOrg, personId: person, role: "admin" },
      { organizationId: soloOrg, personId: peer, role: "member" },
      // Plain membership: role != admin never blocks.
      { organizationId: memberOrg, personId: person, role: "member" },
      { organizationId: memberOrg, personId: peer, role: "admin" },
    ]);

    expect(await listSoleAdminOrganizations(t.db, person)).toEqual([
      { organizationId: soloOrg, name: "Sole Admin Organization" },
    ]);
    // The peer is memberOrg's sole admin — each person gets their own sweep.
    expect(await listSoleAdminOrganizations(t.db, peer)).toEqual([
      { organizationId: memberOrg, name: "Member Organization" },
    ]);
  });

  it("returns sole-admin organizations in name order or an empty list", async () => {
    const person = await seedPerson("multi");
    expect(await listSoleAdminOrganizations(t.db, person)).toEqual([]);

    const [orgB, orgA] = (
      await t.db
        .insert(organizations)
        .values([{ name: "b-organization" }, { name: "a-organization" }])
        .returning()
    ).map((row) => row.id);
    if (orgA === undefined || orgB === undefined) throw new Error("seed failed");
    await t.db.insert(orgMemberships).values([
      { organizationId: orgA, personId: person, role: "admin" },
      { organizationId: orgB, personId: person, role: "admin" },
    ]);
    expect((await listSoleAdminOrganizations(t.db, person)).map((row) => row.name)).toEqual([
      "a-organization",
      "b-organization",
    ]);
  });
});
