import {
  type AccountCommit,
  accountAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import type { CandidateProfile } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { ZodError } from "zod";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addCandidateRefusal, listCandidateRefusals } from "./candidate-refusals";
import {
  addOrgMember,
  AlreadyOrgMemberError,
  changeOrgMemberRole,
  getOrganization,
  getOrgMembership,
  getSharingRequestStages,
  keepStaffLoginOnlyWithRosterRow,
  LastAdminError,
  leaveOrganization,
  listOrgMemberPersonIds,
  listOrgMembers,
  listOrgMembersPage,
  markStaffOnboarded,
  mintStaffCredentialAccount,
  NotOrgAdminError,
  ORG_MEMBER_KEYED_LOOKUP_MAX_IDS,
  OrgMemberNotFoundError,
  removeOrgMember,
  renameOrganization,
  listNearOrganizationsByName,
  resolveOrganizationsByName,
  searchOrganizations,
  setSharingRequestStages,
  setStaffTwoFactorRequirement,
} from "./org";
import {
  candidateAuthUsers,
  jobs,
  materialRequests,
  notificationDeliveries,
  organizationKnownNames,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
  staffAuthAccounts,
  staffAuthPasskeys,
  staffAuthSessions,
  staffAuthTwoFactors,
  staffAuthUsers,
} from "./schema";
import { isUniqueViolation } from "./pg-errors";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage of org profile and membership choke points per
 * ADR-0056.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
}

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // Explicit opt-out: the column defaults to true; these fixtures
  // pin false so the getOrganization assertions double as proof that an
  // explicit opt-out survives the default change.
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization A", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  otherOrganizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "organization B", requireStaffTwoFactor: false })
      .returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string; email?: string | null } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        email: overrides.email ?? null,
        resume: resume as CandidateProfile,
      })
      .returning(),
  );
}

async function seedAdmin(email: string) {
  return await addOrgMember(t.db, context(), { email, name: "Admin", role: "admin" });
}

async function membershipRows(organization = organizationId) {
  return await t.db
    .select()
    .from(orgMemberships)
    .where(eq(orgMemberships.organizationId, organization));
}

async function personRows() {
  return await t.db.select().from(persons);
}

describe("getOrganization / renameOrganization", () => {
  it("returns the organization's own org profile", async () => {
    expect(await getOrganization(t.db, context())).toEqual({
      id: organizationId,
      name: "organization A",
      requireStaffTwoFactor: false,
    });
  });

  it("persists a valid rename (trimmed) and bumps nothing else", async () => {
    const renamed = await renameOrganization(t.db, context(), { name: "  Acme Recruiting  " });
    expect(renamed).toEqual({ id: organizationId, name: "Acme Recruiting" });
    expect(await getOrganization(t.db, context())).toEqual({
      id: organizationId,
      name: "Acme Recruiting",
      requireStaffTwoFactor: false,
    });
    // The other organization is untouched.
    expect(await getOrganization(t.db, otherContext())).toEqual({
      id: otherOrganizationId,
      name: "organization B",
      requireStaffTwoFactor: false,
    });
  });

  it("runs the late certain match in the rename's own transaction: a name-only refusal row spelling the new name binds here, and the return shape stays {id, name}", async () => {
    const person = await seedPerson();
    const row = await addCandidateRefusal(t.db, {
      personId: person.id,
      companyName: "Acme Recruiting",
    });
    expect(row.refusedOrgId).toBeNull();

    const renamed = await renameOrganization(t.db, context(), { name: "Acme Recruiting" });
    expect(renamed).toEqual({ id: organizationId, name: "Acme Recruiting" });
    expect((await listCandidateRefusals(t.db, person.id)).map((r) => r.refusedOrgId)).toEqual([
      organizationId,
    ]);
  });

  it("rejects an empty (or whitespace-only) name with no write", async () => {
    await expect(renameOrganization(t.db, context(), { name: "   " })).rejects.toThrow();
    expect(await getOrganization(t.db, context())).toEqual({
      id: organizationId,
      name: "organization A",
      requireStaffTwoFactor: false,
    });
  });

  it("an INSERT without requireStaffTwoFactor defaults to enforce (secure by default)", async () => {
    const defaulted = first(
      await t.db.insert(organizations).values({ name: "defaulted org" }).returning(),
    );
    expect(await getOrganization(t.db, { organizationId: defaulted.id })).toEqual({
      id: defaulted.id,
      name: "defaulted org",
      requireStaffTwoFactor: true,
    });
    // The fixture rows above opted out explicitly — the default never
    // overrides an explicit false (no backfill semantics).
    expect(await getOrganization(t.db, context())).toMatchObject({
      requireStaffTwoFactor: false,
    });
  });
});

function expectRefusedByGlobalUnique(error: unknown) {
  const chain: string[] = [];
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    chain.push(cursor.message);
  }
  expect(chain.join(" | ")).toMatch(/persons_email_unique/);
}

describe("addOrgMember", () => {
  it("creates exactly one person + one membership for a new email (version-1 profile, sign-in parity)", async () => {
    const result = await addOrgMember(t.db, context(), {
      email: "new@corp.example",
      name: "New Staff",
      role: "member",
    });
    expect(result.personCreated).toBe(true);
    expect(result.role).toBe("member");
    const people = await personRows();
    expect(people).toHaveLength(1);
    expect(people[0]?.email).toBe("new@corp.example");
    // Organization-side creation carries no mobility default: staff must not
    // derive openToWork (the closed-member search exclusion depends on it).
    expect((people[0]!.resume as CandidateProfile).mobility).toBeUndefined();
    expect((people[0]!.resume as CandidateProfile).openToWork).toBeFalsy();
    // The same path sign-in uses: a version-1 profile row exists, so the
    // later dev-grade sign-in with this email finds THIS person.
    const versions = await t.db
      .select()
      .from(profileVersions)
      .where(eq(profileVersions.personId, result.personId));
    expect(versions.map((v) => v.version)).toEqual([1]);
    expect(await membershipRows()).toHaveLength(1);
  });

  it("re-adding the same email refuses (AlreadyOrgMemberError) with no new rows", async () => {
    await addOrgMember(t.db, context(), { email: "a@corp.example", name: "A", role: "admin" });
    await expectError(
      addOrgMember(t.db, context(), { email: "a@corp.example", name: "A", role: "member" }),
      AlreadyOrgMemberError,
    );
    expect(await personRows()).toHaveLength(1);
    const rows = await membershipRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.role).toBe("admin"); // the refusal wrote nothing
  });

  it("the same email resolves to the SAME person — identity is service-global", async () => {
    const existing = await seedPerson({ email: "same@corp.example" });
    const result = await addOrgMember(t.db, context(), {
      email: "same@corp.example",
      name: "Local",
      role: "member",
    });
    expect(result.personCreated).toBe(false);
    expect(result.personId).toBe(existing.id);
    expect(await membershipRows()).toHaveLength(1);
    expect(await getOrgMembership(t.db, context(), { personId: existing.id })).toMatchObject({
      role: "member",
    });
    expect((await personRows()).filter((p) => p.email === "same@corp.example")).toHaveLength(1);
    // A raw duplicate insert is refused by the global unique.
    const error = await t.db
      .insert(persons)
      .values({ name: "Dup", email: "same@corp.example", resume: resume as CandidateProfile })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expectRefusedByGlobalUnique(error);
  });

  it("rejects a role outside the vocabulary with no write", async () => {
    await expect(
      addOrgMember(t.db, context(), { email: "x@corp.example", name: "X", role: "owner" }),
    ).rejects.toThrow();
    expect(await personRows()).toHaveLength(0);
    expect(await membershipRows()).toHaveLength(0);
  });

  it("stores a mixed-case email lowercased to preserve the persons.email invariant", async () => {
    const result = await addOrgMember(t.db, context(), {
      email: "Foo@Bar.com",
      name: "Mixed Case",
      role: "member",
    });
    expect(result.personCreated).toBe(true);
    const people = await personRows();
    expect(people).toHaveLength(1);
    expect(people[0]?.email).toBe("foo@bar.com");
  });

  it("finds the existing lowercase person for a mixed-case email without duplicating it", async () => {
    const person = await seedPerson({ email: "foo@bar.com" });
    const result = await addOrgMember(t.db, context(), {
      email: "FOO@bar.com",
      name: "Ignored For Existing",
      role: "member",
    });
    expect(result.personCreated).toBe(false);
    expect(result.personId).toBe(person.id);
    expect(await personRows()).toHaveLength(1);
    expect(await getOrgMembership(t.db, context(), { personId: person.id })).toMatchObject({
      role: "member",
    });
  });
});

