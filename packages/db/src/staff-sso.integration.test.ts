import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { organizations, orgMemberships, persons } from "./schema";
import { provisionStaffSsoFirstSignIn, provisionStaffSsoIdentity } from "./staff-sso";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage at the choke-point seam: SSO JIT provisioning is
 * the third audited membership writer — person find-or-create plus a fixed
 * `role=member` grant, idempotent, never demoting an existing membership.
 */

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
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

async function membershipOf(personId: string) {
  return await t.db
    .select({ role: orgMemberships.role })
    .from(orgMemberships)
    .where(
      and(eq(orgMemberships.organizationId, organizationId), eq(orgMemberships.personId, personId)),
    );
}

describe("provisionStaffSsoIdentity", () => {
  it("creates person + member membership for a new email", async () => {
    const result = await provisionStaffSsoIdentity(t.db, {
      organizationId,
      email: "sso.new@corp.example",
      name: "SSO Newcomer",
    });
    expect(result.personCreated).toBe(true);
    expect(result.membershipCreated).toBe(true);
    const person = first(await t.db.select().from(persons).where(eq(persons.id, result.personId)));
    expect(person.email).toBe("sso.new@corp.example");
    expect(person.name).toBe("SSO Newcomer");
    expect(await membershipOf(result.personId)).toEqual([{ role: "member" }]);
  });

  it("is idempotent: a second run creates nothing new", async () => {
    const input = { organizationId, email: "sso.repeat@corp.example", name: "Repeat" };
    const one = await provisionStaffSsoIdentity(t.db, input);
    const two = await provisionStaffSsoIdentity(t.db, input);
    expect(two.personId).toBe(one.personId);
    expect(two.personCreated).toBe(false);
    expect(two.membershipCreated).toBe(false);
    expect(await t.db.select().from(persons)).toHaveLength(1);
    expect(await membershipOf(one.personId)).toEqual([{ role: "member" }]);
  });

  it("converges two concurrent first sign-ins for one email on one person", async () => {
    const input = { organizationId, email: "sso.race@corp.example", name: "Racer" };
    // When both calls miss the probe, the loser must recover from the unique
    // reject by re-reading the winner's row — neither call may throw.
    const [one, two] = await Promise.all([
      provisionStaffSsoIdentity(t.db, input),
      provisionStaffSsoIdentity(t.db, input),
    ]);
    expect(two.personId).toBe(one.personId);
    expect(await t.db.select().from(persons)).toHaveLength(1);
    expect(await membershipOf(one.personId)).toEqual([{ role: "member" }]);
  });

  it("normalizes the email (trim + lowercase) before the person probe", async () => {
    const lower = await provisionStaffSsoIdentity(t.db, {
      organizationId,
      email: "case@corp.example",
      name: "Case",
    });
    const upper = await provisionStaffSsoIdentity(t.db, {
      organizationId,
      email: "  Case@Corp.Example  ",
      name: "Case",
    });
    expect(upper.personId).toBe(lower.personId);
    expect(upper.personCreated).toBe(false);
  });

  it("reuses an existing person and never demotes an existing role", async () => {
    const personId = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing Admin",
          email: "admin@corp.example",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing Admin" } },
        })
        .returning(),
    ).id;
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId, role: "admin" });

    const result = await provisionStaffSsoIdentity(t.db, {
      organizationId,
      email: "admin@corp.example",
      name: "Existing Admin",
    });
    expect(result.personId).toBe(personId);
    expect(result.personCreated).toBe(false);
    expect(result.membershipCreated).toBe(false);
    expect(await membershipOf(personId)).toEqual([{ role: "admin" }]);
  });

  it("falls back to the email when the IdP sends a blank name", async () => {
    const result = await provisionStaffSsoIdentity(t.db, {
      organizationId,
      email: "blank.name@corp.example",
      name: "   ",
    });
    const person = first(await t.db.select().from(persons).where(eq(persons.id, result.personId)));
    expect(person.name).toBe("blank.name@corp.example");
  });

  it("provisions per-org memberships over ONE service-global person", async () => {
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const a = await provisionStaffSsoIdentity(t.db, {
      organizationId,
      email: "scoped@corp.example",
      name: "Scoped",
    });
    const b = await provisionStaffSsoIdentity(t.db, {
      organizationId: otherOrg,
      email: "scoped@corp.example",
      name: "Scoped",
    });
    // The email resolves to the same person; only the membership is per-org.
    expect(b.personId).toBe(a.personId);
    expect(b.personCreated).toBe(false);
    expect(b.membershipCreated).toBe(true);
    const rows = await t.db
      .select()
      .from(orgMemberships)
      .where(eq(orgMemberships.personId, a.personId));
    expect(rows.map((row) => row.organizationId).sort()).toEqual([organizationId, otherOrg].sort());
  });
});

describe("provisionStaffSsoFirstSignIn", () => {
  async function seedPerson(email: string): Promise<string> {
    return first(
      await t.db
        .insert(persons)
        .values({
          name: "Person",
          email,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Person" } },
        })
        .returning(),
    ).id;
  }

  it("provisions a person who is new to the service", async () => {
    const result = await provisionStaffSsoFirstSignIn(t.db, {
      organizationId,
      email: "new@corp.example",
      name: "New",
    });
    expect(result).toMatchObject({ ok: true, personCreated: true, membershipCreated: true });
    if (!result.ok) throw new Error("unreachable");
    expect(await membershipOf(result.personId)).toEqual([{ role: "member" }]);
  });

  it("provisions a person who holds a seat in the organization and leaves the role of the seat", async () => {
    const personId = await seedPerson("seated@corp.example");
    await t.db.insert(orgMemberships).values({ organizationId, personId, role: "admin" });
    const result = await provisionStaffSsoFirstSignIn(t.db, {
      organizationId,
      email: "seated@corp.example",
      name: "Seated",
    });
    expect(result).toEqual({
      ok: true,
      organizationId,
      personId,
      personCreated: false,
      membershipCreated: false,
    });
    expect(await membershipOf(personId)).toEqual([{ role: "admin" }]);
  });

  it("refuses a person who is in the service without a seat in the organization and writes no seat, a seat elsewhere included", async () => {
    const personId = await seedPerson("unseated@corp.example");
    const elsewhere = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: elsewhere, personId, role: "member" });
    const result = await provisionStaffSsoFirstSignIn(t.db, {
      organizationId,
      email: "  Unseated@Corp.Example ",
      name: "Unseated",
    });
    expect(result).toEqual({ ok: false, reason: "seat_required" });
    expect(await membershipOf(personId)).toEqual([]);
    expect(await t.db.select().from(persons)).toHaveLength(1);
  });
});
