import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  EvaluationRefusedError,
  evaluationStatesFor,
  getCandidateEvaluation,
  type SaveCandidateEvaluationInput,
  saveCandidateEvaluation,
} from "./evaluations";
import {
  candidateEvaluations,
  impressions,
  interests,
  jobStaffAssignments,
  notificationDeliveries,
  orgMemberships,
  organizations,
  persons,
} from "./schema";
import { addTalentPoolMember, getTalentPool, saveTalentPool } from "./talent-pools";
import {
  createTestDb,
  first,
  seedJob,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { waitForLockWaiters } from "./testing/lock-waiters";
import { CANDIDATE_PROFILE_VERSION, type DisclosureContext } from "@matchwire/schema";

/**
 * Real-database coverage of candidate-evaluation choke points per ADR-0056:
 * the single S/A/B grade
 * axis (S included), the narrowed
 * {grade, note, updatedAt} contract, and the changed-note-only 300-char
 * write limit that never blocks resending a stored legacy note.
 */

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
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

/** A candidate surfaced to organization A (a released match card), the one an evaluation names. */
async function seedPerson(overrides: { name?: string } = {}) {
  const name = overrides.name ?? "Evaluated Person";
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning(),
  );
  await surfaceForTest(t.db, { organizationId, personId: person.id });
  return person;
}

/**
 * The writer and the read as a service key bound to nobody, which sees every
 * job open to all staff — where {@link seedPerson} surfaces each candidate.
 */
const saveUnbound = (
  db: TestDb["db"],
  ctx: DisclosureContext,
  input: SaveCandidateEvaluationInput,
) => saveCandidateEvaluation(db, ctx, { personId: null }, input);
const getUnbound = (db: TestDb["db"], ctx: DisclosureContext, personId: string) =>
  getCandidateEvaluation(db, ctx, { personId: null }, personId);

async function evaluationRows() {
  return await t.db.select().from(candidateEvaluations);
}

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(EvaluationRefusedError);
  expect((error as EvaluationRefusedError).reason).toBe(reason);
}

describe("saveCandidateEvaluation create and merge", () => {
  it("creates the row with the given fields and returns the narrowed working state", async () => {
    const person = await seedPerson();
    const saved = await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "S",
      note: "Schedule the first interview soon",
    });
    expect(saved.grade).toBe("S");
    expect(saved.note).toBe("Schedule the first interview soon");
    expect(await evaluationRows()).toHaveLength(1);
  });

  it("re-save merges: omitted fields unchanged, grade null clears, note replaces whole", async () => {
    const person = await seedPerson();
    await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "A",
      note: "memo",
    });
    const merged = await saveUnbound(t.db, context(), {
      personId: person.id,
      note: "Rewrite",
    });
    expect(merged.grade).toBe("A");
    expect(merged.note).toBe("Rewrite");

    const cleared = await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: null,
    });
    expect(cleared.grade).toBeNull();
    expect(cleared.note).toBe("Rewrite");
    expect(await evaluationRows()).toHaveLength(1);
  });

  it("malformed note/grade throw (caller bug), zero writes", async () => {
    const person = await seedPerson();
    // Past the 2000-char READ ceiling: a structural ZodError, not a refusal.
    await expect(
      saveUnbound(t.db, context(), {
        personId: person.id,
        note: "a".repeat(2001),
      }),
    ).rejects.toThrow();
    await expect(
      saveUnbound(t.db, context(), {
        personId: person.id,
        // biome-ignore lint/suspicious/noExplicitAny: deliberately malformed.
        grade: "C" as any,
      }),
    ).rejects.toThrow();
    expect(await evaluationRows()).toHaveLength(0);
  });
});

/**
 * Two people save at the same moment. A save that names only the grade, or
 * only the note, fills the other field from the row it read — so it has to
 * read that row under the row lock, or it writes back a value another save
 * replaced a moment earlier. The order is made deterministic with a third
 * connection: it holds the evaluation row, each save is confirmed waiting on
 * that lock before the next starts (the row lock's queue is first-come), and
 * then the holder lets go.
 */
