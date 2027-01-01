import {
  type CandidateProfile,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import {
  candidateStandingDelegations,
  delegationConsumptions,
  jobs,
  organizations,
  persons,
} from "./schema";
import { InvalidCursorError } from "./candidate-profile";
import {
  consumeStandingDelegation,
  grantStandingDelegation,
  listDelegationConsumptionsForPersonSince,
  listStandingDelegations,
  revokeStandingDelegation,
} from "./standing-delegations";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

let t: TestDb;
let organizationId: string;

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
});

/** Raw person seed with full control of the stored intent. */
async function seedPerson(resume: Partial<CandidateProfile> = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Delegate",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Delegate" },
          ...resume,
        },
      })
      .returning(),
  );
}

/** Expect a DB refusal whose (possibly wrapped) message names `pattern`. */
const expectDbRefusal = async (promise: Promise<unknown>, pattern: RegExp) => {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(`${error?.message} ${error?.cause?.message ?? ""}`).toMatch(pattern);
};

describe("grant, revoke, and list standing delegations", () => {
  it("grants the slot delegation, lists it active, and is idempotent on a re-grant", async () => {
    const person = await seedPerson();
    const granted = await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(granted.revokedAt).toBeNull();

    const again = await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(again.id).toBe(granted.id); // no-op: the active row is returned

    expect(await listStandingDelegations(t.db, person.id)).toEqual({ slots: true });
    expect(await t.db.select().from(candidateStandingDelegations)).toHaveLength(1);
  });

  it("revoke is one-shot and idempotent; a re-grant appends a NEW row (history stays)", async () => {
    const person = await seedPerson();
    const granted = await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });

    const revoked = await revokeStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(revoked?.id).toBe(granted.id);
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
    // Idempotent: revoking an inactive verb is a null no-op.
    expect(
      await revokeStandingDelegation(t.db, {
        personId: person.id,
        verb: "slots",
      }),
    ).toBeNull();
    expect(await listStandingDelegations(t.db, person.id)).toEqual({ slots: false });

    const regranted = await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(regranted.id).not.toBe(granted.id);
    expect(await t.db.select().from(candidateStandingDelegations)).toHaveLength(2);
    expect(await listStandingDelegations(t.db, person.id)).toEqual({ slots: true });
  });

  it("refuses an unknown person before the DB", async () => {
    await expect(
      grantStandingDelegation(t.db, {
        personId: crypto.randomUUID(),
        verb: "slots",
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(await t.db.select().from(candidateStandingDelegations)).toHaveLength(0);
  });

  it("ignores historical rows outside the live vocabulary — a retired verb", async () => {
    const person = await seedPerson();
    await t.db.insert(candidateStandingDelegations).values({
      personId: person.id,
      verb: "reply" as never,
    });

    expect(await listStandingDelegations(t.db, person.id)).toEqual({ slots: false });
  });

  it("delegations die with their person (erased_cascade); consumptions survive pseudonymously", async () => {
    const person = await seedPerson({ mobility: "actively_looking", openToWork: true });
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    const consumed = await consumeStandingDelegation(t.db, context(), {
      personToken: person.subjectToken,
      jobId: crypto.randomUUID(),
      toolName: "respond_interview_slot",
      verb: "slots",
    });
    expect(consumed).not.toBeNull();

    await deletePerson(t.db, person.id);
    expect(await t.db.select().from(candidateStandingDelegations)).toHaveLength(0);
    expect(await t.db.select().from(delegationConsumptions)).toHaveLength(1);
  });
});

describe("consumeStandingDelegation", () => {
  const disclosing: Partial<CandidateProfile> = { mobility: "open_to_move", openToWork: true };

  it("allows active delegation with disclosing intent and attributes consumption to the coordinator", async () => {
    const person = await seedPerson(disclosing);
    const granted = await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    const jobId = crypto.randomUUID();

    const consumed = await consumeStandingDelegation(t.db, context(), {
      personToken: person.subjectToken,
      jobId,
      toolName: "respond_interview_slot",
      verb: "slots",
    });
    expect(consumed?.delegationId).toBe(granted.id);

    const [row] = await t.db.select().from(delegationConsumptions);
    expect(row).toMatchObject({
      organizationId: organizationId,
      delegationId: granted.id,
      personToken: person.subjectToken,
      jobId,
      agreementId: null,
      toolName: "respond_interview_slot",
    });
  });

  it("keeps the agreement reference private in the patrol digest", async () => {
    const person = await seedPerson(disclosing);
    await grantStandingDelegation(t.db, { personId: person.id, verb: "slots" });
    const agreementId = crypto.randomUUID();
    await consumeStandingDelegation(t.db, context(), {
      personToken: person.subjectToken,
      seat: { kind: "agreement", agreementId },
      toolName: "respond_interview_slot",
      verb: "slots",
    });
    const page = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      limit: 10,
    });
    expect(page.rows).toEqual([
      {
        occurredAt: expect.any(Date),
        verb: "slots",
        organizationName: "organization A",
        jobTitle: null,
        toolName: "respond_interview_slot",
      },
    ]);
  });

  it.each([false, true])("requires exactly one reference (both present: %s)", async (both) => {
    await expectDbRefusal(
      t.db.insert(delegationConsumptions).values({
        organizationId,
        provenance: "observed",
        occurredAt: new Date(),
        delegationId: crypto.randomUUID(),
        personToken: crypto.randomUUID(),
        jobId: both ? crypto.randomUUID() : null,
        agreementId: both ? crypto.randomUUID() : null,
        toolName: "respond_interview_slot",
      }),
      /delegation_consumptions_seat_check/,
    );
  });

  it("returns null (and logs nothing) without an active delegation and after revocation", async () => {
    const person = await seedPerson(disclosing);
    const miss = () =>
      consumeStandingDelegation(t.db, context(), {
        personToken: person.subjectToken,
        jobId: crypto.randomUUID(),
        toolName: "respond_interview_slot",
        verb: "slots",
      });
    expect(await miss()).toBeNull();

    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    await revokeStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(await miss()).toBeNull(); // revoked

    expect(await t.db.select().from(delegationConsumptions)).toHaveLength(0);
  });

  it("keeps active delegation dormant while both intent axes are off", async () => {
    const person = await seedPerson({ mobility: "not_looking" });
    const bothOff = await seedPerson({ mobility: "not_looking", sideJobDesire: "not_open" });
    for (const subject of [person, bothOff]) {
      await grantStandingDelegation(t.db, {
        personId: subject.id,
        verb: "slots",
      });
      expect(
        await consumeStandingDelegation(t.db, context(), {
          personToken: subject.subjectToken,
          jobId: crypto.randomUUID(),
          toolName: "respond_interview_slot",
          verb: "slots",
        }),
      ).toBeNull();
    }
    expect(await t.db.select().from(delegationConsumptions)).toHaveLength(0);
  });

  it("side-work-only candidates can still schedule with chosen employers regardless of job policy (ADR-0165)", async () => {
    const person = await seedPerson({ mobility: "not_looking", sideJobDesire: "open" });
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    const disclosedNo = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Side work unavailable",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Side work unavailable",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
            sideJobAcceptance: { available: false },
          },
          publishedAt: new Date("2026-07-10T00:00:00Z"),
        })
        .returning(),
    ).id;
    expect(
      await consumeStandingDelegation(t.db, context(), {
        personToken: person.subjectToken,
        jobId: disclosedNo,
        toolName: "respond_interview_slot",
        verb: "slots",
      }),
    ).not.toBeNull();
    expect(await t.db.select().from(delegationConsumptions)).toHaveLength(1);
  });

  it("keeps delegation dormant for unset intent and unknown person tokens", async () => {
    const person = await seedPerson(); // no mobility at all
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(
      await consumeStandingDelegation(t.db, context(), {
        personToken: person.subjectToken,
        jobId: crypto.randomUUID(),
        toolName: "respond_interview_slot",
        verb: "slots",
      }),
    ).toBeNull();
    expect(
      await consumeStandingDelegation(t.db, context(), {
        personToken: crypto.randomUUID(),
        jobId: crypto.randomUUID(),
        toolName: "respond_interview_slot",
        verb: "slots",
      }),
    ).toBeNull();
  });

  it("the consumption log is append-only (UPDATE/DELETE raise)", async () => {
    const person = await seedPerson(disclosing);
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    await consumeStandingDelegation(t.db, context(), {
      personToken: person.subjectToken,
      jobId: crypto.randomUUID(),
      toolName: "respond_interview_slot",
      verb: "slots",
    });
    const [row] = await t.db.select().from(delegationConsumptions);
    await expectDbRefusal(
      t.db
        .update(delegationConsumptions)
        .set({ toolName: "tampered" })
        .where(eq(delegationConsumptions.id, row?.id ?? "")),
      /append-only/,
    );
    await expectDbRefusal(
      t.db.delete(delegationConsumptions).where(eq(delegationConsumptions.id, row?.id ?? "")),
      /append-only/,
    );
  });
});

