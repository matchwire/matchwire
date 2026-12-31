import {
  type AccountCommit,
  accountAfterCommitSlot,
  editionMetadataSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import { onTestFinished } from "vitest";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  addOrgMember,
  mintStaffCredentialAccount,
  removeOrgMember,
  StaffEmailTakenError,
} from "./org";
import { isUniqueViolation } from "./pg-errors";
import {
  organizations,
  orgMemberships,
  orgStaffInvitations,
  persons,
  staffAuthAccounts,
  staffAuthUsers,
} from "./schema";
import {
  acceptStaffInvitation,
  AlreadyStaffAccountError,
  createStaffInvitation,
  createStaffInvitationsBulk,
  hashInvitationToken,
  listStaffInvitationsPage,
  peekStaffInvitation,
  PendingStaffInvitationError,
  readStaffInvitationUrlToken,
  replaceStaffInvitation,
  resendStaffInvitation,
  revokeStaffInvitation,
  STAFF_INVITATION_BULK_MAX,
  StaffInvitationInvalidError,
  StaffInvitationNotPendingError,
  StaffInvitationUrlUnavailableError,
} from "./staff-invitations";
import { createStaffInvitationSealer } from "./staff-invitation-seal";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Real-database coverage at the choke-point seam (ADR-0056): the
 * invitation pair is the staff realm's only entrance — token hygiene (the
 * sha256 for acceptance, the seal beside it for the admin's copy, ADR-0245),
 * person resolution on acceptance (find or create, the sign-in path),
 * membership grant, consumption, and ONE stable refusal for unknown /
 * expired / used tokens.
 */

const sealer = createStaffInvitationSealer("integration-test-root-secret");
/** The caller's half of an acceptance: the hash to store. */
const passwordHash = async () => "scrypt-hash";

let t: TestDb;
let organizationId: string;
let inviterId: string;

async function observeAccounts() {
  const hook = oneAfterCommitHook<AccountCommit>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(accountAfterCommitSlot, [hook]);
  });
  return hook.calls;
}

const context = () => ({ organizationId });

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
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter Admin",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter Admin" } },
      })
      .returning(),
  ).id;
});

/**
 * A staff login for `email` in ANOTHER organization, with the person it
 * belongs to. Written on `db`: `t.other` when it lands while an acceptance's
 * transaction is open.
 */
