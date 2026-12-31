import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { organizations, orgMemberships, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import {
  getTrustedIssuer,
  listTrustedIssuers,
  removeTrustedIssuer,
  TrustedIssuerRefusedError,
  upsertTrustedIssuer,
} from "./trusted-issuers";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of the `trusted_issuers` choke points per ADR-0056:
 * admin-gated writes, upsert
 * semantics under `UNIQUE(organization_id, issuer_ref)`, and organization isolation.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(TrustedIssuerRefusedError);
  expect((error as TrustedIssuerRefusedError).reason).toBe(reason);
}

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;
let adminId: string;
let memberId: string;
let outsiderId: string;

const context = () => ({ organizationId });

const ISSUER = "did:web:issuer.example.com";

async function seedPerson(name: string) {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
  adminId = (await seedPerson("Admin")).id;
  memberId = (await seedPerson("Member")).id;
  outsiderId = (await seedPerson("Outsider")).id;
  await t.db.insert(orgMemberships).values([
    { organizationId: organizationId, personId: adminId, role: "admin" },
    { organizationId: organizationId, personId: memberId, role: "member" },
  ]);
});

function upsertInput(overrides: Record<string, unknown> = {}) {
  return {
    actorPersonId: adminId,
    issuerRef: ISSUER,
    displayName: "Test Issuer",
    trustLevel: "authoritative" as const,
    ...overrides,
  };
}

describe("upsertTrustedIssuer", () => {
  it("admin registers an issuer; it lists and gates", async () => {
    const created = await upsertTrustedIssuer(t.db, context(), upsertInput());
    expect(created.issuerRef).toBe(ISSUER);
    expect(created.trustLevel).toBe("authoritative");
    expect(created.displayName).toBe("Test Issuer");

    const listed = await listTrustedIssuers(t.db, context());
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);

    const gate = await getTrustedIssuer(t.db, context(), ISSUER);
    expect(gate).toEqual({ trustLevel: "authoritative" });
  });

  it("re-registering the same issuerRef updates in place (UNIQUE upsert)", async () => {
    const created = await upsertTrustedIssuer(t.db, context(), upsertInput());
    const updated = await upsertTrustedIssuer(
      t.db,
      context(),
      upsertInput({ displayName: "Rename", trustLevel: "trusted" }),
    );
    expect(updated.id).toBe(created.id);
    expect(updated.displayName).toBe("Rename");
    expect(updated.trustLevel).toBe("trusted");
    expect(await listTrustedIssuers(t.db, context())).toHaveLength(1);
  });

  it("refuses not_org_admin for a member, a non-member, and a garbage actor — zero writes", async () => {
    await expectRefusal(
      upsertTrustedIssuer(t.db, context(), upsertInput({ actorPersonId: memberId })),
      "not_org_admin",
    );
    await expectRefusal(
      upsertTrustedIssuer(t.db, context(), upsertInput({ actorPersonId: outsiderId })),
      "not_org_admin",
    );
    await expectRefusal(
      upsertTrustedIssuer(
        t.db,
        context(),
        upsertInput({ actorPersonId: "99999999-9999-4999-8999-999999999999" }),
      ),
      "not_org_admin",
    );
    expect(await listTrustedIssuers(t.db, context())).toHaveLength(0);
  });
});

describe("removeTrustedIssuer", () => {
  it("admin removes; the registry gate closes again", async () => {
    await upsertTrustedIssuer(t.db, context(), upsertInput());
    await removeTrustedIssuer(t.db, context(), { actorPersonId: adminId, issuerRef: ISSUER });
    expect(await listTrustedIssuers(t.db, context())).toHaveLength(0);
    expect(await getTrustedIssuer(t.db, context(), ISSUER)).toBeNull();
  });

  it("refuses not_org_admin for a member", async () => {
    await upsertTrustedIssuer(t.db, context(), upsertInput());
    await expectRefusal(
      removeTrustedIssuer(t.db, context(), { actorPersonId: memberId, issuerRef: ISSUER }),
      "not_org_admin",
    );
    expect(await listTrustedIssuers(t.db, context())).toHaveLength(1);
  });

  it("refuses trusted_issuer_not_found for an unregistered issuerRef", async () => {
    await expectRefusal(
      removeTrustedIssuer(t.db, context(), {
        actorPersonId: adminId,
        issuerRef: "https://never-registered.example.com",
      }),
      "trusted_issuer_not_found",
    );
  });
});

describe("organization isolation", () => {
  it("organization A's registry is invisible under organization B", async () => {
    await upsertTrustedIssuer(t.db, context(), upsertInput());

    const otherAdmin = await seedPerson("Other Admin");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: otherAdmin.id, role: "admin" });

    const otherContext = { organizationId: otherOrganizationId };
    expect(await listTrustedIssuers(t.db, otherContext)).toHaveLength(0);
    expect(await getTrustedIssuer(t.db, otherContext, ISSUER)).toBeNull();
    // B removing A's issuer refuses (no cross-organization existence oracle).
    await expectRefusal(
      removeTrustedIssuer(t.db, otherContext, { actorPersonId: otherAdmin.id, issuerRef: ISSUER }),
      "trusted_issuer_not_found",
    );
    // Both organizations can register the same issuer at different levels.
    const otherEntry = await upsertTrustedIssuer(t.db, otherContext, {
      actorPersonId: otherAdmin.id,
      issuerRef: ISSUER,
      displayName: "same issuer, other organization",
      trustLevel: "trusted",
    });
    expect(otherEntry.trustLevel).toBe("trusted");
    expect(await getTrustedIssuer(t.db, context(), ISSUER)).toEqual({
      trustLevel: "authoritative",
    });
  });
});