describe("person-cycle enqueueing on delegation grants", () => {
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

  it("AC7: a fresh grant enqueues one keyed cycle row; the idempotent re-grant and revoke enqueue none", async () => {
    const person = await seedPerson();
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(await pendingCycleRows(person.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: person.id },
        key: personCycleJobKey(person.id),
      },
    ]);

    // Drain the queue so a keyed re-enqueue could not hide behind the
    // job_key replace — the no-op paths must write NOTHING, not "one row".
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(0);

    await revokeStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(0);

    // A re-grant after revoke inserts a NEW active row — it wakes again.
    await grantStandingDelegation(t.db, {
      personId: person.id,
      verb: "slots",
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(1);
  });
});

// The consumption log forbids UPDATE (append-only trigger), so ordering
// fixtures write CHRONOLOGICALLY through the real choke, a tick apart —
// the occurred_at sequence IS the write sequence (the
// candidate-decisions.integration.test.ts technique).
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

/** Grant (idempotently) + consume one slot pass through the choke. */
async function consumeOne(
  person: { id: string; subjectToken: string },
  toolName: string,
  jobId: string = crypto.randomUUID(),
): Promise<void> {
  await grantStandingDelegation(t.db, { personId: person.id, verb: "slots" });
  const consumed = await consumeStandingDelegation(t.db, context(), {
    personToken: person.subjectToken,
    jobId,
    toolName,
    verb: "slots",
  });
  expect(consumed).not.toBeNull();
  await tick();
}