async function seedLoginElsewhere(email: string, db = t.db): Promise<void> {
  const elsewhereId = first(
    await db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
  const [existing] = await db.select().from(persons).where(eq(persons.email, email));
  const personId =
    existing?.id ??
    first(
      await db
        .insert(persons)
        .values({
          name: "Elsewhere",
          email,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Elsewhere" } },
        })
        .returning(),
    ).id;
  await db
    .insert(staffAuthUsers)
    .values({ organizationId: elsewhereId, personId, name: "Elsewhere", email });
}

/** The columns a refused re-issue must leave as they were. */
async function invitationFace(invitationId: string) {
  const row = first(
    await t.db.select().from(orgStaffInvitations).where(eq(orgStaffInvitations.id, invitationId)),
  );
  return {
    role: row.role,
    tokenHash: row.tokenHash,
    expiresAt: row.expiresAt.getTime(),
    acceptedAt: row.acceptedAt,
  };
}

describe("createStaffInvitation", () => {
  it("stores the sha256 (and no seal without a sealer), returns the plaintext token, 7-day expiry", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "Invitee@Example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    expect(created.email).toBe("invitee@example.com"); // normalized
    expect(created.token.length).toBeGreaterThanOrEqual(40);
    const [row] = await t.db.select().from(orgStaffInvitations);
    expect(row?.tokenHash).toBe(hashInvitationToken(created.token));
    expect(row?.tokenHash).not.toContain(created.token);
    expect(row?.tokenSealed).toBeNull();
    const ttl = created.expiresAt.getTime() - Date.now();
    const days = ttl / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThanOrEqual(7);
  });

  it("refuses an email that already has a staff account in the organization", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing Staff",
          email: "staff@example.com",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing Staff" } },
        })
        .returning(),
    );
    await t.db.insert(staffAuthUsers).values({
      organizationId: organizationId,
      personId: person.id,
      name: "Existing Staff",
      email: "staff@example.com",
    });
    await expect(
      createStaffInvitation(t.db, context(), {
        email: "staff@example.com",
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(AlreadyStaffAccountError);
  });

  it("refuses an email that signs in to ANOTHER organization with its own refusal, and writes no invitation", async () => {
    await seedLoginElsewhere("elsewhere@example.com");
    await expect(
      createStaffInvitation(t.db, context(), {
        email: "Elsewhere@Example.com",
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(StaffEmailTakenError);
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(0);
  });

  it("rejects an invalid email or role with zero writes", async () => {
    await expect(
      createStaffInvitation(t.db, context(), {
        email: "not-an-email",
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toThrow();
    await expect(
      createStaffInvitation(t.db, context(), {
        email: "ok@example.com",
        role: "owner",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(0);
  });
});

describe("acceptStaffInvitation", () => {
  it("creates the person when absent, grants the membership, consumes the row", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "fresh@example.com",
      role: "admin",
      invitedByPersonId: inviterId,
    });
    const accepted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: created.token,
      name: "New Staff",
    });
    expect(accepted.organizationId).toBe(organizationId);
    expect(accepted.email).toBe("fresh@example.com");
    expect(accepted.role).toBe("admin");
    expect(accepted.personCreated).toBe(true);

    const memberships = await t.db.select().from(orgMemberships);
    expect(memberships.filter((row) => row.personId === accepted.personId)).toHaveLength(1);
    const [invitation] = await t.db.select().from(orgStaffInvitations);
    expect(invitation?.acceptedAt).not.toBeNull();
    // The login and its credential account come with the same commit.
    expect(await t.db.select().from(staffAuthUsers)).toMatchObject([
      {
        id: accepted.staffUserId,
        organizationId,
        personId: accepted.personId,
        email: "fresh@example.com",
        name: "New Staff",
        emailVerified: true,
        requirePasswordChange: false,
      },
    ]);
    expect(await t.db.select().from(staffAuthAccounts)).toMatchObject([
      { userId: accepted.staffUserId, providerId: "credential", password: "scrypt-hash" },
    ]);
  });

  it("a same-email person created by another writer while the acceptance runs: the acceptance goes through on that person", async () => {
    const email = "invite.race@example.com";
    const created = await createStaffInvitation(t.db, context(), {
      email,
      role: "member",
      invitedByPersonId: inviterId,
    });
    const { held: winnerId, outcome } = await behindUncommitted(
      t,
      async (tx) =>
        first(
          await tx
            .insert(persons)
            .values({
              name: "Registered Earlier",
              email,
              resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: {} },
            })
            .returning({ id: persons.id }),
        ).id,
      (b) => acceptStaffInvitation(b, { passwordHash, token: created.token, name: "Taro Invite" }),
    );

    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toMatchObject({ personId: winnerId, personCreated: false });
    expect(await t.db.select().from(persons).where(eq(persons.email, email))).toHaveLength(1);
    const invitation = first(
      await t.db
        .select()
        .from(orgStaffInvitations)
        .where(eq(orgStaffInvitations.id, created.invitationId)),
    );
    expect(invitation.acceptedAt).not.toBeNull();
    expect(
      await t.db
        .select({ organizationId: orgMemberships.organizationId, role: orgMemberships.role })
        .from(orgMemberships)
        .where(eq(orgMemberships.personId, winnerId)),
    ).toEqual([{ organizationId, role: "member" }]);
    expect(
      await t.db
        .select({
          personId: staffAuthUsers.personId,
          organizationId: staffAuthUsers.organizationId,
        })
        .from(staffAuthUsers)
        .where(eq(staffAuthUsers.email, email)),
    ).toEqual([{ personId: winnerId, organizationId }]);
  });

  it("lets one of several acceptances of one invitation started together through and refuses the rest before the password step, writing one login", async () => {
    const email = "invite.together@example.com";
    await t.db.insert(persons).values({
      name: "Hana Invite",
      email,
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Invite" } },
    });
    const created = await createStaffInvitation(t.db, context(), {
      email,
      role: "member",
      invitedByPersonId: inviterId,
    });

    const calls = await observeAccounts();
    let passwordSteps = 0;
    const ended = await Promise.all(
      [1, 2, 3].map(() =>
        acceptStaffInvitation(t.other, {
          token: created.token,
          name: "Hana Invite",
          passwordHash: async () => {
            passwordSteps += 1;
            return "scrypt-hash";
          },
        }).then(
          () => "accepted",
          (error: unknown) => error,
        ),
      ),
    );

    expect(ended.filter((end) => end === "accepted")).toHaveLength(1);
    const refused = ended.filter((end) => end !== "accepted");
    expect(refused).toHaveLength(2);
    for (const refusal of refused) expect(refusal).toBeInstanceOf(StaffInvitationInvalidError);
    expect(passwordSteps).toBe(1);
    expect(calls).toHaveLength(1);
    expect(
      await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.email, email)),
    ).toHaveLength(1);
  });

  it("links an existing same-email person and never changes an existing membership role", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing User",
          email: "known@example.com",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing User" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: person.id, role: "admin" });
    const created = await createStaffInvitation(t.db, context(), {
      email: "known@example.com",
      role: "member", // the invitation's role must NOT demote the admin
      invitedByPersonId: inviterId,
    });
    const calls = await observeAccounts();
    await expect(
      t.db.transaction(async (tx) => {
        await acceptStaffInvitation(tx, {
          passwordHash,
          token: created.token,
          name: "Ignored value",
        });
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(calls).toEqual([]);
    const accepted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: created.token,
      name: "Ignored value",
    });
    expect(accepted.personId).toBe(person.id);
    expect(calls).toEqual([
      {
        event: "staff_invited",
        realm: "staff",
        accountId: accepted.staffUserId,
        personId: person.id,
        operation: null,
        writtenAt: expect.any(String),
      },
    ]);
    expect(accepted.personCreated).toBe(false);
    const memberships = await t.db.select().from(orgMemberships);
    expect(memberships).toHaveLength(1);
    expect(memberships[0]?.role).toBe("admin");
  });

  it("seeds the created person's locale, keeps an existing person's, and defaults to en without one", async () => {
    const seeded = await createStaffInvitation(t.db, context(), {
      email: "seeded@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const created = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: seeded.token,
      name: "New Member",
      locale: "ja",
    });
    expect(created.personCreated).toBe(true);
    expect(
      first(await t.db.select().from(persons).where(eq(persons.id, created.personId))).locale,
    ).toBe("ja");

    // An existing same-email person keeps the language they already chose.
    const existing = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing User",
          email: "chosen@example.com",
          locale: "zh-Hant",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing User" } },
        })
        .returning(),
    );
    const reuse = await createStaffInvitation(t.db, context(), {
      email: "chosen@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const reused = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: reuse.token,
      name: "Ignored value",
      locale: "ja",
    });
    expect(reused.personId).toBe(existing.id);
    expect(reused.personCreated).toBe(false);
    expect(first(await t.db.select().from(persons).where(eq(persons.id, existing.id))).locale).toBe(
      "zh-Hant",
    );

    // No locale: the column default stands.
    const bare = await createStaffInvitation(t.db, context(), {
      email: "bare@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const defaulted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: bare.token,
      name: "Default",
    });
    expect(
      first(await t.db.select().from(persons).where(eq(persons.id, defaulted.personId))).locale,
    ).toBe("en");
  });

  it("unknown, expired, and consumed tokens are ONE stable refusal", async () => {
    const calls = await observeAccounts();
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: "no-such-token", name: "X" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);

    const created = await createStaffInvitation(t.db, context(), {
      email: "expiring@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await t.db.update(orgStaffInvitations).set({ expiresAt: new Date(Date.now() - 1000) });
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "X" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    expect(calls).toEqual([]);
  });

  it("a token whose email already holds a login refuses — the one just accepted, and a pending one whose invitee got a login another way", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "once@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "First time" });
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "Second time" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(1);

    const calls = await observeAccounts();
    // A pending invitation whose invitee got a login another way (the
    // operator CLI's two steps) is the same refusal, never a constraint
    // error, and stays unused.
    const pending = await createStaffInvitation(t.db, context(), {
      email: "other-way@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const added = await addOrgMember(t.db, context(), {
      email: "other-way@example.com",
      name: "Other Way",
      role: "member",
    });
    await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: added.personId,
      name: "Other Way",
      email: "other-way@example.com",
      passwordHash: "scrypt-hash-cli",
    });
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: pending.token, name: "Other path" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    expect(calls).toEqual([]);
    expect(
      first(
        await t.db
          .select()
          .from(orgStaffInvitations)
          .where(eq(orgStaffInvitations.id, pending.invitationId)),
      ).acceptedAt,
    ).toBeNull();
  });

  it("a removed member does not come back through the link they used; a new invitation lets them in again", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "offboard@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const accepted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: created.token,
      name: "Former employee",
    });

    await removeOrgMember(t.db, context(), { personId: accepted.personId });

    // The login died with the membership; the person survives (not erasure).
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    const [person] = await t.db
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, accepted.personId));
    expect(person).toBeDefined();

    // The used link opens nothing: no form, no acceptance, nothing restored.
    expect(await peekStaffInvitation(t.db, { token: created.token })).toBeNull();
    await expect(
      acceptStaffInvitation(t.db, {
        passwordHash: async () => "scrypt-hash-second-try",
        token: created.token,
        name: "Wants to return",
      }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);

    // Re-inviting the same email works, and the new link lets them in.
    const reinvite = await createStaffInvitation(t.db, context(), {
      email: "offboard@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const back = await acceptStaffInvitation(t.db, {
      passwordHash: async () => "scrypt-hash-reinvited",
      token: reinvite.token,
      name: "Former employee",
    });
    expect(back.personId).toBe(accepted.personId);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(1);
    expect((await t.db.select().from(staffAuthAccounts)).map((row) => row.password)).toEqual([
      "scrypt-hash-reinvited",
    ]);
  });

  it("a roster row that stood before the acceptance and is gone when the login is written: the one refusal, the invitation unused, no login", async () => {
    // A seat provisioned ahead of the invitation (a directory sync).
    const seated = await addOrgMember(t.db, context(), {
      email: "seated@example.com",
      name: "Seated",
      role: "member",
    });
    const created = await createStaffInvitation(t.db, context(), {
      email: "seated@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });

    await expect(
      acceptStaffInvitation(t.db, {
        token: created.token,
        name: "Seated",
        // The last step before the login write: the admin removes the seat
        // on another pool's connection and that removal commits.
        passwordHash: async (personId) => {
          await removeOrgMember(t.other, context(), { personId });
          return "scrypt-hash";
        },
      }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);

    expect(await t.db.select().from(staffAuthUsers)).toHaveLength(0);
    expect(
      (await t.db.select().from(orgMemberships)).filter((row) => row.personId === seated.personId),
    ).toHaveLength(0);
    expect(
      first(
        await t.db
          .select()
          .from(orgStaffInvitations)
          .where(eq(orgStaffInvitations.id, created.invitationId)),
      ).acceptedAt,
    ).toBeNull();
  });

  it("an invitee who came to sign in to ANOTHER organization after the invitation went out: the one refusal, nothing written here", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "two-offers@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await seedLoginElsewhere("two-offers@example.com");

    // Refused before the password is looked at: a dead invitation answers
    // with the one refusal, never with a verdict on the password.
    let passwordAsked = false;
    await expect(
      acceptStaffInvitation(t.db, {
        token: created.token,
        name: "Second company",
        passwordHash: async () => {
          passwordAsked = true;
          return "scrypt-hash";
        },
      }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    expect(passwordAsked).toBe(false);

    const logins = await t.db.select().from(staffAuthUsers);
    expect(logins).toHaveLength(1);
    expect(logins[0]?.organizationId).not.toBe(organizationId);
    expect(
      await t.db
        .select()
        .from(orgMemberships)
        .where(eq(orgMemberships.organizationId, organizationId)),
    ).toHaveLength(0);
    expect((await invitationFace(created.invitationId)).acceptedAt).toBeNull();
  });

  it("another organization's login for the same email written between the check and the login write: the one refusal, never the constraint error, nothing left", async () => {
    // The person stands already, so the other connection can point its login at them.
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Racing",
          email: "racing@example.com",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Racing" } },
        })
        .returning(),
    );
    const created = await createStaffInvitation(t.db, context(), {
      email: "racing@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });

    await expect(
      acceptStaffInvitation(t.db, {
        token: created.token,
        name: "Racing",
        // The last step before the login write: the other organization's
        // acceptance commits its login on another pool's connection.
        passwordHash: async () => {
          await seedLoginElsewhere("racing@example.com", t.other);
          return "scrypt-hash";
        },
      }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);

    const logins = await t.db.select().from(staffAuthUsers);
    expect(logins).toHaveLength(1);
    expect(logins[0]).toMatchObject({ personId: person.id });
    expect(logins[0]?.organizationId).not.toBe(organizationId);
    expect(await t.db.select().from(staffAuthAccounts)).toHaveLength(0);
    expect(
      await t.db
        .select()
        .from(orgMemberships)
        .where(eq(orgMemberships.organizationId, organizationId)),
    ).toHaveLength(0);
    expect((await invitationFace(created.invitationId)).acceptedAt).toBeNull();
  });

  it("refuses a second invitation while one is PENDING — same role, another role, and expired — naming the standing row, with no second row and no new token", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "Pending@Example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    for (const role of ["evaluator", "member"]) {
      const refusal = await createStaffInvitation(t.db, context(), {
        email: "pending@example.com",
        role,
        invitedByPersonId: inviterId,
      }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(PendingStaffInvitationError);
      expect(refusal).toMatchObject({ invitationId: created.invitationId, role: "evaluator" });
    }
    // Expired but not accepted is still pending (listed, revivable by resend).
    await t.db.update(orgStaffInvitations).set({ expiresAt: new Date(Date.now() - 1000) });
    await expect(
      createStaffInvitation(t.db, context(), {
        email: "pending@example.com",
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(PendingStaffInvitationError);
    const rows = await t.db.select().from(orgStaffInvitations);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tokenHash).toBe(hashInvitationToken(created.token));
    expect(rows[0]?.role).toBe("evaluator");
  });

  it("the pending index is the backstop: a second pending row for the same (organization, email) cannot be inserted around the choke; accepted rows and other organizations stay out of it", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "indexed@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const bypass = (organization: string) =>
      t.db.insert(orgStaffInvitations).values({
        organizationId: organization,
        email: "indexed@example.com",
        role: "admin",
        tokenHash: hashInvitationToken(randomUUID()),
        invitedByPersonId: inviterId,
        expiresAt: new Date(Date.now() + 1000),
      });
    await expect(bypass(organizationId)).rejects.toSatisfy((error) =>
      isUniqueViolation(error, "org_staff_invitations_pending_email_unique"),
    );
    // Another organization's pending row for the same address is its own.
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    await bypass(otherOrganizationId);
    // Once the row is accepted it leaves the index: the address can be
    // invited again here (the offboard → re-invite flow above).
    await acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "Recipient" });
    await bypass(organizationId);
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(3);
  });
});