describe("mintStaffCredentialAccount", () => {
  const email = "staff@example.com";

  async function staffUserRows() {
    return await t.db.select().from(staffAuthUsers);
  }
  async function staffAccountRows() {
    return await t.db.select().from(staffAuthAccounts);
  }
  /** A person on the organization's roster — the only kind the verb writes a login for. */
  async function seedRosterPerson(organization = organizationId) {
    const added = await addOrgMember(
      t.db,
      { organizationId: organization },
      { email, name: "Test Person", role: "member" },
    );
    return { id: added.personId };
  }

  it("mints the staff user + credential account pair in one call (requirePasswordChange as passed)", async () => {
    const person = await seedRosterPerson();
    const minted = await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: person.id,
      name: "Op Admin",
      email,
      passwordHash: "scrypt-hash-original",
      requirePasswordChange: true,
    });
    expect(minted.created).toBe(true);

    const users = await staffUserRows();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      id: minted.staffUserId,
      organizationId,
      personId: person.id,
      name: "Op Admin",
      email,
      emailVerified: true,
      requirePasswordChange: true,
    });
    const accounts = await staffAccountRows();
    expect(accounts).toHaveLength(1);
    // The scrypt hash is stored verbatim — hashing stays with the caller.
    expect(accounts[0]).toMatchObject({
      userId: minted.staffUserId,
      accountId: minted.staffUserId,
      providerId: "credential",
      password: "scrypt-hash-original",
    });
  });

  it("requirePasswordChange omitted falls to the column default (false)", async () => {
    const person = await seedRosterPerson();
    await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: person.id,
      name: "Seeded Staff",
      email,
      passwordHash: "scrypt-hash-seed",
    });
    const users = await staffUserRows();
    expect(users[0]?.requirePasswordChange).toBe(false);
  });

  it("an existing (organization, email) staff user returns created: false with zero writes", async () => {
    const person = await seedRosterPerson();
    const initial = await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: person.id,
      name: "Original Name",
      email,
      passwordHash: "scrypt-hash-original",
      requirePasswordChange: true,
    });

    const again = await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: person.id,
      name: "Different Name",
      email,
      passwordHash: "scrypt-hash-DIFFERENT",
    });
    expect(again).toEqual({ staffUserId: initial.staffUserId, created: false });

    // Both tables untouched: the password is structurally never overwritten
    // (the bootstrap-admin re-run invariant), and no second pair appears.
    const users = await staffUserRows();
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({ name: "Original Name", requirePasswordChange: true });
    const accounts = await staffAccountRows();
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.password).toBe("scrypt-hash-original");
  });

  it("the existence check is org-scoped: another organization's same email is never a silent skip", async () => {
    const person = await seedRosterPerson();
    await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: person.id,
      name: "Org A Staff",
      email,
      passwordHash: "scrypt-hash-a",
    });
    await seedRosterPerson(otherOrganizationId);
    // Staff emails are unique across organizations, so this mint is refused.
    await expect(
      mintStaffCredentialAccount(t.db, {
        organizationId: otherOrganizationId,
        personId: person.id,
        name: "Org B Staff",
        email,
        passwordHash: "scrypt-hash-b",
      }),
    ).rejects.toSatisfy((error) => isUniqueViolation(error, "staff_auth_users_email_unique"));
    expect(await staffUserRows()).toHaveLength(1);
    expect(await staffAccountRows()).toHaveLength(1);
  });

  it("writes nothing for a person who is not on the roster: removed before the mint is the typed refusal", async () => {
    const person = await seedRosterPerson();
    await removeOrgMember(t.db, context(), { personId: person.id });

    await expectError(
      mintStaffCredentialAccount(t.db, {
        organizationId,
        personId: person.id,
        name: "Removed",
        email,
        passwordHash: "scrypt-hash",
      }),
      OrgMemberNotFoundError,
    );
    expect(await staffUserRows()).toHaveLength(0);
    expect(await staffAccountRows()).toHaveLength(0);
  });

  it("holds the roster row until it commits: a removal started meanwhile waits, then takes the login with the membership", async () => {
    const person = await seedRosterPerson();
    async function lockWaiters(): Promise<number> {
      const result = await t.other.execute(
        sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      return Number(result.rows[0]?.n ?? 0);
    }

    let removalSettled = false;
    let removal: Promise<void> | undefined;
    let removalWaited = false;
    await withTransaction(t.db, async (tx) => {
      await mintStaffCredentialAccount(tx, {
        organizationId,
        personId: person.id,
        name: "Held",
        email,
        passwordHash: "scrypt-hash",
      });
      // The mint's transaction is still open. The removal runs on another
      // pool's connection and has to stop at the roster row.
      removal = removeOrgMember(t.other, context(), { personId: person.id }).finally(() => {
        removalSettled = true;
      });
      const deadline = Date.now() + 15_000;
      while (!removalSettled && (await lockWaiters()) === 0) {
        if (Date.now() > deadline) throw new Error("the removal neither finished nor waited");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      removalWaited = !removalSettled;
    });
    await removal;

    expect(await staffUserRows()).toHaveLength(0);
    expect(await staffAccountRows()).toHaveLength(0);
    expect(await membershipRows()).toHaveLength(0);
    expect(removalWaited).toBe(true);
  });
});

