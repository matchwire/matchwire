import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { erasePerson, type NonDbErasureEdges } from "./delete-person";
import { mintStaffCredentialAccount, removeOrgMember } from "./org";
import { completeOrgSignup, createOrgSignupRequest } from "./org-signup";
import {
  organizations,
  orgMemberships,
  orgSignupRequests,
  orgStaffInvitations,
  persons,
  staffAuthUsers,
} from "./schema";
import { type ProvisionedStaffSsoIdentity, provisionStaffSsoIdentity } from "./staff-sso";
import {
  acceptStaffInvitation,
  createStaffInvitation,
  replaceStaffInvitation,
} from "./staff-invitations";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { type Transaction, withTransaction } from "./transaction";

/**
 * The order writers take a person's row and the rows tied to that person in:
 * the person's row first, then admin rows by organization id and row id, and
 * then the rows an erasure clears with the person — an invitation, an
 * organization signup application. Each case puts two real writers at a
 * known position before either may finish, so a pair that takes its locks in
 * opposite orders ends in `deadlock detected` instead of passing by luck of
 * timing. The roster cases park both behind a third transaction that holds
 * what both reach for and let go once BOTH wait; the invitation and
 * application cases stop the erasure at its stored-object edge, the person's
 * row held, and let it go on once the other writer waits. More cases
 * stand a writer that finds a person by address beside the same stopped
 * erasure: it waits for the erasure and then writes for a new person.
 *
 * A seat's end is in the same order: the person's row before the admin rows,
 * the seat and the login. Its case stops an erasure at the same edge and
 * starts the seat's end beside it.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const noEdges: NonDbErasureEdges = {
  deleteStoredObjects: async () => {},
};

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

async function seedOrg(n: number): Promise<string> {
  const id = uuid(n);
  await t.db.insert(organizations).values({ id, name: `Company ${n}` });
  return id;
}

async function seedPerson(name: string, email?: string): Promise<string> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, email, resume: { schemaVersion: "3.0.0", basics: { name } } })
      .returning({ id: persons.id }),
  ).id;
}

/** How a writer ended, with Postgres's code when it threw one. */
function outcome(writer: Promise<unknown>): Promise<string> {
  return writer.then(
    () => "passed",
    (error: unknown) => {
      const e = error as { code?: string; cause?: { code?: string }; message?: string };
      return `threw ${e.code ?? e.cause?.code ?? "no code"}: ${e.message ?? String(error)}`;
    },
  );
}