describe("saves arriving together keep each other's field", () => {
  type Fields = { grade?: "S" | "A" | "B" | null; note?: string };

  /**
   * Run the saves in the given order behind a held row lock. A wait that
   * times out still releases the holder and settles every started save, so
   * a failing run reports its own assertion rather than a held lock.
   */
  async function inOrder(
    personId: string,
    saves: readonly Fields[],
  ): Promise<Array<PromiseSettledResult<unknown>>> {
    let release = (): void => {};
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held = (): void => {};
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    let lockedRows = 0;
    const holder = t.db.transaction(async (tx) => {
      const locked = await tx
        .select({ id: candidateEvaluations.id })
        .from(candidateEvaluations)
        .where(eq(candidateEvaluations.personId, personId))
        .for("update");
      lockedRows = locked.length;
      held();
      await released;
    });
    await holding;
    if (lockedRows !== 1) {
      release();
      await holder;
      throw new Error(`the holder locked ${lockedRows} evaluation rows, expected 1`);
    }
    // Each save is settled where it starts: a refusal that lands before the
    // caller looks is a result here, never an unhandled rejection.
    const started: Array<Promise<PromiseSettledResult<unknown>>> = [];
    try {
      for (const fields of saves) {
        const save = saveUnbound(t.db, context(), {
          personId,
          ...fields,
        });
        started.push(Promise.allSettled([save]).then(first));
        await waitForLockWaiters(t.db, started.length);
      }
    } finally {
      release();
      await holder;
    }
    return await Promise.all(started);
  }
  async function seedEvaluated() {
    const person = await seedPerson();
    await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "B",
      note: "Original note",
    });
    return person;
  }
  async function stored() {
    const rows = await evaluationRows();
    expect(rows).toHaveLength(1);
    return { grade: first(rows).grade, note: first(rows).note };
  }

  it("a grade-only save first, a note-only save second: both are stored", async () => {
    const person = await seedEvaluated();
    const results = await inOrder(person.id, [{ grade: "S" }, { note: "New note" }]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await stored()).toEqual({ grade: "S", note: "New note" });
  });

  it("a note-only save first, a grade-only save second: both are stored", async () => {
    const person = await seedEvaluated();
    const results = await inOrder(person.id, [{ note: "New note" }, { grade: "S" }]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(await stored()).toEqual({ grade: "S", note: "New note" });
  });

  it("first saves of a never-evaluated person: one row holding both fields, every time", async () => {
    for (let round = 0; round < 20; round += 1) {
      const person = await seedPerson({ name: `First Save ${round}` });
      const results = await Promise.allSettled([
        saveUnbound(t.db, context(), {
          personId: person.id,
          grade: "A",
        }),
        saveUnbound(t.db, context(), {
          personId: person.id,
          note: "First note",
        }),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      const rows = (await evaluationRows()).filter((row) => row.personId === person.id);
      expect(rows).toHaveLength(1);
      expect({ grade: first(rows).grade, note: first(rows).note }).toEqual({
        grade: "A",
        note: "First note",
      });
    }
  });

  it("three first saves of a never-evaluated person: the note survives the two that lost the insert", async () => {
    for (let round = 0; round < 20; round += 1) {
      const person = await seedPerson({ name: `Three First Saves ${round}` });
      const save = (fields: Fields) =>
        saveUnbound(t.db, context(), {
          personId: person.id,
          ...fields,
        });
      const results = await Promise.allSettled([
        save({ grade: "A" }),
        save({ note: "First note" }),
        save({ grade: "S" }),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled", "fulfilled"]);
      const rows = (await evaluationRows()).filter((row) => row.personId === person.id);
      expect(rows).toHaveLength(1);
      expect(first(rows).note).toBe("First note");
      expect(["A", "S"]).toContain(first(rows).grade);
    }
  });

  it("a refused over-long note behind a grade save leaves the grade stored and the note as it was", async () => {
    const person = await seedEvaluated();
    const [gradeSave, noteSave] = await inOrder(person.id, [
      { grade: "S" },
      { note: "a".repeat(301) },
    ]);
    expect(gradeSave?.status).toBe("fulfilled");
    expect(noteSave?.status).toBe("rejected");
    const reason = noteSave?.status === "rejected" ? noteSave.reason : undefined;
    expect(reason).toBeInstanceOf(EvaluationRefusedError);
    expect((reason as EvaluationRefusedError).reason).toBe("note_too_long");
    expect(await stored()).toEqual({ grade: "S", note: "Original note" });
  });
});

describe("changed-note 300-character write limit", () => {
  it("refuses a CHANGED note over 300 chars with note_too_long, zero writes", async () => {
    const person = await seedPerson();
    await expectRefusal(
      saveUnbound(t.db, context(), {
        personId: person.id,
        grade: "A",
        note: "a".repeat(301),
      }),
      "note_too_long",
    );
    expect(await evaluationRows()).toHaveLength(0);
    // The 300-char boundary itself is accepted.
    const saved = await saveUnbound(t.db, context(), {
      personId: person.id,
      note: "€".repeat(300),
    });
    expect(saved.note).toHaveLength(300);
  });

  it("resending a stored legacy long note (≤2000) verbatim never blocks a grade edit", async () => {
    const person = await seedPerson();
    const legacyNote = "Urgent referral\n".concat("€".repeat(600));
    // Simulate a migration-folded / legacy row: written directly, past 300.
    await t.db.insert(candidateEvaluations).values({
      organizationId: organizationId,
      personId: person.id,
      grade: "A",
      note: legacyNote,
    });
    // The form round-trips the whole note — unchanged, any length ≤ 2000.
    const saved = await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "S",
      note: legacyNote,
    });
    expect(saved.grade).toBe("S");
    expect(saved.note).toBe(legacyNote);
    // …but CHANGING that note is held to the 300-char write limit.
    await expectRefusal(
      saveUnbound(t.db, context(), {
        personId: person.id,
        note: `${legacyNote} Addition`,
      }),
      "note_too_long",
    );
    expect((await getUnbound(t.db, context(), person.id))?.note).toBe(legacyNote);
  });
});

describe("person_not_found refusal (zero-write, no existence oracle)", () => {
  it("garbage ≡ nonexistent ≡ erased — ONE indistinguishable shape, zero writes", async () => {
    const erased = await seedPerson({ name: "Erased" });
    // Delete the erased person directly (simulating a completed erasure).
    await t.db.delete(persons).where(eq(persons.id, erased.id));

    for (const personId of ["not-a-uuid", randomUUID(), erased.id]) {
      await expectRefusal(
        saveUnbound(t.db, context(), { personId, grade: "A" }),
        "person_not_found",
      );
      await expectRefusal(getUnbound(t.db, context(), personId), "person_not_found");
    }
    expect(await evaluationRows()).toHaveLength(0);
  });
});

describe("a candidate who never surfaced to the organization through a job the staff member can see", () => {
  /** A person with no record at the organization: the candidate side of the walk. */
  async function seedStranger() {
    return first(
      await t.db
        .insert(persons)
        .values({
          name: "Stranger",
          // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Stranger" } } as any,
        })
        .returning(),
    );
  }

  async function seedStaff(role: "admin" | "member") {
    const staff = await seedStranger();
    await t.db.insert(orgMemberships).values({ organizationId, personId: staff.id, role });
    return { personId: staff.id };
  }

  /** Both calls, refused exactly as an id that names no one is. */
  async function expectAnsweredAsNoOne(viewer: { personId: string | null }, personId: string) {
    for (const named of [personId, randomUUID()]) {
      await expectRefusal(
        saveCandidateEvaluation(t.db, context(), viewer, { personId: named, grade: "S" }),
        "person_not_found",
      );
      await expectRefusal(
        getCandidateEvaluation(t.db, context(), viewer, named),
        "person_not_found",
      );
    }
  }

  it("refuses a candidate met only by another organization like an id that names no one, writes nothing, and reads no row that already stands", async () => {
    const stranger = await seedStranger();
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: stranger.id });
    await expectAnsweredAsNoOne({ personId: null }, stranger.id);
    expect(await evaluationRows()).toHaveLength(0);
    // A row written straight into the table is not read for them either.
    await t.db
      .insert(candidateEvaluations)
      .values({ organizationId, personId: stranger.id, grade: "A", note: "Directly inserted row" });
    await expectRefusal(
      getCandidateEvaluation(t.db, context(), { personId: null }, stranger.id),
      "person_not_found",
    );
  });

  it("refuses a candidate met only on an assignee-only job to every staff member who cannot see it, and serves its assignee", async () => {
    const assignee = await seedStaff("member");
    const colleague = await seedStaff("member");
    const admin = await seedStaff("admin");
    const hiddenJobId = await seedJob(t.db, organizationId, {
      assigneeOnly: true,
      publishedAt: new Date(),
    });
    await t.db.insert(jobStaffAssignments).values({
      organizationId,
      jobId: hiddenJobId,
      personId: assignee.personId,
      role: "owner",
    });
    const candidate = await seedStranger();
    await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId: hiddenJobId });

    for (const viewer of [colleague, admin, { personId: null }]) {
      await expectAnsweredAsNoOne(viewer, candidate.id);
    }
    expect(await evaluationRows()).toHaveLength(0);

    const saved = await saveCandidateEvaluation(t.db, context(), assignee, {
      personId: candidate.id,
      grade: "S",
    });
    expect(saved.grade).toBe("S");
    expect((await getCandidateEvaluation(t.db, context(), assignee, candidate.id))?.grade).toBe(
      "S",
    );
    // The row now standing changes nothing the others are answered.
    await expectAnsweredAsNoOne(colleague, candidate.id);
  });
});