describe("keepStaffLoginOnlyWithRosterRow", () => {
  it("keeps a login whose person is on the roster, and deletes one whose roster row is gone together with its account", async () => {
    const added = await addOrgMember(t.db, context(), {
      email: "jit@example.com",
      name: "JIT",
      role: "member",
    });
    const minted = await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: added.personId,
      name: "JIT",
      email: "jit@example.com",
      passwordHash: "scrypt-hash",
    });
    expect(
      await keepStaffLoginOnlyWithRosterRow(t.db, { staffUserId: minted.staffUserId }),
    ).toEqual({ kept: true });
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);

    // The roster row alone goes, the way a login written behind a removal is left.
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, added.personId));
    expect(
      await keepStaffLoginOnlyWithRosterRow(t.db, { staffUserId: minted.staffUserId }),
    ).toEqual({ kept: false });
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthAccounts)).toHaveLength(0);

    // Already gone: nothing to delete, same answer.
    expect(
      await keepStaffLoginOnlyWithRosterRow(t.db, { staffUserId: minted.staffUserId }),
    ).toEqual({ kept: false });
  });
});

describe("getOrgMembership", () => {
  it("returns the member role and a null onboardedAt for a fresh membership", async () => {
    const { personId } = await seedAdmin("admin@corp.example");
    expect(await getOrgMembership(t.db, context(), { personId })).toEqual({
      role: "admin",
      onboardedAt: null,
    });
  });

  it("returns null for non-member, nonexistent, and cross-organization persons alike (no existence oracle)", async () => {
    const nonMember = await seedPerson();
    const foreignAdmin = await addOrgMember(t.db, otherContext(), {
      email: "foreign@corp.example",
      name: "Foreign",
      role: "admin",
    });
    expect(await getOrgMembership(t.db, context(), { personId: nonMember.id })).toBeNull();
    expect(await getOrgMembership(t.db, context(), { personId: crypto.randomUUID() })).toBeNull();
    expect(await getOrgMembership(t.db, context(), { personId: foreignAdmin.personId })).toBeNull();
  });
});

describe("markStaffOnboarded", () => {
  it("announces just the first committed membership update", async () => {
    const hook = oneAfterCommitHook<AccountCommit>();
    onTestFinished(restoreCommunityEdition);
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(accountAfterCommitSlot, [hook]);
    });
    const { personId } = await addOrgMember(t.db, context(), {
      email: "once@corp.example",
      name: "Member",
      role: "member",
    });
    const operation = {};
    await markStaffOnboarded(t.db, otherContext(), { personId });
    await expect(
      t.db.transaction(async (tx) => {
        await markStaffOnboarded(tx, context(), { personId });
        throw new Error("cancel");
      }),
    ).rejects.toThrow("cancel");
    await markStaffOnboarded(t.db, context(), { personId, operation });
    await markStaffOnboarded(t.db, context(), { personId });
    expect(hook.calls).toEqual([
      {
        event: "staff_onboarded",
        realm: "staff",
        personId,
        organizationId: context().organizationId,
        membershipId: expect.any(String),
        writtenAt: expect.any(String),
        operation,
      },
    ]);
    expect(hook.calls[0]?.operation).toBe(operation);
  });
  it("fills onboarded_at once and keeps the first-pass time on a second call (idempotent)", async () => {
    const member = await addOrgMember(t.db, context(), {
      email: "seen@corp.example",
      name: "Seen",
      role: "member",
    });
    await markStaffOnboarded(t.db, context(), { personId: member.personId });
    const afterFirst = await getOrgMembership(t.db, context(), { personId: member.personId });
    expect(afterFirst?.onboardedAt).toBeInstanceOf(Date);

    await markStaffOnboarded(t.db, context(), { personId: member.personId });
    const afterSecond = await getOrgMembership(t.db, context(), { personId: member.personId });
    expect(afterSecond?.onboardedAt?.getTime()).toBe(afterFirst?.onboardedAt?.getTime());
  });

  it("missing membership is a silent no-op: cross-organization, nonexistent, and non-member alike (no existence oracle, no write)", async () => {
    const foreign = await addOrgMember(t.db, otherContext(), {
      email: "foreign-seen@corp.example",
      name: "Foreign",
      role: "member",
    });
    const nonMember = await seedPerson();
    await markStaffOnboarded(t.db, context(), { personId: foreign.personId });
    await markStaffOnboarded(t.db, context(), { personId: nonMember.id });
    await markStaffOnboarded(t.db, context(), { personId: crypto.randomUUID() });
    // The foreign organization's row stays untouched — the writer is organization-scoped.
    const foreignRow = await getOrgMembership(t.db, otherContext(), {
      personId: foreign.personId,
    });
    expect(foreignRow?.onboardedAt).toBeNull();
  });
});

describe("listOrgMembers", () => {
  it("lists the organization's members with person fields in (created_at, id) order — never the other organization's", async () => {
    const admin = await seedAdmin("admin@corp.example");
    const member = await addOrgMember(t.db, context(), {
      email: "member@corp.example",
      name: "Member One",
      role: "member",
    });
    await addOrgMember(t.db, otherContext(), {
      email: "foreign@corp.example",
      name: "Foreign",
      role: "admin",
    });
    const entries = await listOrgMembers(t.db, context());
    expect(entries.map((e) => e.personId)).toEqual([admin.personId, member.personId]);
    expect(entries[1]).toMatchObject({
      name: "Member One",
      email: "member@corp.example",
      role: "member",
    });
    expect(entries[0]?.createdAt).toBeInstanceOf(Date);
  });
});