describe("peekStaffInvitation", () => {
  it("reads the organization name, role and address for a live token and writes nothing — the mail scanner's prefetch", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "Peek@Example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    for (let i = 0; i < 2; i += 1) {
      expect(await peekStaffInvitation(t.db, { token: created.token })).toEqual({
        organizationName: "organization A",
        email: "peek@example.com",
        role: "evaluator",
      });
    }
    const row = first(await t.db.select().from(orgStaffInvitations));
    expect(row.acceptedAt).toBeNull();
    expect(await t.db.select().from(persons)).toHaveLength(1); // the inviter only
    expect(await t.db.select().from(orgMemberships)).toHaveLength(0);
  });

  it("unknown and expired tokens peek null — the same set acceptance refuses", async () => {
    expect(await peekStaffInvitation(t.db, { token: "no-such-token" })).toBeNull();
    const created = await createStaffInvitation(t.db, context(), {
      email: "expiring@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await t.db.update(orgStaffInvitations).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await peekStaffInvitation(t.db, { token: created.token })).toBeNull();
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "X" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
  });

  it("a token whose email already holds a login peeks null — the one just accepted, and a pending one whose invitee got a login another way", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "once@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "First time" });
    expect(await peekStaffInvitation(t.db, { token: created.token })).toBeNull();

    const pending = await createStaffInvitation(t.db, context(), {
      email: "other-way@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    expect(await peekStaffInvitation(t.db, { token: pending.token })).not.toBeNull();
    const added = await addOrgMember(t.db, context(), {
      email: "other-way@example.com",
      name: "Other Way",
      role: "member",
    });
    await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: added.personId,
      name: "Other Way",
      email: "other-way@example.com",
      passwordHash: "scrypt-hash-cli",
    });
    expect(await peekStaffInvitation(t.db, { token: pending.token })).toBeNull();
  });

  it("a same-email staff account in ANOTHER organization hides the token too — acceptance refuses it", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "elsewhere@example.com",
      role: "admin",
      invitedByPersonId: inviterId,
    });
    expect(await peekStaffInvitation(t.db, { token: created.token })).not.toBeNull();
    await seedLoginElsewhere("elsewhere@example.com");
    expect(await peekStaffInvitation(t.db, { token: created.token })).toBeNull();
  });
});