describe("zero side-signals (spec: evaluation is invisible working state)", () => {
  it("the full evaluation lifecycle produces 0 notification_deliveries, 0 interests, 0 impressions", async () => {
    const person = await seedPerson();
    await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "S",
      note: "memo",
    });
    await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: null,
    });
    await getUnbound(t.db, context(), person.id);
    await evaluationStatesFor(t.db, context(), [person.id]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await t.db.select().from(impressions)).toHaveLength(0);
  });
});

describe("pool aggregates on the grade axis", () => {
  it("counts graded members including S as evaluated and ignores comments alone and nonmembers", async () => {
    const pool = await saveTalentPool(
      t.db,
      context(),
      { personId: null },
      { name: "ML infrastructure" },
    );
    const graded = await seedPerson({ name: "Graded" });
    const commented = await seedPerson({ name: "Commented Only" });
    const nonMember = await seedPerson({ name: "Non Member" });
    for (const person of [graded, commented]) {
      await addTalentPoolMember(t.db, context(), {
        poolId: pool.id,
        personId: person.id,
        source: "manual",
      });
    }

    const before = await getTalentPool(t.db, context(), { personId: null }, pool.id);
    expect(before.aggregates).toEqual({
      members: 2,
      uncontacted: 2,
      evaluated: 0,
      unevaluated: 2,
    });

    await saveUnbound(t.db, context(), {
      personId: graded.id,
      grade: "S",
    });
    await saveUnbound(t.db, context(), {
      personId: commented.id,
      note: "Comment only",
    });
    // A non-member's evaluation must move no pool's counts.
    await saveUnbound(t.db, context(), {
      personId: nonMember.id,
      grade: "B",
    });

    const after = await getTalentPool(t.db, context(), { personId: null }, pool.id);
    expect(after.aggregates).toEqual({
      members: 2,
      uncontacted: 2,
      evaluated: 1,
      unevaluated: 1,
    });

    // Clearing the grade returns the member to the unevaluated bucket.
    await saveUnbound(t.db, context(), {
      personId: graded.id,
      grade: null,
    });
    const cleared = await getTalentPool(t.db, context(), { personId: null }, pool.id);
    expect(cleared.aggregates.evaluated).toBe(0);
    expect(cleared.aggregates.unevaluated).toBe(2);
  });
});