describe("listOrgMembersPage", () => {
  it("pages the (created_at, id) ascending order by offset, with same-transaction totals and tab counts", async () => {
    const admin = await seedAdmin("admin@corp.example");
    const members = [];
    for (let i = 0; i < 5; i += 1) {
      members.push(
        await addOrgMember(t.db, context(), {
          email: `member-${i}@corp.example`,
          name: `Member ${i}`,
          role: "member",
        }),
      );
    }
    await addOrgMember(t.db, otherContext(), {
      email: "foreign@corp.example",
      name: "Foreign",
      role: "admin",
    });

    const page1 = await listOrgMembersPage(t.db, context(), { limit: 3 });
    expect(page1.rows).toHaveLength(3);
    expect(page1.total).toBe(6);
    expect(page1.memberCount).toBe(6);
    expect(page1.adminCount).toBe(1);
    // An absent offset is the first page.
    expect(await listOrgMembersPage(t.db, context(), { limit: 3, offset: 0 })).toEqual(page1);

    const page2 = await listOrgMembersPage(t.db, context(), { limit: 3, offset: 3 });
    expect(page2.rows).toHaveLength(3);
    expect(page2.total).toBe(6);

    // Past the end: no rows, and the total is still the true one.
    const past = await listOrgMembersPage(t.db, context(), { limit: 3, offset: 6 });
    expect(past.rows).toEqual([]);
    expect(past.total).toBe(6);
    expect(past.memberCount).toBe(6);

    // The two pages concatenate to exactly the full-list total order.
    const full = await listOrgMembers(t.db, context());
    expect([...page1.rows, ...page2.rows].map((row) => row.personId)).toEqual(
      full.map((row) => row.personId),
    );
    expect(full.map((row) => row.personId)).toEqual([
      admin.personId,
      ...members.map((m) => m.personId),
    ]);

    // An offset that is no row count, and a silly limit, are RangeErrors.
    for (const offset of [-1, 1.5, Number.NaN]) {
      await expect(
        listOrgMembersPage(t.db, context(), { limit: 3, offset }),
      ).rejects.toBeInstanceOf(RangeError);
    }
    await expect(listOrgMembersPage(t.db, context(), { limit: 0 })).rejects.toBeInstanceOf(
      RangeError,
    );
  });

  it("filters by case-insensitive name/email substring and exact role — combined — while tab counts stay unfiltered", async () => {
    await seedAdmin("admin@corp.example");
    await addOrgMember(t.db, context(), {
      email: "suzuki.hanako@corp.example",
      name: "Hana Suzuki",
      role: "member",
    });
    await addOrgMember(t.db, context(), {
      email: "SATO.Taro@corp.example",
      name: "Taro Sato",
      role: "evaluator",
    });

    // Name substring; the email search below proves the case fold.
    const byName = await listOrgMembersPage(t.db, context(), { limit: 20, q: "Hana" });
    expect(byName.rows.map((row) => row.name)).toEqual(["Hana Suzuki"]);
    expect(byName.total).toBe(1);
    expect(byName.memberCount).toBe(3);
    expect(byName.adminCount).toBe(1);

    // Email substring, case-insensitive both ways.
    const byEmail = await listOrgMembersPage(t.db, context(), { limit: 20, q: "sato.TARO" });
    expect(byEmail.rows.map((row) => row.name)).toEqual(["Taro Sato"]);

    // Role filter alone, and combined with q.
    const byRole = await listOrgMembersPage(t.db, context(), { limit: 20, role: "evaluator" });
    expect(byRole.rows.map((row) => row.name)).toEqual(["Taro Sato"]);
    expect(byRole.total).toBe(1);
    const combined = await listOrgMembersPage(t.db, context(), {
      limit: 20,
      q: "corp.example",
      role: "member",
    });
    expect(combined.rows.map((row) => row.name)).toEqual(["Hana Suzuki"]);
    expect(combined.total).toBe(1);

    // A LIKE metacharacter is a literal, never a wildcard.
    const literal = await listOrgMembersPage(t.db, context(), { limit: 20, q: "%" });
    expect(literal.total).toBe(0);
  });
});

describe("listOrgMemberPersonIds", () => {
  it("returns exactly the member subset; unknown and cross-organization ids silently omitted; [] touches nothing; over the bound refuses with RangeError", async () => {
    const member = await addOrgMember(t.db, context(), {
      email: "member@corp.example",
      name: "Member One",
      role: "member",
    });
    const nonMember = await seedPerson({ name: "Candidate" });
    const foreign = await addOrgMember(t.db, otherContext(), {
      email: "foreign@corp.example",
      name: "Foreign",
      role: "admin",
    });

    expect(
      await listOrgMemberPersonIds(t.db, context(), [
        member.personId,
        nonMember.id,
        foreign.personId, // cross-organization member — invisible, no oracle
        crypto.randomUUID(), // unknown — silently omitted
      ]),
    ).toEqual([member.personId]);

    expect(await listOrgMemberPersonIds(t.db, context(), [])).toEqual([]);

    const tooMany = Array.from({ length: ORG_MEMBER_KEYED_LOOKUP_MAX_IDS + 1 }, () =>
      crypto.randomUUID(),
    );
    await expect(listOrgMemberPersonIds(t.db, context(), tooMany)).rejects.toBeInstanceOf(
      RangeError,
    );
  });
});