describe("listStaffInvitationsPage", () => {
  it("pages PENDING invitations only, newest first, with same-transaction total", async () => {
    const first_ = await createStaffInvitation(t.db, context(), {
      email: "pending-1@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const second = await createStaffInvitation(t.db, context(), {
      email: "pending-2@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    const acceptedOne = await createStaffInvitation(t.db, context(), {
      email: "accepted@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await acceptStaffInvitation(t.db, {
      passwordHash,
      token: acceptedOne.token,
      name: "Recipient",
    });
    // Deterministic order under same-instant created_at defaults.
    await t.db
      .update(orgStaffInvitations)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(orgStaffInvitations.id, first_.invitationId));

    const page1 = await listStaffInvitationsPage(t.db, context(), { limit: 1 });
    expect(page1.rows.map((row) => row.invitationId)).toEqual([second.invitationId]);
    expect(page1.total).toBe(2);
    expect(page1.pendingCount).toBe(2);
    expect(page1.rows[0]?.createdAt).toBeInstanceOf(Date);

    const page2 = await listStaffInvitationsPage(t.db, context(), { limit: 1, offset: 1 });
    expect(page2.rows.map((row) => row.invitationId)).toEqual([first_.invitationId]);
    expect(page2.total).toBe(2);
    expect(page2.pendingCount).toBe(2);

    // Past the end: no rows, and the counts are still the true ones.
    const past = await listStaffInvitationsPage(t.db, context(), { limit: 1, offset: 2 });
    expect(past.rows).toEqual([]);
    expect(past.total).toBe(2);
    expect(past.pendingCount).toBe(2);
    for (const offset of [-1, 1.5]) {
      await expect(
        listStaffInvitationsPage(t.db, context(), { limit: 1, offset }),
      ).rejects.toBeInstanceOf(RangeError);
    }

    // The accepted invitation appears on NO page (it lives on the members tab).
    const all = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(all.rows.map((row) => row.email)).not.toContain("accepted@example.com");
  });

  it("judges `expired` on the transaction clock: a past expires_at is expired and not copyable, a future one is neither", async () => {
    const live = await createStaffInvitation(t.db, context(), {
      email: "live@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    const stale = await createStaffInvitation(t.db, context(), {
      email: "stale@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    await t.db
      .update(orgStaffInvitations)
      .set({ expiresAt: new Date(Date.now() - 24 * 60 * 60 * 1000) })
      .where(eq(orgStaffInvitations.id, stale.invitationId));
    const page = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    const byEmail = new Map(page.rows.map((row) => [row.email, row]));
    expect(byEmail.get("live@example.com")).toMatchObject({ expired: false, copyable: true });
    // The expired row is still listed (resend revives it) but offers no copy.
    expect(byEmail.get("stale@example.com")).toMatchObject({ expired: true, copyable: false });
    expect(byEmail.get("stale@example.com")?.expiresAt.getTime()).toBeLessThan(Date.now());
    expect(byEmail.get("live@example.com")?.invitationId).toBe(live.invitationId);
  });

  it("narrows by q (case-insensitive literal email substring) and role, alone and together; pendingCount ignores the narrowing", async () => {
    // Mixed case in the stored address proves the lower() fold on BOTH sides.
    const pendingOne = await createStaffInvitation(t.db, context(), {
      email: "Pending-1@EXAMPLE.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const pendingTwo = await createStaffInvitation(t.db, context(), {
      email: "pending-2@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    const otherEval = await createStaffInvitation(t.db, context(), {
      email: "reviewer@example.org",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    const acceptedOne = await createStaffInvitation(t.db, context(), {
      email: "pending-accepted@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    await acceptStaffInvitation(t.db, {
      passwordHash,
      token: acceptedOne.token,
      name: "Recipient",
    });
    // Deterministic order under same-instant created_at defaults:
    // pendingOne oldest, otherEval newest.
    await t.db
      .update(orgStaffInvitations)
      .set({ createdAt: new Date(Date.now() - 120_000) })
      .where(eq(orgStaffInvitations.id, pendingOne.invitationId));
    await t.db
      .update(orgStaffInvitations)
      .set({ createdAt: new Date(Date.now() - 60_000) })
      .where(eq(orgStaffInvitations.id, pendingTwo.invitationId));

    // q alone: the fold on both sides, newest first, total = narrowed,
    // pendingCount = every pending row (the accepted one never counts).
    const byQ = await listStaffInvitationsPage(t.db, context(), {
      q: " pending-1@example ",
      limit: 20,
    });
    expect(byQ.rows.map((row) => row.invitationId)).toEqual([pendingOne.invitationId]);
    expect(byQ.total).toBe(1);
    expect(byQ.pendingCount).toBe(3);

    const byPrefix = await listStaffInvitationsPage(t.db, context(), { q: "PENDING", limit: 20 });
    expect(byPrefix.rows.map((row) => row.invitationId)).toEqual([
      pendingTwo.invitationId,
      pendingOne.invitationId,
    ]);
    expect(byPrefix.total).toBe(2);

    // role alone.
    const byRole = await listStaffInvitationsPage(t.db, context(), {
      role: "evaluator",
      limit: 20,
    });
    expect(byRole.rows.map((row) => row.invitationId)).toEqual([
      otherEval.invitationId,
      pendingTwo.invitationId,
    ]);
    expect(byRole.total).toBe(2);
    expect(byRole.pendingCount).toBe(3);

    // Both together.
    const both = await listStaffInvitationsPage(t.db, context(), {
      q: "pending",
      role: "evaluator",
      limit: 20,
    });
    expect(both.rows.map((row) => row.invitationId)).toEqual([pendingTwo.invitationId]);
    expect(both.total).toBe(1);
    expect(both.pendingCount).toBe(3);

    // LIKE metacharacters are literal: no address contains "%" or "_".
    const wildcard = await listStaffInvitationsPage(t.db, context(), { q: "%", limit: 20 });
    expect(wildcard.rows).toEqual([]);
    expect(wildcard.total).toBe(0);
    expect(wildcard.pendingCount).toBe(3);
    const underscore = await listStaffInvitationsPage(t.db, context(), { q: "_", limit: 20 });
    expect(underscore.rows).toEqual([]);

    // The offset walks the same order under the narrowing.
    const narrowedPage1 = await listStaffInvitationsPage(t.db, context(), {
      q: "pending",
      limit: 1,
    });
    expect(narrowedPage1.rows.map((row) => row.invitationId)).toEqual([pendingTwo.invitationId]);
    expect(narrowedPage1.total).toBe(2);
    const narrowedPage2 = await listStaffInvitationsPage(t.db, context(), {
      q: "pending",
      limit: 1,
      offset: 1,
    });
    expect(narrowedPage2.rows.map((row) => row.invitationId)).toEqual([pendingOne.invitationId]);
    expect(narrowedPage2.total).toBe(2);

    // The accepted row matches q AND role and still appears nowhere.
    const acceptedProbe = await listStaffInvitationsPage(t.db, context(), {
      q: "pending-accepted",
      role: "evaluator",
      limit: 20,
    });
    expect(acceptedProbe.rows).toEqual([]);
    expect(acceptedProbe.total).toBe(0);
  });
});

describe("resendStaffInvitation", () => {
  it("re-issues a pending (even expired) invitation in place: new token, fresh TTL, old URL refused, new URL accepts", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "resend-me@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    // Expire it first: resend must revive exactly this row.
    await t.db
      .update(orgStaffInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(orgStaffInvitations.id, created.invitationId));
    const expiredPage = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(expiredPage.rows[0]).toMatchObject({ expired: true, copyable: false });

    const resent = await resendStaffInvitation(t.db, context(), {
      invitationId: created.invitationId,
    });
    expect(resent.invitationId).toBe(created.invitationId);
    expect(resent.token).not.toBe(created.token);
    const [row] = await t.db.select().from(orgStaffInvitations);
    expect(row?.tokenHash).toBe(hashInvitationToken(resent.token));
    const ttl = resent.expiresAt.getTime() - Date.now();
    const days = ttl / (24 * 60 * 60 * 1000);
    expect(days).toBeGreaterThan(6.9);
    // The list reads the revived row as live again on the same clock that
    // judged it expired: no expired badge, a future expires_at, and (with a
    // seal) the copy item back.
    // This row was created without a sealer, so it is live but still not
    // copyable until a resend that seals.
    const revived = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(revived.rows[0]).toMatchObject({ expired: false, copyable: false });
    expect(revived.rows[0]?.expiresAt.getTime()).toBeGreaterThan(Date.now());
    const resealed = await resendStaffInvitation(t.db, context(), {
      invitationId: created.invitationId,
      sealer,
    });
    const after = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(after.rows[0]).toMatchObject({ expired: false, copyable: true });

    // The OLD URL is the standing stable refusal; the NEW one accepts.
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "Old URL" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: resent.token, name: "Previous URL" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    const accepted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: resealed.token,
      name: "New URL",
    });
    expect(accepted.email).toBe("resend-me@example.com");
  });

  it("refuses an accepted invitation and a cross-organization id alike", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "done@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "Done" });
    await expect(
      resendStaffInvitation(t.db, context(), { invitationId: created.invitationId }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await expect(
      resendStaffInvitation(
        t.db,
        { organizationId: randomUUID() },
        { invitationId: created.invitationId },
      ),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await expect(
      resendStaffInvitation(t.db, context(), { invitationId: "not-a-uuid" }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
  });

  it("refuses a pending row whose address has come to hold a login — here or in another organization, each with its own refusal — and leaves the row as it was", async () => {
    const elsewhere = await createStaffInvitation(t.db, context(), {
      email: "resend-elsewhere@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
      sealer,
    });
    await seedLoginElsewhere("resend-elsewhere@example.com");
    const elsewhereBefore = await invitationFace(elsewhere.invitationId);
    await expect(
      resendStaffInvitation(t.db, context(), { invitationId: elsewhere.invitationId, sealer }),
    ).rejects.toBeInstanceOf(StaffEmailTakenError);
    expect(await invitationFace(elsewhere.invitationId)).toEqual(elsewhereBefore);
    expect(elsewhereBefore.tokenHash).toBe(hashInvitationToken(elsewhere.token));

    const here = await createStaffInvitation(t.db, context(), {
      email: "resend-here@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    const added = await addOrgMember(t.db, context(), {
      email: "resend-here@example.com",
      name: "Here",
      role: "member",
    });
    await mintStaffCredentialAccount(t.db, {
      organizationId,
      personId: added.personId,
      name: "Here",
      email: "resend-here@example.com",
      passwordHash: "scrypt-hash-cli",
    });
    const hereBefore = await invitationFace(here.invitationId);
    await expect(
      resendStaffInvitation(t.db, context(), { invitationId: here.invitationId }),
    ).rejects.toBeInstanceOf(AlreadyStaffAccountError);
    expect(await invitationFace(here.invitationId)).toEqual(hereBefore);
  });
});

describe("the sealed token and readStaffInvitationUrlToken (ADR-0245)", () => {
  it("a sealer-created row stores a seal (never the token) that reads back to the SAME token; copyable in the page", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "copy-me@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    const [row] = await t.db.select().from(orgStaffInvitations);
    expect(row?.tokenSealed).toMatch(/^v1\./);
    expect(row?.tokenSealed).not.toContain(created.token);
    const read = await readStaffInvitationUrlToken(t.db, context(), {
      invitationId: created.invitationId,
      sealer,
    });
    expect(read).toEqual({
      token: created.token,
      email: "copy-me@example.com",
      expiresAt: created.expiresAt,
    });
    // Reading twice hands out the same token — nothing is re-issued.
    const again = await readStaffInvitationUrlToken(t.db, context(), {
      invitationId: created.invitationId,
      sealer,
    });
    expect(again.token).toBe(created.token);
    const page = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(page.rows.map((r) => [r.email, r.copyable])).toEqual([["copy-me@example.com", true]]);
  });

  it("a row written without a sealer is not copyable: NULL seal, the unavailable refusal, and a re-send with a sealer makes it copyable", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "legacy@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await expect(
      readStaffInvitationUrlToken(t.db, context(), { invitationId: created.invitationId, sealer }),
    ).rejects.toBeInstanceOf(StaffInvitationUrlUnavailableError);
    const before = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(before.rows[0]?.copyable).toBe(false);

    const resent = await resendStaffInvitation(t.db, context(), {
      invitationId: created.invitationId,
      sealer,
    });
    const read = await readStaffInvitationUrlToken(t.db, context(), {
      invitationId: created.invitationId,
      sealer,
    });
    expect(read.token).toBe(resent.token);
    expect(read.token).not.toBe(created.token);
    const after = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(after.rows[0]?.copyable).toBe(true);
  });

  it("a seal under a rotated root is the unavailable refusal, not a wrong token", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "rotated@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    const rotated = createStaffInvitationSealer("a-different-root-after-rotation");
    await expect(
      readStaffInvitationUrlToken(t.db, context(), {
        invitationId: created.invitationId,
        sealer: rotated,
      }),
    ).rejects.toBeInstanceOf(StaffInvitationUrlUnavailableError);
  });

  it("re-sending WITHOUT a sealer clears the seal; re-sending with one replaces it with the new token's", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "reseal@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    await resendStaffInvitation(t.db, context(), { invitationId: created.invitationId });
    let [row] = await t.db.select().from(orgStaffInvitations);
    expect(row?.tokenSealed).toBeNull();
    const resent = await resendStaffInvitation(t.db, context(), {
      invitationId: created.invitationId,
      sealer,
    });
    [row] = await t.db.select().from(orgStaffInvitations);
    expect(row?.tokenSealed).not.toBeNull();
    expect(sealer.open(row?.tokenSealed ?? "")).toBe(resent.token);
  });

  it("expired, accepted, cross-organization and unknown ids are the one not-pending refusal, even with a seal; copyable follows the expiry", async () => {
    const expired = await createStaffInvitation(t.db, context(), {
      email: "expired@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    await t.db
      .update(orgStaffInvitations)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(orgStaffInvitations.id, expired.invitationId));
    await expect(
      readStaffInvitationUrlToken(t.db, context(), { invitationId: expired.invitationId, sealer }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    const page = await listStaffInvitationsPage(t.db, context(), { limit: 20 });
    expect(page.rows.map((r) => [r.email, r.copyable])).toEqual([["expired@example.com", false]]);

    const accepted = await createStaffInvitation(t.db, context(), {
      email: "accepted-copy@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    await acceptStaffInvitation(t.db, { passwordHash, token: accepted.token, name: "Recipient" });
    await expect(
      readStaffInvitationUrlToken(t.db, context(), {
        invitationId: accepted.invitationId,
        sealer,
      }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    // Consumed rows keep no secret: acceptance cleared the seal.
    const [acceptedRow] = await t.db
      .select()
      .from(orgStaffInvitations)
      .where(eq(orgStaffInvitations.id, accepted.invitationId));
    expect(acceptedRow?.acceptedAt).not.toBeNull();
    expect(acceptedRow?.tokenSealed).toBeNull();

    const other = await createStaffInvitation(t.db, context(), {
      email: "other-org@example.com",
      role: "member",
      invitedByPersonId: inviterId,
      sealer,
    });
    await expect(
      readStaffInvitationUrlToken(
        t.db,
        { organizationId: randomUUID() },
        { invitationId: other.invitationId, sealer },
      ),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await expect(
      readStaffInvitationUrlToken(t.db, context(), { invitationId: randomUUID(), sealer }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await expect(
      readStaffInvitationUrlToken(t.db, context(), { invitationId: "not-a-uuid", sealer }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
  });
});

describe("revokeStaffInvitation", () => {
  it("deletes the pending row; the URL then falls to the standing stable refusal", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "revoke-me@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await revokeStaffInvitation(t.db, context(), { invitationId: created.invitationId });
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(0);
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "After revocation" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
  });

  it("refuses an accepted invitation (the row survives) and a cross-organization id", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "kept@example.com",
      role: "member",
      invitedByPersonId: inviterId,
    });
    await acceptStaffInvitation(t.db, {
      passwordHash,
      token: created.token,
      name: "Already accepted",
    });
    await expect(
      revokeStaffInvitation(t.db, context(), { invitationId: created.invitationId }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(1);
    await expect(
      revokeStaffInvitation(
        t.db,
        { organizationId: randomUUID() },
        { invitationId: created.invitationId },
      ),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
  });
});

describe("replaceStaffInvitation", () => {
  it("replaces a pending row with one for another role: old token refuses, new token accepts with the new role, inviter and created_at are the replacement's, the seal is the new token's", async () => {
    const operator = first(
      await t.db
        .insert(persons)
        .values({
          name: "Operator Admin",
          email: `operator-${randomUUID()}@example.com`,
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Operator Admin" } },
        })
        .returning(),
    );
    const created = await createStaffInvitation(t.db, context(), {
      email: "replace@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
      sealer,
    });
    await t.db
      .update(orgStaffInvitations)
      .set({ createdAt: new Date(Date.now() - 86_400_000) })
      .where(eq(orgStaffInvitations.id, created.invitationId));
    const before = Date.now();
    const replaced = await replaceStaffInvitation(t.db, context(), {
      invitationId: created.invitationId,
      role: "member",
      invitedByPersonId: operator.id,
      sealer,
    });
    expect(replaced.invitationId).not.toBe(created.invitationId);
    expect(replaced.token).not.toBe(created.token);
    expect(replaced).toMatchObject({ email: "replace@example.com", role: "member" });
    const rows = await t.db.select().from(orgStaffInvitations);
    expect(rows).toHaveLength(1);
    const row = first(rows);
    expect(row.id).toBe(replaced.invitationId);
    expect(row.role).toBe("member");
    expect(row.invitedByPersonId).toBe(operator.id);
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row.tokenHash).toBe(hashInvitationToken(replaced.token));
    expect(sealer.open(row.tokenSealed ?? "")).toBe(replaced.token);
    // The old URL is the one stable refusal; the new one opens a member seat.
    await expect(
      acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "Old URL" }),
    ).rejects.toBeInstanceOf(StaffInvitationInvalidError);
    const accepted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: replaced.token,
      name: "New URL",
    });
    expect(accepted.role).toBe("member");
  });

  it("refuses an accepted, cross-organization or unknown id with nothing written, and an invalid role with nothing written", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "replace-refuse@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    await expect(
      replaceStaffInvitation(t.db, context(), {
        invitationId: created.invitationId,
        role: "owner",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toMatchObject({ name: "ZodError" });
    await expect(
      replaceStaffInvitation(
        t.db,
        { organizationId: randomUUID() },
        {
          invitationId: created.invitationId,
          role: "member",
          invitedByPersonId: inviterId,
        },
      ),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await expect(
      replaceStaffInvitation(t.db, context(), {
        invitationId: randomUUID(),
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await expect(
      replaceStaffInvitation(t.db, context(), {
        invitationId: "not-a-uuid",
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    await acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "Recipient" });
    await expect(
      replaceStaffInvitation(t.db, context(), {
        invitationId: created.invitationId,
        role: "member",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(StaffInvitationNotPendingError);
    const rows = await t.db.select().from(orgStaffInvitations);
    expect(rows).toHaveLength(1);
    const row = first(rows);
    expect(row.id).toBe(created.invitationId);
    expect(row.role).toBe("evaluator");
    expect(row.acceptedAt).not.toBeNull();
  });
});

describe("replaceStaffInvitation, the address signs in elsewhere", () => {
  it("refuses a pending row whose address has come to sign in to ANOTHER organization, and the old row stands with its role, token and expiry", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "replace-elsewhere@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });
    await seedLoginElsewhere("replace-elsewhere@example.com");
    const before = await invitationFace(created.invitationId);
    await expect(
      replaceStaffInvitation(t.db, context(), {
        invitationId: created.invitationId,
        role: "admin",
        invitedByPersonId: inviterId,
      }),
    ).rejects.toBeInstanceOf(StaffEmailTakenError);
    expect(await invitationFace(created.invitationId)).toEqual(before);
    expect(before).toMatchObject({
      role: "evaluator",
      tokenHash: hashInvitationToken(created.token),
    });
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(1);
  });
});

describe("createStaffInvitationsBulk", () => {
  it("lists an address that signs in to ANOTHER organization under its own reason and still creates the rest of the batch", async () => {
    await seedLoginElsewhere("elsewhere@example.com");
    const result = await createStaffInvitationsBulk(t.db, context(), {
      entries: [
        { email: "before@example.com", role: "member" },
        { email: "elsewhere@example.com", role: "member" },
        { email: "after@example.com", role: "evaluator" },
      ],
      invitedByPersonId: inviterId,
    });
    expect(result.failures).toEqual([
      { email: "elsewhere@example.com", reason: "staff_email_taken" },
    ]);
    expect(result.created.map((c) => c.email)).toEqual(["before@example.com", "after@example.com"]);
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(2);
  });

  it("partial success: valid entries created, refused ones listed with their address, batch never aborts", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing Staff",
          email: "taken@example.com",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing Staff" } },
        })
        .returning(),
    );
    await t.db.insert(staffAuthUsers).values({
      organizationId,
      personId: person.id,
      name: "Existing Staff",
      email: "taken@example.com",
    });

    const result = await createStaffInvitationsBulk(t.db, context(), {
      entries: [
        { email: "ok-1@example.com", role: "member" },
        { email: "taken@example.com", role: "member" },
        { email: "not-an-email", role: "member" },
        { email: "ok-2@example.com", role: "evaluator" },
        { email: "bad-role@example.com", role: "owner" },
      ],
      invitedByPersonId: inviterId,
    });
    expect(result.created.map((c) => ({ email: c.email, role: c.role }))).toEqual([
      { email: "ok-1@example.com", role: "member" },
      { email: "ok-2@example.com", role: "evaluator" },
    ]);
    for (const c of result.created) expect(c.token.length).toBeGreaterThanOrEqual(40);
    expect(result.failures).toEqual([
      { email: "taken@example.com", reason: "staff_account_exists" },
      { email: "not-an-email", reason: "invalid_entry" },
      { email: "bad-role@example.com", reason: "invalid_entry" },
    ]);
    // The created rows persist despite the interleaved refusals.
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(2);
  });

  it("folds a repeated address to its first line and lists a pending address with its standing row, beside the staff-account refusal", async () => {
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Existing Staff",
          email: "c-taken@example.com",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Existing Staff" } },
        })
        .returning(),
    );
    await t.db.insert(staffAuthUsers).values({
      organizationId,
      personId: person.id,
      name: "Existing Staff",
      email: "c-taken@example.com",
    });
    const pending = await createStaffInvitation(t.db, context(), {
      email: "b-pending@example.com",
      role: "evaluator",
      invitedByPersonId: inviterId,
    });

    const result = await createStaffInvitationsBulk(t.db, context(), {
      entries: [
        { email: "a-new@example.com", role: "member" },
        { email: " A-New@Example.com ", role: "member" },
        { email: "b-pending@example.com", role: "member" },
        { email: "c-taken@example.com", role: "member" },
      ],
      invitedByPersonId: inviterId,
    });
    expect(result.created.map((c) => ({ email: c.email, role: c.role }))).toEqual([
      { email: "a-new@example.com", role: "member" },
    ]);
    // The folded second line is neither created nor a refusal.
    expect(result.failures).toEqual([
      {
        email: "b-pending@example.com",
        reason: "invitation_pending",
        pending: { invitationId: pending.invitationId, role: "evaluator" },
      },
      { email: "c-taken@example.com", reason: "staff_account_exists" },
    ]);
    const rows = await t.db.select().from(orgStaffInvitations);
    expect(rows.map((row) => row.email).sort()).toEqual([
      "a-new@example.com",
      "b-pending@example.com",
    ]);
  });

  it("refuses more than the bulk bound up front, with zero writes", async () => {
    const entries = Array.from({ length: STAFF_INVITATION_BULK_MAX + 1 }, (_, i) => ({
      email: `bulk-${i}@example.com`,
      role: "member",
    }));
    await expect(
      createStaffInvitationsBulk(t.db, context(), { entries, invitedByPersonId: inviterId }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await t.db.select().from(orgStaffInvitations)).toHaveLength(0);
  });
});

describe("same-transaction enqueue composition", () => {
  it("accepting a staff invitation creates a person and queues only the reindex task for that person", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: `fresh-${randomUUID()}@example.com`,
      role: "member",
      invitedByPersonId: inviterId,
    });
    const accepted = await acceptStaffInvitation(t.db, {
      passwordHash,
      token: created.token,
      name: "New Staff Member",
    });
    expect(accepted.personCreated).toBe(true);

    // The nested createCandidateProfile savepoint enqueued in THIS
    // transaction, so the id-only reindex job exists after commit.
    const result = await t.db.execute(
      sql`SELECT j.task_identifier AS task, p.payload
          FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          ORDER BY p.id`,
    );
    const rows = (result.rows as Array<{ task: string; payload: Record<string, unknown> }>).filter(
      (row) => row.payload.personId === accepted.personId,
    );
    expect(rows).toEqual([
      { task: "rag:reindex_person", payload: { personId: accepted.personId } },
    ]);
  });
});

describe("org_staff_invitations.updated_at (the timestamps convention)", () => {
  it("acceptance advances updated_at past the row it consumed", async () => {
    const created = await createStaffInvitation(t.db, context(), {
      email: "fresh@example.com",
      role: "admin",
      invitedByPersonId: inviterId,
    });
    const stale = new Date(Date.now() - 60_000);
    await t.db.update(orgStaffInvitations).set({ updatedAt: stale });
    await acceptStaffInvitation(t.db, { passwordHash, token: created.token, name: "X" });
    const [invitation] = await t.db.select().from(orgStaffInvitations);
    expect(invitation?.acceptedAt).not.toBeNull();
    expect(invitation?.updatedAt.getTime()).toBeGreaterThan(stale.getTime());
  });
});