async function seedJob(title: string): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date("2026-07-10T00:00:00Z"),
      })
      .returning(),
  ).id;
}

describe("listDelegationConsumptionsForPersonSince", () => {
  const disclosing: Partial<CandidateProfile> = { mobility: "open_to_move", openToWork: true };

  // Simulate a historical row with a direct insert.
  async function insertRawConsumption(
    personToken: string,
    overrides: Partial<typeof delegationConsumptions.$inferInsert> = {},
  ): Promise<void> {
    await t.db.insert(delegationConsumptions).values({
      organizationId,
      provenance: "observed",
      delegationId: crypto.randomUUID(),
      personToken,
      jobId: crypto.randomUUID(),
      toolName: "raw-fixture",
      occurredAt: new Date(),
      ...overrides,
    });
  }

  it("AC1: a first call reads the default window ascending; historical rows without a grant stay on the ledger verb-less", async () => {
    const person = await seedPerson(disclosing);
    const stranger = await seedPerson(disclosing);
    const jobId = await seedJob("Senior Backend Engineer");
    // Outside the 7-day window (derived from the run's clock, no expiring literal).
    await insertRawConsumption(person.subjectToken, {
      toolName: "before-window",
      occurredAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1000),
    });
    // A historical row INSIDE the window whose grant row never existed: still
    // on the ledger (the count of "moves made on your behalf" is the full one).
    await insertRawConsumption(person.subjectToken, {
      toolName: "unknown-kind",
      occurredAt: new Date(Date.now() - 60 * 60 * 1000),
    });
    // A row a connected client wrote before connected agents lost their
    // delegation seat: kept on the ledger, verb-less like the above.
    await insertRawConsumption(person.subjectToken, {
      toolName: "client-move",
      occurredAt: new Date(Date.now() - 30 * 60 * 1000),
    });
    await consumeOne(person, "respond_interview_slot", jobId);
    await consumeOne(person, "internal-move");
    await consumeOne(stranger, "stranger-move");

    const page = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      limit: 10,
    });
    // Ascending, the stranger's and the pre-window row invisible.
    expect(page.rows.map((row) => row.toolName)).toEqual([
      "unknown-kind",
      "client-move",
      "respond_interview_slot",
      "internal-move",
    ]);
    expect(page.hasMore).toBe(false);
    expect(typeof page.nextCursor).toBe("string");
    expect(page.rows[0]).toMatchObject({ toolName: "unknown-kind", verb: null });
    expect(page.rows[1]).toMatchObject({ toolName: "client-move", verb: null });
    expect(page.rows[2]).toMatchObject({
      verb: "slots",
      toolName: "respond_interview_slot",
      organizationName: "organization A",
      jobTitle: "Senior Backend Engineer",
    });
    expect(page.rows[3]).toMatchObject({ toolName: "internal-move", verb: "slots" });
    // The view is exactly the ledger's five fields — no subject axis.
    for (const row of page.rows) {
      expect(Object.keys(row).sort()).toEqual([
        "jobTitle",
        "occurredAt",
        "organizationName",
        "toolName",
        "verb",
      ]);
    }
    expect(page.rows[2]?.occurredAt).toBeInstanceOf(Date);
  });

  it("AC2: the returned cursor hands back only what happened since — including from an empty first patrol", async () => {
    const person = await seedPerson(disclosing);

    // An empty first patrol still returns a usable window-edge cursor.
    const empty = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      limit: 10,
    });
    expect(empty.rows).toEqual([]);
    expect(empty.hasMore).toBe(false);

    await consumeOne(person, "first-move");
    const sinceEmpty = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      cursor: empty.nextCursor,
      limit: 10,
    });
    expect(sinceEmpty.rows.map((row) => row.toolName)).toEqual(["first-move"]);

    await consumeOne(person, "second-move");
    const sinceFirst = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      cursor: sinceEmpty.nextCursor,
      limit: 10,
    });
    expect(sinceFirst.rows.map((row) => row.toolName)).toEqual(["second-move"]);

    // Nothing new: an empty continuation keeps the SAME anchor.
    const idle = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      cursor: sinceFirst.nextCursor,
      limit: 10,
    });
    expect(idle.rows).toEqual([]);
    expect(idle.nextCursor).toBe(sinceFirst.nextCursor);
  });

  it("AC2: opaque garbage, tampered payloads, and shape-valid nonsense timestamps all refuse typed", async () => {
    const person = await seedPerson(disclosing);
    await expect(
      listDelegationConsumptionsForPersonSince(t.db, {
        personId: person.id,
        cursor: "not-a-cursor",
        limit: 10,
      }),
    ).rejects.toThrow(InvalidCursorError);
    const tampered = Buffer.from(
      JSON.stringify({ occurredAt: "garbage", id: crypto.randomUUID() }),
      "utf8",
    ).toString("base64url");
    await expect(
      listDelegationConsumptionsForPersonSince(t.db, {
        personId: person.id,
        cursor: tampered,
        limit: 10,
      }),
    ).rejects.toThrow(InvalidCursorError);
    // Passes the shape regex, refused by the DB cast (month 13 → 22008/22007).
    const nonsense = Buffer.from(
      JSON.stringify({ occurredAt: "2026-13-01 00:00:00+00", id: crypto.randomUUID() }),
      "utf8",
    ).toString("base64url");
    await expect(
      listDelegationConsumptionsForPersonSince(t.db, {
        personId: person.id,
        cursor: nonsense,
        limit: 10,
      }),
    ).rejects.toThrow(InvalidCursorError);
  });

  it("AC3: keyset continuation under limit neither drops nor duplicates", async () => {
    const person = await seedPerson(disclosing);
    const names = ["move-1", "move-2", "move-3", "move-4", "move-5"];
    for (const name of names) {
      await consumeOne(person, name);
    }
    const p1 = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      limit: 2,
    });
    expect(p1.hasMore).toBe(true);
    const p2 = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      cursor: p1.nextCursor,
      limit: 2,
    });
    expect(p2.hasMore).toBe(true);
    const p3 = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: person.id,
      cursor: p2.nextCursor,
      limit: 2,
    });
    expect(p3.hasMore).toBe(false);
    expect([...p1.rows, ...p2.rows, ...p3.rows].map((row) => row.toolName)).toEqual(names);
  });

  it("refuses a limit outside 1..100 and reads an unknown person as empty with a cursor", async () => {
    await expect(
      listDelegationConsumptionsForPersonSince(t.db, { personId: crypto.randomUUID(), limit: 0 }),
    ).rejects.toThrow(RangeError);
    const page = await listDelegationConsumptionsForPersonSince(t.db, {
      personId: crypto.randomUUID(),
      limit: 10,
    });
    expect(page.rows).toEqual([]);
    expect(page.hasMore).toBe(false);
    expect(typeof page.nextCursor).toBe("string");
  });
});