describe("changeOrgMemberRole", () => {
  it("updates the role in place (one row, no history)", async () => {
    await seedAdmin("admin@corp.example");
    const member = await addOrgMember(t.db, context(), {
      email: "m@corp.example",
      name: "M",
      role: "member",
    });
    const updated = await changeOrgMemberRole(t.db, context(), {
      personId: member.personId,
      role: "admin",
    });
    expect(updated).toEqual({ personId: member.personId, role: "admin" });
    expect(await membershipRows()).toHaveLength(2);
    expect(await getOrgMembership(t.db, context(), { personId: member.personId })).toMatchObject({
      role: "admin",
    });
  });

  it("refuses to demote the sole admin (LastAdminError) with no write", async () => {
    const admin = await seedAdmin("admin@corp.example");
    await addOrgMember(t.db, context(), { email: "m@corp.example", name: "M", role: "member" });
    await expectError(
      changeOrgMemberRole(t.db, context(), { personId: admin.personId, role: "member" }),
      LastAdminError,
    );
    expect(await getOrgMembership(t.db, context(), { personId: admin.personId })).toMatchObject({
      role: "admin",
    });
  });

  it("with two admins, demoting one succeeds", async () => {
    const a = await seedAdmin("a@corp.example");
    await seedAdmin("b@corp.example");
    await changeOrgMemberRole(t.db, context(), { personId: a.personId, role: "member" });
    expect(await getOrgMembership(t.db, context(), { personId: a.personId })).toMatchObject({
      role: "member",
    });
  });

  it("two CONCURRENT demotes of the last two admins serialize: exactly one succeeds, one admin remains", async () => {
    const a = await seedAdmin("a@corp.example");
    const b = await seedAdmin("b@corp.example");
    const results = await Promise.allSettled([
      changeOrgMemberRole(t.db, context(), { personId: a.personId, role: "member" }),
      changeOrgMemberRole(t.db, context(), { personId: b.personId, role: "member" }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(LastAdminError);
    const admins = (await membershipRows()).filter((m) => m.role === "admin");
    expect(admins).toHaveLength(1);
  });

  it("a role outside the vocabulary is rejected with no write; an unknown person is a typed not-found", async () => {
    const admin = await seedAdmin("admin@corp.example");
    await expect(
      changeOrgMemberRole(t.db, context(), { personId: admin.personId, role: "superuser" }),
    ).rejects.toThrow();
    expect(await getOrgMembership(t.db, context(), { personId: admin.personId })).toMatchObject({
      role: "admin",
    });
    // Nonexistent and cross-organization targets are the same typed refusal. A
    // second admin first, so the guard is not what refuses.
    await seedAdmin("b@corp.example");
    await expectError(
      changeOrgMemberRole(t.db, context(), { personId: crypto.randomUUID(), role: "member" }),
      OrgMemberNotFoundError,
    );
  });
});

describe("removeOrgMember", () => {
  it("deletes the membership and keeps the person", async () => {
    await seedAdmin("admin@corp.example");
    const member = await addOrgMember(t.db, context(), {
      email: "m@corp.example",
      name: "M",
      role: "member",
    });
    await removeOrgMember(t.db, context(), { personId: member.personId });
    expect(await getOrgMembership(t.db, context(), { personId: member.personId })).toBeNull();
    expect((await personRows()).map((p) => p.email)).toContain("m@corp.example");
  });

  it("refuses to remove the sole admin (LastAdminError)", async () => {
    const admin = await seedAdmin("admin@corp.example");
    await expectError(
      removeOrgMember(t.db, context(), { personId: admin.personId }),
      LastAdminError,
    );
    expect(await getOrgMembership(t.db, context(), { personId: admin.personId })).toMatchObject({
      role: "admin",
    });
  });

  it("removing a non-member is a typed not-found refusal", async () => {
    await seedAdmin("admin@corp.example");
    const nonMember = await seedPerson();
    await expectError(
      removeOrgMember(t.db, context(), { personId: nonMember.id }),
      OrgMemberNotFoundError,
    );
  });
});

describe("last-admin guard reads an upper-case person id as the lower-case one", () => {
  // Postgres reads a uuid in either case and returns it lower-case, so the
  // write after the guard reaches the row whichever way the caller spelled it.
  it.each([
    [
      "changeOrgMemberRole to member",
      (personId: string) => changeOrgMemberRole(t.db, context(), { personId, role: "member" }),
    ],
    ["removeOrgMember", (personId: string) => removeOrgMember(t.db, context(), { personId })],
  ])(
    "%s refuses the sole admin named in upper case (LastAdminError) with no write",
    async (_entrance, act) => {
      const admin = await seedAdmin("admin@corp.example");
      await addOrgMember(t.db, context(), { email: "m@corp.example", name: "M", role: "member" });
      const upper = admin.personId.toUpperCase();
      expect(upper).not.toBe(admin.personId);
      await expectError(act(upper), LastAdminError);
      expect(await getOrgMembership(t.db, context(), { personId: admin.personId })).toMatchObject({
        role: "admin",
      });
    },
  );
});

describe("leaveOrganization (staff self-removal)", () => {
  /** Seed the login state sign-in would have created: auth user + one live session. */
  async function seedStaffLogin(personId: string, email: string, orgId = organizationId) {
    const userId = first(
      await t.db
        .insert(staffAuthUsers)
        .values({ name: "Staff", email, personId, organizationId: orgId })
        .returning(),
    ).id;
    const token = `session-token-${email}`;
    await t.db.insert(staffAuthSessions).values({
      token,
      userId,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    return { userId, token };
  }

  /** A member with a full seat: membership + auth user + session + 2FA + passkey. */
  async function seedSeatedMember(email: string) {
    const member = await addOrgMember(t.db, context(), { email, name: "M", role: "member" });
    const login = await seedStaffLogin(member.personId, email);
    await t.db.insert(staffAuthTwoFactors).values({
      secret: "totp-secret-placeholder",
      backupCodes: "encrypted-backup-codes",
      userId: login.userId,
    });
    await t.db.insert(staffAuthPasskeys).values({
      name: "Work key",
      publicKey: "test-public-key",
      userId: login.userId,
      credentialID: crypto.randomUUID(),
      counter: 0,
      deviceType: "singleDevice",
      backedUp: false,
    });
    return member;
  }

  it("deletes the seat only — membership + staff auth user (sessions/2FA/passkeys CASCADE); person, settings, and candidate realm survive", async () => {
    await seedAdmin("admin@corp.example");
    const member = await seedSeatedMember("leaver@corp.example");
    // Person-seat settings and the candidate realm must survive (OQ1: the
    // seat dies, the person does not).
    await t.db
      .update(persons)
      .set({ timeZone: "Asia/Tokyo", avatarRef: "avatars/x/avatar.jpg" })
      .where(eq(persons.id, member.personId));
    const candidateAuthId = first(
      await t.db
        .insert(candidateAuthUsers)
        .values({ name: "Leaver", email: "leaver@corp.example", personId: member.personId })
        .returning(),
    ).id;

    await leaveOrganization(t.db, context(), { personId: member.personId });

    expect(await getOrgMembership(t.db, context(), { personId: member.personId })).toBeNull();
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthSessions)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthTwoFactors)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthPasskeys)).toHaveLength(0);
    // Removal is not erasure: person + persons.* settings + candidate realm intact.
    const [person] = await t.db
      .select({ timeZone: persons.timeZone, avatarRef: persons.avatarRef })
      .from(persons)
      .where(eq(persons.id, member.personId));
    expect(person).toEqual({ timeZone: "Asia/Tokyo", avatarRef: "avatars/x/avatar.jpg" });
    const [candidateAuth] = await t.db
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.id, candidateAuthId));
    expect(candidateAuth).toBeDefined();
  });

  it("refuses the sole admin with LastAdminError — zero writes", async () => {
    const admin = await seedAdmin("admin@corp.example");
    const login = await seedStaffLogin(admin.personId, "admin@corp.example");
    await expectError(
      leaveOrganization(t.db, context(), { personId: admin.personId }),
      LastAdminError,
    );
    expect(await getOrgMembership(t.db, context(), { personId: admin.personId })).toMatchObject({
      role: "admin",
    });
    const [session] = await t.db.select({ token: staffAuthSessions.token }).from(staffAuthSessions);
    expect(session?.token).toBe(login.token);
  });

  it("a missing seat is a typed not-found", async () => {
    await seedAdmin("admin@corp.example");
    const outsider = await seedPerson();
    await expectError(
      leaveOrganization(t.db, context(), { personId: outsider.id }),
      OrgMemberNotFoundError,
    );
  });

  it("touches only the context's seat: another organization's seat for the same person survives", async () => {
    await seedAdmin("admin@corp.example");
    await addOrgMember(t.db, otherContext(), {
      email: "other-admin@corp.example",
      name: "Other Admin",
      role: "admin",
    });
    const member = await seedSeatedMember("dual@corp.example");
    // The same person holds a second seat in organization B (a distinct staff
    // auth user — staff emails are service-global, so a different address).
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: otherOrganizationId, personId: member.personId, role: "member" });
    const otherLogin = await seedStaffLogin(
      member.personId,
      "dual-other@corp.example",
      otherOrganizationId,
    );

    await leaveOrganization(t.db, context(), { personId: member.personId });

    expect(await getOrgMembership(t.db, context(), { personId: member.personId })).toBeNull();
    expect(
      await getOrgMembership(t.db, otherContext(), { personId: member.personId }),
    ).toMatchObject({ role: "member" });
    const users = await t.db.select({ id: staffAuthUsers.id }).from(staffAuthUsers);
    expect(users.map((row) => row.id)).toEqual([otherLogin.userId]);
    const sessions = await t.db.select({ token: staffAuthSessions.token }).from(staffAuthSessions);
    expect(sessions.map((row) => row.token)).toEqual([otherLogin.token]);
  });
});

