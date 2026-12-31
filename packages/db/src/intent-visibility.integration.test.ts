import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addCandidateRefusal, revokeCandidateRefusal } from "./candidate-refusals";
import {
  intentViewerScopeOf,
  resolveIntentViewerScope,
  resolveIntentViewerScopes,
} from "./intent-visibility";
import { orgMemberships, organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let thirdOrgId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  thirdOrgId = first(await t.db.insert(organizations).values({ name: "org C" }).returning()).id;
});

async function seedPerson(overrides: { name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: overrides.name ?? "Test Person" },
        },
      })
      .returning(),
  );
}

describe("resolveIntentViewerScope", () => {
  it("builds cross_organization scope from memberships and active employer exclusions in the caller transaction", async () => {
    const person = await seedPerson();
    // The person's own-organization membership is the structural employment fact.
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: person.id, role: "member" });
    await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: thirdOrgId,
    });
    // A revoked designation never re-enters the deny set.
    const revocable = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: otherOrganizationId,
    });
    await revokeCandidateRefusal(t.db, {
      personId: person.id,
      refusalId: revocable.id,
    });

    const scope = await withTransaction(t.db, (tx) =>
      resolveIntentViewerScope(tx, { personId: person.id, viewerOrgId: otherOrganizationId }),
    );
    expect(scope).toEqual({
      kind: "cross_organization",
      viewerOrgId: otherOrganizationId,
      employerOrgIds: [organizationId],
      deniedOrgIds: [thirdOrgId],
    });
  });

  it("a NAME-ONLY designation (refused_org_id NULL) enters NO deny set — the scope reads bound rows only", async () => {
    const person = await seedPerson();
    await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: thirdOrgId });
    // A twin spelling of an existing org's name: TWO certain matches keep the
    // typed add unbound, so the words sit next to the bound row untouched.
    await t.db.insert(organizations).values({ name: "organization A" });
    const nameOnly = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "organization A",
    });
    expect(nameOnly.refusedOrgId).toBeNull();

    const expected = {
      kind: "cross_organization" as const,
      viewerOrgId: otherOrganizationId,
      employerOrgIds: [],
      deniedOrgIds: [thirdOrgId],
    };
    const scope = await withTransaction(t.db, (tx) =>
      resolveIntentViewerScope(tx, { personId: person.id, viewerOrgId: otherOrganizationId }),
    );
    expect(scope).toEqual(expected);

    const scopes = await resolveIntentViewerScopes(t.db, {
      personIds: [person.id],
      viewerOrgId: otherOrganizationId,
    });
    expect(scopes.get(person.id)).toEqual(expected);
  });

  it("resolves empty sets for a person with no memberships and no designations", async () => {
    const person = await seedPerson();
    const scope = await withTransaction(t.db, (tx) =>
      resolveIntentViewerScope(tx, { personId: person.id, viewerOrgId: otherOrganizationId }),
    );
    expect(scope).toEqual({
      kind: "cross_organization",
      viewerOrgId: otherOrganizationId,
      employerOrgIds: [],
      deniedOrgIds: [],
    });
  });
});

describe("resolveIntentViewerScopes (batch)", () => {
  it("resolves the surfaced set in one call and agrees per person with the singular resolver", async () => {
    const employee = await seedPerson({ name: "Employee" });
    const denier = await seedPerson({ name: "Denier" });
    const plain = await seedPerson({ name: "Plain" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employee.id, role: "member" });
    await addCandidateRefusal(t.db, {
      personId: denier.id,
      refusedOrgId: organizationId,
    });
    // A revoked designation never re-enters the deny set (same rule as singular).
    const revocable = await addCandidateRefusal(t.db, {
      personId: denier.id,
      refusedOrgId: thirdOrgId,
    });
    await revokeCandidateRefusal(t.db, {
      personId: denier.id,
      refusalId: revocable.id,
    });

    const personIds = [employee.id, denier.id, plain.id];
    const scopes = await resolveIntentViewerScopes(t.db, {
      personIds,
      viewerOrgId: organizationId,
    });
    // EVERY requested id has an entry — the map's guarantee call sites rely on.
    expect([...scopes.keys()].sort()).toEqual([...personIds].sort());
    expect(scopes.get(employee.id)).toEqual({
      kind: "cross_organization",
      viewerOrgId: organizationId,
      employerOrgIds: [organizationId],
      deniedOrgIds: [],
    });
    expect(scopes.get(denier.id)).toEqual({
      kind: "cross_organization",
      viewerOrgId: organizationId,
      employerOrgIds: [],
      deniedOrgIds: [organizationId],
    });
    expect(scopes.get(plain.id)).toEqual({
      kind: "cross_organization",
      viewerOrgId: organizationId,
      employerOrgIds: [],
      deniedOrgIds: [],
    });
    for (const personId of personIds) {
      const singular = await withTransaction(t.db, (tx) =>
        resolveIntentViewerScope(tx, { personId, viewerOrgId: organizationId }),
      );
      expect(scopes.get(personId)).toEqual(singular);
    }
  });

  it("deduplicates requested ids and returns an empty map for an empty set without touching the db", async () => {
    const person = await seedPerson();
    const scopes = await resolveIntentViewerScopes(t.db, {
      personIds: [person.id, person.id],
      viewerOrgId: otherOrganizationId,
    });
    expect(scopes.size).toBe(1);
    expect(
      await resolveIntentViewerScopes(t.db, { personIds: [], viewerOrgId: otherOrganizationId }),
    ).toEqual(new Map());
  });

  it("intentViewerScopeOf returns the resolved scope and throws loud on an unresolved person", async () => {
    const person = await seedPerson();
    const scopes = await resolveIntentViewerScopes(t.db, {
      personIds: [person.id],
      viewerOrgId: otherOrganizationId,
    });
    expect(intentViewerScopeOf(scopes, person.id)).toEqual(scopes.get(person.id));
    expect(() => intentViewerScopeOf(scopes, "99999999-9999-4999-8999-999999999999")).toThrow(
      /intent viewer scope missing/,
    );
  });
});