/** Resolves once `count` backends of this file's database wait on a lock; throws when they never do. */
async function waitForLockWaiters(count: number): Promise<void> {
  let seen = 0;
  for (let attempt = 0; attempt < 400; attempt++) {
    const found = await t.db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    seen = found.rows[0]?.n ?? 0;
    if (seen >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(
    `expected ${count} writer(s) to be waiting on a lock, saw ${seen} — the writers did not reach the position this case judges from`,
  );
}

/**
 * Run `hold` in a third transaction and keep it open. `release` ends it —
 * rolled back, so whatever `hold` wrote is gone — and resolves once it has.
 */
async function holdOpen(
  hold: (tx: Transaction) => Promise<void>,
): Promise<{ release: () => Promise<void> }> {
  const letGo = Symbol("release");
  let held!: () => void;
  const holding = new Promise<void>((resolve) => {
    held = resolve;
  });
  let free!: () => void;
  const freed = new Promise<void>((resolve) => {
    free = resolve;
  });
  const ended = withTransaction(t.db, async (tx) => {
    await hold(tx);
    held();
    await freed;
    throw letGo;
  }).catch((error: unknown) => {
    if (error !== letGo) throw error;
  });
  await Promise.race([holding, ended]);
  return {
    release: async () => {
      free();
      await ended;
    },
  };
}

/**
 * Start the writers one at a time, each only once the one before it waits,
 * then release the third transaction. The third transaction is always
 * released and every started writer always awaited, whatever threw.
 */
async function runBehind(
  blocker: { release: () => Promise<void> },
  writers: readonly (() => Promise<unknown>)[],
): Promise<string[]> {
  const started: Promise<string>[] = [];
  try {
    for (const writer of writers) {
      started.push(outcome(writer()));
      await waitForLockWaiters(started.length);
    }
  } finally {
    await blocker.release();
    await Promise.all(started);
  }
  return await Promise.all(started);
}

/** How a writer ended: `passed`, or the name of what it threw with Postgres's code when it carried one. */
function namedOutcome(writer: Promise<unknown>): Promise<string> {
  return writer.then(
    () => "passed",
    (error: unknown) => {
      const e = error as { name?: string; code?: string; cause?: { code?: string } };
      const code = e.code ?? e.cause?.code;
      return `threw ${e.name ?? String(error)}${code === undefined ? "" : ` ${code}`}`;
    },
  );
}

/**
 * Run `writers` beside a writer that holds a person's row: `holder` is
 * handed the stored-object edge and stops there, the person's row held. The
 * writers start one at a time, each only once the one before it waits on a
 * lock, and the holder goes on once all of them wait. The holder is always
 * let go and everything started is always awaited, whatever threw. Returns
 * how the holder ended and how each writer did.
 */
async function runBesideHolder(
  holder: (edges: NonDbErasureEdges) => Promise<unknown>,
  writers: readonly (() => Promise<unknown>)[],
): Promise<{ holder: string; writers: string[] }> {
  let arrive!: () => void;
  const atEdge = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  let resume!: () => void;
  const resumed = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const holding = outcome(
    holder({
      deleteStoredObjects: async () => {
        arrive();
        await resumed;
      },
    }),
  );
  const started: Promise<string>[] = [];
  try {
    await Promise.race([
      atEdge,
      holding.then((ended) => {
        throw new Error(`the holder ended before its stored-object edge: ${ended}`);
      }),
    ]);
    for (const writer of writers) {
      started.push(namedOutcome(writer()));
      await waitForLockWaiters(started.length);
    }
  } finally {
    resume();
    await holding;
    await Promise.all(started);
  }
  return { holder: await holding, writers: await Promise.all(started) };
}

/**
 * Run `writer` beside the erasure of `personId`: the erasure stops at its
 * stored-object edge holding the person's row, `writer` starts, and the
 * erasure goes on only once one connection waits on a lock. Returns how the
 * erasure ended and how `writer` did.
 */
async function runBesideErasure(
  personId: string,
  writer: () => Promise<unknown>,
): Promise<{ erasure: string; writer: string }> {
  const ended = await runBesideHolder((edges) => erasePerson(t.other, personId, edges), [writer]);
  return { erasure: ended.holder, writer: ended.writers[0] ?? "never started" };
}

const holdSeats = (seatIds: readonly string[]) =>
  holdOpen(async (tx) => {
    await tx
      .select({ id: orgMemberships.id })
      .from(orgMemberships)
      .where(inArray(orgMemberships.id, [...seatIds]))
      .for("update");
  });

describe("the lock order of a person's row and roster rows", { timeout: 90_000 }, () => {
  it("an admin's erasure and a member's removal in the same organization both pass when the erased admin's row has the larger id", async () => {
    const org = await seedOrg(1);
    const other = await seedPerson("Previous Administrator");
    const erased = await seedPerson("Deleted Administrator");
    const member = await seedPerson("Removed Member");
    await t.db.insert(orgMemberships).values([
      { id: uuid(11), organizationId: org, personId: other, role: "admin" },
      { id: uuid(12), organizationId: org, personId: erased, role: "admin" },
      { id: uuid(13), organizationId: org, personId: member, role: "member" },
    ]);

    const results = await runBehind(await holdSeats([uuid(11)]), [
      () => removeOrgMember(t.other, { organizationId: org }, { personId: member }),
      () => erasePerson(t.other, erased, noEdges),
    ]);

    expect(results).toEqual(["passed", "passed"]);
    expect(await t.db.select().from(persons).where(eq(persons.id, erased))).toEqual([]);
    expect(
      (await t.db.select({ id: orgMemberships.id }).from(orgMemberships)).map((row) => row.id),
    ).toEqual([uuid(11)]);
  });

  it("two admins of the same two organizations erase themselves together and both pass", async () => {
    const orgOne = await seedOrg(1);
    const orgTwo = await seedOrg(2);
    const staying = await seedPerson("Remaining Administrator");
    const one = await seedPerson("First member");
    const two = await seedPerson("Second member");
    // Written one row at a time, the two people's seats in opposite orders:
    // an erasure that walked its organizations as the rows were written would
    // start the two at different organizations.
    for (const seat of [
      { id: uuid(11), organizationId: orgOne, personId: one },
      { id: uuid(21), organizationId: orgTwo, personId: two },
      { id: uuid(22), organizationId: orgTwo, personId: one },
      { id: uuid(12), organizationId: orgOne, personId: two },
      { id: uuid(19), organizationId: orgOne, personId: staying },
      { id: uuid(29), organizationId: orgTwo, personId: staying },
    ]) {
      await t.db.insert(orgMemberships).values({ ...seat, role: "admin" });
    }

    const results = await runBehind(await holdSeats([uuid(19), uuid(29)]), [
      () => erasePerson(t.other, one, noEdges),
      () => erasePerson(t.other, two, noEdges),
    ]);

    expect(results).toEqual(["passed", "passed"]);
    expect((await t.db.select({ id: persons.id }).from(persons)).map((row) => row.id)).toEqual([
      staying,
    ]);
  });

  it("a login minted for a member and that member's erasure both pass, and neither the login nor the person is left", async () => {
    const org = await seedOrg(1);
    const admin = await seedPerson("Administrator");
    const erased = await seedPerson("Deleted Member");
    await t.db.insert(orgMemberships).values([
      { organizationId: org, personId: admin, role: "admin" },
      { organizationId: org, personId: erased, role: "member" },
    ]);
    const email = "minted@example.com";
    // An uncommitted login on the same address: the mint's own insert waits
    // on it, holding whatever the mint locked before writing.
    const blocker = await holdOpen(async (tx) => {
      await tx.insert(staffAuthUsers).values({
        organizationId: org,
        personId: admin,
        name: "Administrator",
        email,
        emailVerified: true,
      });
    });

    const results = await runBehind(blocker, [
      () =>
        mintStaffCredentialAccount(t.other, {
          organizationId: org,
          personId: erased,
          name: "Deleted Member",
          email,
          passwordHash: "not-a-real-hash",
        }),
      () => erasePerson(t.other, erased, noEdges),
    ]);

    expect(results).toEqual(["passed", "passed"]);
    expect(await t.db.select().from(staffAuthUsers)).toEqual([]);
    expect(await t.db.select().from(persons).where(eq(persons.id, erased))).toEqual([]);
  });
});

describe("the lock order of a person's row and the rows an erasure clears with the person", {
  timeout: 90_000,
}, () => {
  it("an invitee's erasure passes and their acceptance of an invitation is the stable refusal, leaving no seat, login or invitation", async () => {
    const org = await seedOrg(1);
    const admin = await seedPerson("Inviting Administrator");
    await t.db.insert(orgMemberships).values({
      id: uuid(11),
      organizationId: org,
      personId: admin,
      role: "admin",
    });
    const email = "invitee@example.com";
    const invitee = await seedPerson("Deleted Invitee", email);
    const invitation = await createStaffInvitation(
      t.db,
      { organizationId: org },
      { email, role: "member", invitedByPersonId: admin },
    );

    const { erasure, writer } = await runBesideErasure(invitee, () =>
      acceptStaffInvitation(t.other, {
        token: invitation.token,
        name: "Deleted Invitee",
        passwordHash: async () => "not-a-real-hash",
      }),
    );

    expect(erasure).toBe("passed");
    expect(writer).toBe("threw StaffInvitationInvalidError");
    expect((await t.db.select({ id: persons.id }).from(persons)).map((row) => row.id)).toEqual([
      admin,
    ]);
    expect(
      (await t.db.select({ id: orgMemberships.id }).from(orgMemberships)).map((row) => row.id),
    ).toEqual([uuid(11)]);
    expect(await t.db.select().from(staffAuthUsers)).toEqual([]);
    expect(await t.db.select().from(orgStaffInvitations)).toEqual([]);
  });

  it("an admin's erasure passes and their change of an invitation's role is the not-pending refusal, leaving no invitation", async () => {
    const org = await seedOrg(1);
    const staying = await seedPerson("Remaining Administrator");
    const erased = await seedPerson("Deleted Administrator");
    await t.db.insert(orgMemberships).values([
      { id: uuid(11), organizationId: org, personId: staying, role: "admin" },
      { id: uuid(12), organizationId: org, personId: erased, role: "admin" },
    ]);
    const invitation = await createStaffInvitation(
      t.db,
      { organizationId: org },
      { email: "invited@example.com", role: "member", invitedByPersonId: erased },
    );

    const { erasure, writer } = await runBesideErasure(erased, () =>
      replaceStaffInvitation(
        t.other,
        { organizationId: org },
        { invitationId: invitation.invitationId, role: "admin", invitedByPersonId: erased },
      ),
    );

    expect(erasure).toBe("passed");
    expect(writer).toBe("threw StaffInvitationNotPendingError");
    expect((await t.db.select({ id: persons.id }).from(persons)).map((row) => row.id)).toEqual([
      staying,
    ]);
    expect(await t.db.select().from(orgStaffInvitations)).toEqual([]);
  });

  it("an applicant's erasure passes and the completion of their organization signup is the stable refusal, leaving no organization, login or application", async () => {
    const email = "founder@example.com";
    const applicant = await seedPerson("Deleted Applicant", email);
    const application = await createOrgSignupRequest(
      t.db,
      { companyName: "Applicant company", founderName: "Deleted Applicant", email, locale: "ja" },
      async () => {},
    );

    const { erasure, writer } = await runBesideErasure(applicant, () =>
      completeOrgSignup(t.other, { token: application.token, passwordHash: "not-a-real-hash" }),
    );

    expect(erasure).toBe("passed");
    expect(writer).toBe("threw OrgSignupInvalidTokenError");
    expect(await t.db.select().from(persons)).toEqual([]);
    expect(await t.db.select().from(organizations)).toEqual([]);
    expect(await t.db.select().from(staffAuthUsers)).toEqual([]);
    expect(await t.db.select().from(orgSignupRequests)).toEqual([]);
  });
});

describe("a person found by address beside that person's erasure", { timeout: 90_000 }, () => {
  it("a person's erasure passes and a first SSO sign-in on the same address waits for it, then seats a new person", async () => {
    const org = await seedOrg(1);
    const email = "returning@example.com";
    const erased = await seedPerson("Deleted Person", email);

    let seated: ProvisionedStaffSsoIdentity | undefined;
    const { erasure, writer } = await runBesideErasure(erased, async () => {
      seated = await provisionStaffSsoIdentity(t.other, {
        organizationId: org,
        email,
        name: "Returning Person",
      });
    });

    expect(erasure).toBe("passed");
    expect(writer).toBe("passed");
    expect(seated).toMatchObject({ personCreated: true, membershipCreated: true });
    expect(seated?.personId).not.toBe(erased);
    expect(await t.db.select({ id: persons.id, email: persons.email }).from(persons)).toEqual([
      { id: seated?.personId, email },
    ]);
    expect(
      await t.db
        .select({
          organizationId: orgMemberships.organizationId,
          personId: orgMemberships.personId,
        })
        .from(orgMemberships),
    ).toEqual([{ organizationId: org, personId: seated?.personId }]);
  });

  it("a member's erasure passes and their repeat SSO sign-in waits for it, then seats a new person rather than answering with the erased one", async () => {
    const org = await seedOrg(1);
    const email = "member@example.com";
    const erased = await seedPerson("Deleted Member", email);
    // The seat is already there: the sign-in's seat insert hits it and runs
    // no foreign key check, so only the find can wait for the erasure.
    await t.db.insert(orgMemberships).values({
      id: uuid(11),
      organizationId: org,
      personId: erased,
      role: "member",
    });

    let seated: ProvisionedStaffSsoIdentity | undefined;
    const { erasure, writer } = await runBesideErasure(erased, async () => {
      seated = await provisionStaffSsoIdentity(t.other, {
        organizationId: org,
        email,
        name: "Returning Member",
      });
    });

    expect(erasure).toBe("passed");
    expect(writer).toBe("passed");
    expect(seated).toMatchObject({ personCreated: true, membershipCreated: true });
    expect(seated?.personId).not.toBe(erased);
    expect((await t.db.select({ id: persons.id }).from(persons)).map((row) => row.id)).toEqual([
      seated?.personId,
    ]);
    expect(
      await t.db
        .select({
          organizationId: orgMemberships.organizationId,
          personId: orgMemberships.personId,
        })
        .from(orgMemberships),
    ).toEqual([{ organizationId: org, personId: seated?.personId }]);
  });
});

/** An organization with an admin and one member who holds a seat and a login there. */
async function seedSeatedMember(): Promise<{ org: string; member: string }> {
  const org = await seedOrg(1);
  const admin = await seedPerson("Remaining Administrator");
  const member = await seedPerson("Seated Member");
  await t.db.insert(orgMemberships).values([
    { id: uuid(11), organizationId: org, personId: admin, role: "admin" },
    { id: uuid(12), organizationId: org, personId: member, role: "member" },
  ]);
  await t.db.insert(staffAuthUsers).values({
    organizationId: org,
    personId: member,
    name: "Seated Member",
    email: "member@example.com",
    emailVerified: true,
  });
  return { org, member };
}

/** The person's row, seats and logins that are left, counted. */
async function leftOf(personId: string): Promise<Record<string, number>> {
  const count = async (rows: Promise<unknown[]>) => (await rows).length;
  return {
    persons: await count(t.db.select().from(persons).where(eq(persons.id, personId))),
    seats: await count(
      t.db.select().from(orgMemberships).where(eq(orgMemberships.personId, personId)),
    ),
    logins: await count(
      t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.personId, personId)),
    ),
  };
}

const NOTHING_LEFT = { persons: 0, seats: 0, logins: 0 };

describe("the lock order of a person's row and a seat's end", {
  timeout: 90_000,
}, () => {
  it("a member's erasure passes while the seat's removal waits for it, then the removal finds no seat", async () => {
    const { org, member } = await seedSeatedMember();

    const ended = await runBesideHolder(
      (edges) => erasePerson(t.other, member, edges),
      [() => removeOrgMember(t.other, { organizationId: org }, { personId: member })],
    );

    expect(ended).toEqual({ holder: "passed", writers: ["threw OrgMemberNotFoundError"] });
    expect(await leftOf(member)).toEqual(NOTHING_LEFT);
  });
});