describe("searchOrganizations (bounded registered-name search, ADR-0203 §5)", () => {
  async function seedOrgs(names: readonly string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      ids.push(first(await t.db.insert(organizations).values({ name }).returning()).id);
    }
    return ids;
  }

  it("substring search matches through corporate prefixes and orders names ascending", async () => {
    await seedOrgs(["株式会社Hoge", "Hoge Labs株式会社", "Unrelated Company"]);
    const hits = await searchOrganizations(t.db, { query: "Hoge" });
    expect(hits.map((hit) => hit.name)).toEqual(["Hoge Labs株式会社", "株式会社Hoge"]);
  });

  it("ILIKE is case-insensitive and the trimmed query is matched literally", async () => {
    await seedOrgs(["株式会社Hoge"]);
    const hits = await searchOrganizations(t.db, { query: "  hoge " });
    expect(hits.map((hit) => hit.name)).toEqual(["株式会社Hoge"]);
  });

  it("`%` and `_` in the query are literals, never wildcards", async () => {
    await seedOrgs(["100% Inc", "1009 Inc", "a_b Inc", "aXb Inc"]);
    expect((await searchOrganizations(t.db, { query: "100%" })).map((hit) => hit.name)).toEqual([
      "100% Inc",
    ]);
    expect((await searchOrganizations(t.db, { query: "a_b" })).map((hit) => hit.name)).toEqual([
      "a_b Inc",
    ]);
  });

  it("the limit is applied in SQL: default 10, clamped into 1..20", async () => {
    await seedOrgs(Array.from({ length: 25 }, (_, i) => `Limit ${String(i).padStart(2, "0")}`));
    expect(await searchOrganizations(t.db, { query: "Limit" })).toHaveLength(10);
    expect(await searchOrganizations(t.db, { query: "Limit", limit: 3 })).toHaveLength(3);
    expect(await searchOrganizations(t.db, { query: "Limit", limit: 999 })).toHaveLength(20);
    expect(await searchOrganizations(t.db, { query: "Limit", limit: 0 })).toHaveLength(1);
  });

  it("order is total: name asc, then id asc for identical names", async () => {
    const [firstId, secondId] = (await seedOrgs(["Twin", "Twin"])).sort();
    const hits = await searchOrganizations(t.db, { query: "Twin" });
    expect(hits.map((hit) => hit.id)).toEqual([firstId, secondId]);
  });

  describe("declared known names as passive supply", () => {
    async function declareNames(orgId: string | undefined, ...names: string[]) {
      if (orgId === undefined) throw new Error("seedOrgs returned no id");
      for (const name of names) {
        await t.db.insert(organizationKnownNames).values({ organizationId: orgId, name });
      }
    }

    it("a known-name substring hit surfaces the org with the official name primary and matchedName attributed", async () => {
      const [orgId] = await seedOrgs(["日本マクドナルド株式会社"]);
      await declareNames(orgId, "マック");
      expect(await searchOrganizations(t.db, { query: "マック" })).toEqual([
        { id: orgId, name: "日本マクドナルド株式会社", matchedName: "マック" },
      ]);
    });

    it("an official-name hit carries no matchedName even when a known name also matches", async () => {
      const [orgId] = await seedOrgs(["株式会社Hoge"]);
      await declareNames(orgId, "Hoge Labs");
      expect(await searchOrganizations(t.db, { query: "Hoge" })).toEqual([
        { id: orgId, name: "株式会社Hoge" },
      ]);
    });

    it("several matching known names fold to ONE hit with the name-ascending first as matchedName", async () => {
      const [orgId] = await seedOrgs(["Example株式会社"]);
      await declareNames(orgId, "alias-b-shared", "alias-a-shared");
      expect(await searchOrganizations(t.db, { query: "shared" })).toEqual([
        { id: orgId, name: "Example株式会社", matchedName: "alias-a-shared" },
      ]);
    });

    it("the limit counts organizations, and a known-name-only hit joins the official-name total order", async () => {
      const ids = await seedOrgs(["bHitCo", "aHitCo", "cOtherCo"]);
      await declareNames(ids[2], "aaHitAlias");
      const hits = await searchOrganizations(t.db, { query: "Hit" });
      // Official names order the fold: aHitCo, bHitCo, then cOtherCo (surfaced
      // by its declaration alone, ordered by ITS official name).
      expect(hits.map((hit) => hit.name)).toEqual(["aHitCo", "bHitCo", "cOtherCo"]);
      expect(hits[2]?.matchedName).toBe("aaHitAlias");
      expect(await searchOrganizations(t.db, { query: "Hit", limit: 2 })).toHaveLength(2);
    });

    it("`%`/`_` stay literals against known names too", async () => {
      const [orgId] = await seedOrgs(["Literal Inc"]);
      await declareNames(orgId, "100%Alias");
      expect(await searchOrganizations(t.db, { query: "0%A" })).toHaveLength(1);
      expect(await searchOrganizations(t.db, { query: "009A" })).toHaveLength(0);
    });
  });
});