describe("single and bulk evaluation reads", () => {
  it("getCandidateEvaluation returns undefined for a never-evaluated person and the state after a save", async () => {
    const person = await seedPerson();
    expect(await getUnbound(t.db, context(), person.id)).toBeUndefined();
    await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "B",
      note: "Pending",
    });
    const state = await getUnbound(t.db, context(), person.id);
    expect(state?.grade).toBe("B");
    expect(state?.note).toBe("Pending");
    expect(state?.updatedAt).toMatch(/T.*Z$/);
  });

  it("a legacy long note (≤2000) still parses through the read contract", async () => {
    const person = await seedPerson();
    const legacyNote = "Urgent\n".concat("€".repeat(1990));
    await t.db.insert(candidateEvaluations).values({
      organizationId: organizationId,
      personId: person.id,
      grade: "A",
      note: legacyNote,
    });
    const state = await getUnbound(t.db, context(), person.id);
    expect(state?.note).toBe(legacyNote);
    const states = await evaluationStatesFor(t.db, context(), [person.id]);
    expect(states.get(person.id)?.note).toBe(legacyNote);
  });

  it("evaluationStatesFor maps evaluated ids only — unknown/garbage ids simply absent", async () => {
    const evaluated = await seedPerson({ name: "Evaluated" });
    const untouched = await seedPerson({ name: "Untouched" });
    await saveUnbound(t.db, context(), {
      personId: evaluated.id,
      grade: "A",
    });
    const states = await evaluationStatesFor(t.db, context(), [
      evaluated.id,
      untouched.id,
      randomUUID(),
      "not-a-uuid",
    ]);
    expect(states.size).toBe(1);
    expect(states.get(evaluated.id)?.grade).toBe("A");
    expect(await evaluationStatesFor(t.db, context(), [])).toEqual(new Map());
  });

  it("evaluations are org-scoped: the other org reads nothing and writes its OWN row", async () => {
    const person = await seedPerson();
    // The person surfaced to both organizations: each holds its own evaluation.
    await surfaceForTest(t.db, { organizationId: otherOrganizationId, personId: person.id });
    await saveUnbound(t.db, context(), {
      personId: person.id,
      grade: "A",
    });
    // The other org holds no evaluation for the (service-global) person yet.
    expect(await getUnbound(t.db, otherContext(), person.id)).toBeUndefined();
    expect((await evaluationStatesFor(t.db, otherContext(), [person.id])).size).toBe(0);
    // Its write lands in its own org and never touches this org's row.
    await saveUnbound(t.db, otherContext(), {
      personId: person.id,
      grade: "B",
    });
    expect((await getUnbound(t.db, context(), person.id))?.grade).toBe("A");
    expect((await getUnbound(t.db, otherContext(), person.id))?.grade).toBe("B");
  });
});