describe("resolveOrganizationsByName certain matching (ADR-0203 ruling 3)", () => {
  async function seedOrgs(names: readonly string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      ids.push(first(await t.db.insert(organizations).values({ name }).returning()).id);
    }
    return ids;
  }
  async function declareNames(orgId: string | undefined, ...names: string[]) {
    if (orgId === undefined) throw new Error("seedOrgs returned no id");
    for (const name of names) {
      await t.db.insert(organizationKnownNames).values({ organizationId: orgId, name });
    }
  }
  async function resolvedNames(name: string, limit?: number): Promise<string[]> {
    const hits = await resolveOrganizationsByName(t.db, {
      name,
      ...(limit !== undefined && { limit }),
    });
    return hits.map((hit) => hit.name);
  }

  it("spelling variance — legal form, width, whitespace — reaches the name; a word merely contained in a name never does", async () => {
    await seedOrgs(["株式会社Hoge", "株式会社Hogeソリューションズ", "東京海上株式会社"]);
    for (const name of ["Hoge", "(株)Hoge", "Hoge株式会社", "ｈｏｇｅ", "Ho ge", " hoge "]) {
      expect(await resolvedNames(name)).toEqual(["株式会社Hoge"]);
    }
    expect(await resolvedNames("東京")).toEqual([]);
    expect(await resolvedNames("海上")).toEqual([]);
    expect(await resolvedNames("Hogeソリューションズ")).toEqual(["株式会社Hogeソリューションズ"]);
  });

  it("a legal-form disagreement is not certain; a form-less name reaches every form, in the total order (name asc, id asc)", async () => {
    const [yugen, kabushiki] = await seedOrgs(["有限会社Hoge", "株式会社Hoge"]);
    expect(await resolvedNames("株式会社Hoge")).toEqual(["株式会社Hoge"]);
    expect(await resolvedNames("(有)Hoge")).toEqual(["有限会社Hoge"]);
    const both = await resolveOrganizationsByName(t.db, { name: "Hoge" });
    expect(both.map((hit) => hit.id).sort()).toEqual([yugen, kabushiki].sort());
    for (const hit of both) expect(hit.matchedName).toBeUndefined();

    const [firstId, secondId] = (await seedOrgs(["Twin", "Twin"])).sort();
    const twins = await resolveOrganizationsByName(t.db, { name: "Twin" });
    expect(twins.map((hit) => hit.id)).toEqual([firstId, secondId]);
  });

  it("a certain declaration attributes matchedName; a certain official name never does; several certain declarations take the name-ascending first; one hit per org", async () => {
    const [mac, hoge, example] = await seedOrgs([
      "日本マクドナルド株式会社",
      "株式会社Hoge",
      "Example株式会社",
    ]);
    await declareNames(mac, "マック", "マクド");
    await declareNames(hoge, "Hoge");
    await declareNames(example, "alias株式会社", "alias(株)");

    expect(await resolveOrganizationsByName(t.db, { name: "まっく" })).toEqual([]);
    expect(await resolveOrganizationsByName(t.db, { name: "(株)マック" })).toEqual([
      { id: mac, name: "日本マクドナルド株式会社", matchedName: "マック" },
    ]);
    expect(await resolveOrganizationsByName(t.db, { name: "Hoge" })).toEqual([
      { id: hoge, name: "株式会社Hoge" },
    ]);
    expect(await resolveOrganizationsByName(t.db, { name: "ALIAS" })).toEqual([
      { id: example, name: "Example株式会社", matchedName: "alias(株)" },
    ]);
    // A declaration whose core matches but whose legal form disagrees is no attribution.
    expect(await resolveOrganizationsByName(t.db, { name: "合同会社alias" })).toEqual([]);
  });

  it("kana differences prevent certain matches on official names and aliases alike (ruling 3)", async () => {
    const [org] = await seedOrgs(["ホゲ株式会社"]);
    await declareNames(org, "ほげ");
    expect(await resolvedNames("ホゲ")).toEqual(["ホゲ株式会社"]);
    expect(await resolvedNames("ほげ")).toEqual(["ホゲ株式会社"]);
    expect(await resolvedNames("ﾎｹﾞ")).toEqual(["ホゲ株式会社"]);
    expect(await resolvedNames("Hoge")).toEqual([]);
    const [hiraganaOnly] = await seedOrgs(["ぱんだ株式会社"]);
    expect(hiraganaOnly).toBeDefined();
    expect(await resolvedNames("パンダ")).toEqual([]);
  });

  it("the limit cuts the core-equal candidates in SQL: default and max 20, clamped into 1..20, name asc then id asc", async () => {
    const ids = (await seedOrgs(Array.from({ length: 25 }, () => "SameCore株式会社"))).sort();
    const hits = await resolveOrganizationsByName(t.db, { name: "SameCore" });
    expect(hits.map((hit) => hit.id)).toEqual(ids.slice(0, 20));
    expect(await resolvedNames("SameCore", 3)).toHaveLength(3);
    expect(await resolvedNames("SameCore", 999)).toHaveLength(20);
    expect(await resolvedNames("SameCore", 0)).toHaveLength(1);
    expect(await resolvedNames("SameCore", Number.NaN)).toHaveLength(20);
  });

  it("the cap counts CERTAIN candidates: a unique form-agreeing name is found behind twenty form-disagreeing twins, and a form-less name sees the twenty-cap", async () => {
    await seedOrgs(Array.from({ length: 20 }, () => "有限会社Hoge"));
    const [kabushiki] = await seedOrgs(["株式会社Hoge"]);
    expect(await resolveOrganizationsByName(t.db, { name: "株式会社Hoge" })).toEqual([
      { id: kabushiki, name: "株式会社Hoge" },
    ]);
    expect(await resolvedNames("(株)Hoge")).toEqual(["株式会社Hoge"]);
    expect(await resolvedNames("Hoge")).toHaveLength(20);
  });
});

describe("listNearOrganizationsByName (the suggestion lane's near read)", () => {
  async function seedOrgs(names: readonly string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
      ids.push(first(await t.db.insert(organizations).values({ name }).returning()).id);
    }
    return ids;
  }
  async function declareNames(orgId: string | undefined, ...names: string[]) {
    if (orgId === undefined) throw new Error("seedOrgs returned no id");
    for (const name of names) {
      await t.db.insert(organizationKnownNames).values({ organizationId: orgId, name });
    }
  }
  async function nearNames(name: string, limit?: number): Promise<string[]> {
    const hits = await listNearOrganizationsByName(t.db, {
      name,
      ...(limit !== undefined && { limit }),
    });
    return hits.map((hit) => hit.name);
  }

  it("same core with the legal form free to differ, and same-named twins, both come back — name asc then id asc", async () => {
    const [yugen, kabushiki] = await seedOrgs(["有限会社Hoge", "株式会社Hoge"]);
    const both = await listNearOrganizationsByName(t.db, { name: "合同会社Hoge" });
    expect(both.map((hit) => hit.id).sort()).toEqual([yugen, kabushiki].sort());
    for (const hit of both) expect(hit.matchedName).toBeUndefined();
    const [firstId, secondId] = (await seedOrgs(["Twin", "Twin"])).sort();
    expect(
      (await listNearOrganizationsByName(t.db, { name: "Twin" })).map((hit) => hit.id),
    ).toEqual([firstId, secondId]);
  });

  it("a lexical containment either way is near; a one-character core, a kana reading difference, and a bare-legal-form registration are not", async () => {
    await seedOrgs([
      "株式会社Hogeホールディングス",
      "株式会社Hoge",
      "東京海上株式会社",
      "株式会社",
    ]);
    // The words inside an official name…
    expect(await nearNames("Hoge")).toEqual(["株式会社Hoge", "株式会社Hogeホールディングス"]);
    // …and an official name inside the words (both registrations sit inside these).
    expect(await nearNames("Hogeホールディングスジャパン")).toEqual([
      "株式会社Hoge",
      "株式会社Hogeホールディングス",
    ]);
    expect(await nearNames("海上")).toEqual(["東京海上株式会社"]);
    expect(await nearNames("H")).toEqual([]);
    expect(await nearNames("海")).toEqual([]);
    expect(await nearNames("ほげ")).toEqual([]);
    expect(await nearNames("Hoga")).toEqual([]);
  });

  it("a near declaration attributes matchedName; a near official name never does; several near declarations take the name-ascending first; one hit per org", async () => {
    const [mac, hoge] = await seedOrgs(["日本マクドナルド株式会社", "株式会社Hoge"]);
    await declareNames(mac, "マック", "マクド", "マクドナルド");
    await declareNames(hoge, "Hoge Japan", "Japan Desk");
    expect(await listNearOrganizationsByName(t.db, { name: "マクドナルド" })).toEqual([
      { id: mac, name: "日本マクドナルド株式会社" },
    ]);
    expect(await listNearOrganizationsByName(t.db, { name: "合同会社マック" })).toEqual([
      { id: mac, name: "日本マクドナルド株式会社", matchedName: "マック" },
    ]);
    expect(await listNearOrganizationsByName(t.db, { name: "Japan" })).toEqual([
      { id: hoge, name: "株式会社Hoge", matchedName: "Hoge Japan" },
    ]);
  });

  it("the limit cuts the near candidates in SQL: default and max 20, clamped into 1..20, name asc then id asc", async () => {
    const ids = (await seedOrgs(Array.from({ length: 25 }, () => "SameCore株式会社"))).sort();
    const hits = await listNearOrganizationsByName(t.db, { name: "有限会社SameCore" });
    expect(hits.map((hit) => hit.id)).toEqual(ids.slice(0, 20));
    expect(await nearNames("SameCore", 3)).toHaveLength(3);
    expect(await nearNames("SameCore", 999)).toHaveLength(20);
    expect(await nearNames("SameCore", 0)).toHaveLength(1);
    expect(await nearNames("SameCore", Number.NaN)).toHaveLength(20);
  });
});

describe("the organization's stages for its sharing requests", () => {
  async function storedStages(organization = organizationId) {
    return first(
      await t.db
        .select({
          nameStage: organizations.nameRequestStage,
          contactStage: organizations.contactRequestStage,
        })
        .from(organizations)
        .where(eq(organizations.id, organization)),
    );
  }

  it("is empty until an administrator sets it, stores each stage, keeps the one left out and clears on null", async () => {
    const admin = await seedAdmin("admin@example.com");
    await t.db.insert(jobs).values({
      organizationId,
      title: "Founding Engineer",
      posting: {
        schemaVersion: JOB_POSTING_VERSION,
        title: "Founding Engineer",
        description: "Build the marketplace.",
        hiringOrganization: { name: "organization A" },
      },
      publishedAt: new Date(),
    });
    const postings = await t.db.select().from(jobs);
    expect(await getSharingRequestStages(t.db, context())).toEqual({
      nameStage: null,
      contactStage: null,
    });
    expect(
      await setSharingRequestStages(t.db, context(), { nameStage: "scheduling" }, admin.personId),
    ).toEqual({ nameStage: "scheduling", contactStage: null });
    expect(
      await setSharingRequestStages(t.db, context(), { contactStage: "match" }, admin.personId),
    ).toEqual({ nameStage: "scheduling", contactStage: "match" });
    expect(
      await setSharingRequestStages(
        t.db,
        context(),
        { nameStage: "interview_passed" },
        admin.personId,
      ),
    ).toEqual({ nameStage: "interview_passed", contactStage: "match" });
    expect(
      await setSharingRequestStages(t.db, context(), { nameStage: null }, admin.personId),
    ).toEqual({ nameStage: null, contactStage: "match" });
    expect(await getSharingRequestStages(t.db, context())).toEqual(await storedStages());
    // Saving the setting writes the setting and nothing else: no posting changes.
    expect(await t.db.select().from(jobs)).toEqual(postings);
    expect(await t.db.select().from(materialRequests)).toEqual([]);
    expect(await t.db.select().from(notificationDeliveries)).toEqual([]);
  });

  it("refuses a stage outside the item's list and writes nothing", async () => {
    const admin = await seedAdmin("admin@example.com");
    await setSharingRequestStages(
      t.db,
      context(),
      { nameStage: "match", contactStage: "match" },
      admin.personId,
    );
    for (const input of [
      { contactStage: "interview_passed" },
      { nameStage: "offered" },
      { nameStage: "" },
      { nameStage: "match", posting: "required" },
    ]) {
      await expectError(
        // biome-ignore lint/suspicious/noExplicitAny: values outside the contract
        setSharingRequestStages(t.db, context(), input as any, admin.personId),
        ZodError,
      );
    }
    expect(await storedStages()).toEqual({ nameStage: "match", contactStage: "match" });
    // The CHECKs hold the same lists against a write that skips the function.
    for (const values of [
      { contactRequestStage: "interview_passed" },
      { nameRequestStage: "offered" },
    ]) {
      const error = await t.db
        .update(organizations)
        // biome-ignore lint/suspicious/noExplicitAny: values outside the contract
        .set(values as any)
        .where(eq(organizations.id, organizationId))
        .then(
          () => undefined,
          (e: unknown) => e as Error & { cause?: Error },
        );
      expect(`${error?.message} ${error?.cause?.message ?? ""}`).toMatch(
        /organizations_(name|contact)_request_stage_check/,
      );
    }
  });

  it("lets only an administrator of the organization change it", async () => {
    const admin = await seedAdmin("admin@example.com");
    const member = await addOrgMember(t.db, context(), {
      email: "member@example.com",
      name: "Member",
      role: "member",
    });
    const evaluator = await addOrgMember(t.db, context(), {
      email: "evaluator@example.com",
      name: "Evaluator",
      role: "evaluator",
    });
    const otherAdmin = await addOrgMember(t.db, otherContext(), {
      email: "other-admin@example.com",
      name: "Other Admin",
      role: "admin",
    });
    const outsider = await seedPerson({ name: "No Seat" });
    await setSharingRequestStages(t.db, context(), { nameStage: "match" }, admin.personId);
    for (const actor of [
      member.personId,
      evaluator.personId,
      otherAdmin.personId,
      outsider.id,
      "00000000-0000-4000-8000-000000000000",
      "not-a-uuid",
    ]) {
      await expectError(
        setSharingRequestStages(t.db, context(), { nameStage: "scheduling" }, actor),
        NotOrgAdminError,
      );
    }
    expect(await storedStages()).toEqual({ nameStage: "match", contactStage: null });
  });

  it("reads and changes only the caller's own organization", async () => {
    const admin = await seedAdmin("admin@example.com");
    const otherAdmin = await addOrgMember(t.db, otherContext(), {
      email: "other-admin@example.com",
      name: "Other Admin",
      role: "admin",
    });
    await setSharingRequestStages(
      t.db,
      context(),
      { nameStage: "match", contactStage: "scheduling" },
      admin.personId,
    );
    expect(await getSharingRequestStages(t.db, otherContext())).toEqual({
      nameStage: null,
      contactStage: null,
    });
    await setSharingRequestStages(
      t.db,
      otherContext(),
      { nameStage: "interview_passed" },
      otherAdmin.personId,
    );
    expect(await storedStages()).toEqual({ nameStage: "match", contactStage: "scheduling" });
    expect(await storedStages(otherOrganizationId)).toEqual({
      nameStage: "interview_passed",
      contactStage: null,
    });
  });
});

describe("organizations.updated_at advances on every content-changing UPDATE (the timestamps convention)", () => {
  async function ageOrganization() {
    const stale = new Date(Date.now() - 60_000);
    await t.db
      .update(organizations)
      .set({ updatedAt: stale })
      .where(eq(organizations.id, organizationId));
    return stale;
  }
  async function organizationUpdatedAt() {
    return first(
      await t.db
        .select({ updatedAt: organizations.updatedAt })
        .from(organizations)
        .where(eq(organizations.id, organizationId)),
    ).updatedAt;
  }

  it("setStaffTwoFactorRequirement", async () => {
    const stale = await ageOrganization();
    await setStaffTwoFactorRequirement(t.db, context(), { required: true });
    expect((await organizationUpdatedAt()).getTime()).toBeGreaterThan(stale.getTime());
  });

  it("setSharingRequestStages", async () => {
    const admin = await seedAdmin("admin@example.com");
    const stale = await ageOrganization();
    await setSharingRequestStages(t.db, context(), { nameStage: "match" }, admin.personId);
    expect((await organizationUpdatedAt()).getTime()).toBeGreaterThan(stale.getTime());
  });
});
