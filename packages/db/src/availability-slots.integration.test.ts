import {
  addCalendarDays,
  type AvailabilityNoteRead,
  type CandidateProfile,
  DEFAULT_INTERVIEW_LEAD_TIME,
  expandAvailabilityNoteBands,
  JOB_POSTING_VERSION,
  leadTimeBoundary,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  CANDIDATE_PROFILE_VERSION,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addAvailabilitySlot,
  addAvailabilitySlotsMerged,
  AvailabilitySlotDateOrderError,
  AvailabilitySlotIntervalsError,
  AvailabilitySlotRefusedError,
  deleteAvailabilitySlot,
  listAvailabilitySlots,
  listAvailabilitySlotsWithRecentPast,
  moveAvailabilitySlot,
  registerAvailabilityFromNote,
} from "./availability-slots";
import { setPersonTimeZone } from "./candidate-profile";
import { proposeInterviewSlot, respondToInterviewSlot } from "./interview-slots";
import { availabilitySlots, interviewSlots, jobs, organizations, persons } from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * Real-database coverage of the candidate availability seam per ADR-0056.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

async function expectError(
  promise: Promise<unknown>,
  // biome-ignore lint/suspicious/noExplicitAny: error-class constructor for instanceof.
  kind: new (...args: any[]) => Error,
): Promise<unknown> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(kind);
  return error;
}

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

async function seedPerson(overrides: { name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: resume as CandidateProfile,
      })
      .returning(),
  );
}

const hours = (n: number) => new Date(Date.now() + n * 60 * 60 * 1000);

async function allRowCount(): Promise<number> {
  const rows = await t.db.select({ id: availabilitySlots.id }).from(availabilitySlots);
  return rows.length;
}

/** drizzle wraps the pg error — the constraint name sits in the cause chain. */
function errorChain(error: unknown): string {
  const chain: string[] = [];
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    chain.push(cursor.message);
  }
  return chain.join(" | ");
}

describe("addAvailabilitySlot", () => {
  it("adds a slot through the choke point and returns the parsed row", async () => {
    const person = await seedPerson();
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });
    expect(slot.personId).toBe(person.id);
    expect(slot.source).toBe("manual");
    expect(slot.endsAt.getTime()).toBeGreaterThan(slot.startsAt.getTime());
    expect(await listAvailabilitySlots(t.db, person.id)).toHaveLength(1);
  });

  it("refuses endsAt <= startsAt with a typed error and zero writes", async () => {
    const person = await seedPerson();
    const at = hours(24);
    await expectError(
      addAvailabilitySlot(t.db, {
        personId: person.id,
        startsAt: at,
        endsAt: at,
        source: "manual",
      }),
      AvailabilitySlotDateOrderError,
    );
    await expectError(
      addAvailabilitySlot(t.db, {
        personId: person.id,
        startsAt: hours(26),
        endsAt: hours(24),
        source: "manual",
      }),
      AvailabilitySlotDateOrderError,
    );
    expect(await allRowCount()).toBe(0);
  });

  it("the DB CHECK mirrors the date-order refusal", async () => {
    const person = await seedPerson();
    const at = hours(24);
    const error = await t.db
      .insert(availabilitySlots)
      .values({ personId: person.id, startsAt: at, endsAt: at, source: "manual" })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(errorChain(error)).toMatch(/availability_slots_date_order_check/);
  });

  it("the DB CHECK refuses a source outside the enum", async () => {
    const person = await seedPerson();
    const error = await t.db
      .execute(
        sql`INSERT INTO availability_slots (person_id, starts_at, ends_at, source)
            VALUES (${person.id}, now() + interval '1 day', now() + interval '1 day 2 hours', 'sync')`,
      )
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(errorChain(error)).toMatch(/availability_slots_source_check/);
  });

  it("a nonexistent and a garbage personId are one indistinguishable refusal (zero writes)", async () => {
    const input = { startsAt: hours(24), endsAt: hours(26), source: "manual" as const };
    const errors = await Promise.all([
      expectError(
        addAvailabilitySlot(t.db, { ...input, personId: "not-a-uuid" }),
        AvailabilitySlotRefusedError,
      ),
      expectError(
        addAvailabilitySlot(t.db, {
          ...input,
          personId: "00000000-0000-4000-8000-00000000dead",
        }),
        AvailabilitySlotRefusedError,
      ),
    ]);
    const messages = new Set(errors.map((e) => (e as Error).message));
    expect(messages.size).toBe(1);
    expect(await allRowCount()).toBe(0);
  });

  it("does not refuse a past interval (the list hides it — agent bulk writes never fail halfway)", async () => {
    const person = await seedPerson();
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(-4),
      endsAt: hours(-2),
      source: "agent",
    });
    expect(slot.source).toBe("agent");
    expect(await listAvailabilitySlots(t.db, person.id)).toHaveLength(0);
  });
});

describe("listAvailabilitySlots", () => {
  it("lists only the future (ends_at > now()) in starts_at order, excluding other persons", async () => {
    const person = await seedPerson();
    const sibling = await seedPerson({ name: "Sibling" });
    const stranger = await seedPerson({ name: "Stranger" });
    // Past slot: hidden. In-progress slot (started, not yet ended): visible.
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(-4),
      endsAt: hours(-2),
      source: "manual",
    });
    const inProgress = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(-1),
      endsAt: hours(1),
      source: "manual",
    });
    const later = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(48),
      endsAt: hours(50),
      source: "agent",
    });
    const sooner = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });
    await addAvailabilitySlot(t.db, {
      personId: sibling.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });
    await addAvailabilitySlot(t.db, {
      personId: stranger.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });

    const listed = await listAvailabilitySlots(t.db, person.id);
    expect(listed.map((slot) => slot.id)).toEqual([inProgress.id, sooner.id, later.id]);
  });

  it("lists empty for a nonexistent or garbage person id (no existence oracle)", async () => {
    expect(await listAvailabilitySlots(t.db, "00000000-0000-4000-8000-00000000dead")).toEqual([]);
    expect(await listAvailabilitySlots(t.db, "not-a-uuid")).toEqual([]);
  });

  it("the display read keeps a 7-day grace the strict read never gains", async () => {
    const person = await seedPerson();
    const yesterday = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(-26),
      endsAt: hours(-24),
      source: "manual",
    });
    // Beyond the grace: gone from every read.
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(-8 * 24 - 2),
      endsAt: hours(-8 * 24),
      source: "manual",
    });
    const future = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });
    expect((await listAvailabilitySlots(t.db, person.id)).map((slot) => slot.id)).toEqual([
      future.id,
    ]);
    expect(
      (await listAvailabilitySlotsWithRecentPast(t.db, person.id)).map((slot) => slot.id),
    ).toEqual([yesterday.id, future.id]);
    expect(await listAvailabilitySlotsWithRecentPast(t.db, "not-a-uuid")).toEqual([]);
  });
});

describe("deleteAvailabilitySlot", () => {
  it("hard-deletes the person's own slot", async () => {
    const person = await seedPerson();
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });
    await deleteAvailabilitySlot(t.db, { personId: person.id, slotId: slot.id });
    expect(await allRowCount()).toBe(0);
  });

  it("someone else's row and a garbage id are one indistinguishable refusal (zero writes)", async () => {
    const person = await seedPerson();
    const sibling = await seedPerson({ name: "Sibling" });
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "manual",
    });
    const errors = await Promise.all([
      expectError(
        deleteAvailabilitySlot(t.db, { personId: sibling.id, slotId: slot.id }),
        AvailabilitySlotRefusedError,
      ),
      expectError(
        deleteAvailabilitySlot(t.db, { personId: person.id, slotId: "not-a-uuid" }),
        AvailabilitySlotRefusedError,
      ),
      expectError(
        deleteAvailabilitySlot(t.db, {
          personId: person.id,
          slotId: "00000000-0000-4000-8000-00000000dead",
        }),
        AvailabilitySlotRefusedError,
      ),
    ]);
    const messages = new Set(errors.map((e) => (e as Error).message));
    expect(messages.size).toBe(1);
    expect(await allRowCount()).toBe(1);
  });
});

describe("setPersonTimeZone", () => {
  it("saves and clears the IANA time zone without touching resume or the profile version", async () => {
    const person = await seedPerson();
    await setPersonTimeZone(t.db, {
      personId: person.id,
      timeZone: "America/Los_Angeles",
    });
    const [updated] = await t.db.select().from(persons);
    expect(updated?.timeZone).toBe("America/Los_Angeles");
    expect(updated?.resume).toEqual(resume);

    await setPersonTimeZone(t.db, { personId: person.id, timeZone: null });
    const [cleared] = await t.db.select().from(persons);
    expect(cleared?.timeZone).toBeNull();
  });

  it("refuses a non-IANA string at the boundary (zero writes)", async () => {
    const person = await seedPerson();
    await expect(
      setPersonTimeZone(t.db, { personId: person.id, timeZone: "JST" }),
    ).rejects.toThrow();
    const [row] = await t.db.select().from(persons);
    expect(row?.timeZone).toBeNull();
  });

  it("refuses a nonexistent person", async () => {
    const person = await seedPerson();
    await expect(
      setPersonTimeZone(t.db, {
        personId: "00000000-0000-4000-8000-00000000dead",
        timeZone: "Asia/Tokyo",
      }),
    ).rejects.toThrow(RangeError);
    const [row] = await t.db.select().from(persons).where(eq(persons.id, person.id));
    expect(row?.timeZone).toBeNull();
  });
});

describe("addAvailabilitySlotsMerged", () => {
  // A fixed minute-aligned base one day ahead keeps touch-exact boundaries
  // deterministic (each `hours()` call reads its own now()).
  const minuteAlignedNow = Math.floor(Date.now() / 60_000) * 60_000;
  const base = minuteAlignedNow + 24 * 60 * 60 * 1000;
  const at = (h: number) => new Date(base + h * 60 * 60 * 1000);
  const interval = (from: number, to: number) => ({ startsAt: at(from), endsAt: at(to) });

  async function allRows() {
    return await t.db
      .select()
      .from(availabilitySlots)
      .orderBy(availabilitySlots.startsAt, availabilitySlots.id);
  }

  it("adds disjoint intervals as-is (no absorption, honest count)", async () => {
    const person = await seedPerson();
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [interval(10, 11), interval(14, 15)],
      source: "manual",
    });
    expect(result.addedCount).toBe(2);
    expect(result.deletedSlotIds).toEqual([]);
    expect(result.created.map((slot) => [slot.startsAt, slot.endsAt])).toEqual([
      [at(10), at(11)],
      [at(14), at(15)],
    ]);
    expect(await allRowCount()).toBe(2);
  });

  it("levels overlapping AND touching rows into one union row (hard-delete + insert, one transaction)", async () => {
    const person = await seedPerson();
    const a = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "manual",
    });
    const b = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(12),
      endsAt: at(13),
      source: "manual",
    });
    // 10:30–12:00 overlaps A and touches B — one blob 10:00–13:00.
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(10.5), endsAt: at(12) }],
      source: "manual",
    });
    expect(result.addedCount).toBe(1);
    expect([...result.deletedSlotIds].sort()).toEqual([a.id, b.id].sort());
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(10));
    expect(rows[0]?.endsAt).toEqual(at(13));
  });

  it("AC2: the union row's source is the highest of manual > note > agent over the input and the absorbed rows", async () => {
    const person = await seedPerson();
    // note ∪ agent → note; manual ∪ note → manual; note alone stays note.
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "agent",
    });
    await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [
        { startsAt: at(10.5), endsAt: at(11.5) },
        { startsAt: at(20), endsAt: at(21) },
      ],
      source: "note",
    });
    expect((await allRows()).map((row) => row.source)).toEqual(["note", "note"]);
    await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(9), endsAt: at(10.25) }],
      source: "manual",
    });
    expect((await allRows()).map((row) => [row.source, row.startsAt, row.endsAt])).toEqual([
      ["manual", at(9), at(11.5)],
      ["note", at(20), at(21)],
    ]);
    // A note input that touches a manual row keeps the hand's mark.
    await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(11.5), endsAt: at(12) }],
      source: "note",
    });
    expect((await allRows())[0]?.source).toBe("manual");
  });

  it("absorbs an agent-written row and the union row is source manual", async () => {
    const person = await seedPerson();
    const agentRow = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "agent",
    });
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(10.5), endsAt: at(11.5) }],
      source: "manual",
    });
    expect(result.deletedSlotIds).toEqual([agentRow.id]);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("manual");
    expect(rows[0]?.startsAt).toEqual(at(10));
    expect(rows[0]?.endsAt).toEqual(at(11.5));
  });

  it("merges across a local midnight — the verb is a pure instant calculus with no day bucket", async () => {
    const person = await seedPerson();
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(23),
      endsAt: at(25),
      source: "manual",
    });
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(24.5), endsAt: at(26) }],
      source: "manual",
    });
    expect(result.addedCount).toBe(1);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(23));
    expect(rows[0]?.endsAt).toEqual(at(26));
  });

  it("absorbs transitively: a blob that swallowed one row reaches the next touching row", async () => {
    const person = await seedPerson();
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(11),
      endsAt: at(12),
      source: "manual",
    });
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(12),
      endsAt: at(13),
      source: "manual",
    });
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [interval(10, 11)],
      source: "manual",
    });
    expect(result.addedCount).toBe(1);
    expect(result.deletedSlotIds).toHaveLength(2);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(10));
    expect(rows[0]?.endsAt).toEqual(at(13));
  });

  it("does not count an input wholly inside the existing union, and leaves that row untouched", async () => {
    const person = await seedPerson();
    const existing = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(12),
      source: "manual",
    });
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(10.5), endsAt: at(11) }, interval(14, 15)],
      source: "manual",
    });
    expect(result.addedCount).toBe(1);
    expect(result.deletedSlotIds).toEqual([]);
    const rows = await allRows();
    expect(rows).toHaveLength(2);
    // The covered input's row survives with its identity — no id churn.
    expect(rows[0]?.id).toBe(existing.id);
  });

  it("is a zero-write no-op when every input is already covered (addedCount 0)", async () => {
    const person = await seedPerson();
    const existing = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(12),
      source: "manual",
    });
    const identical = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [interval(10, 12)],
      source: "manual",
    });
    expect(identical).toEqual({ created: [], deletedSlotIds: [], addedCount: 0 });
    const inside = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(10.5), endsAt: at(11) }],
      source: "manual",
    });
    expect(inside).toEqual({ created: [], deletedSlotIds: [], addedCount: 0 });
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(existing.id);
  });

  it("leaves an unconnected row inside the probe span untouched", async () => {
    const person = await seedPerson();
    const island = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(12),
      endsAt: at(13),
      source: "manual",
    });
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [interval(10, 11), interval(14, 15)],
      source: "manual",
    });
    expect(result.addedCount).toBe(2);
    expect(result.deletedSlotIds).toEqual([]);
    const rows = await allRows();
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.id)).toContain(island.id);
  });

  it("never merges across persons", async () => {
    const person = await seedPerson();
    const other = await seedPerson({ name: "Other Person" });
    const foreign = await addAvailabilitySlot(t.db, {
      personId: other.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "manual",
    });
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: at(10.5), endsAt: at(11.5) }],
      source: "manual",
    });
    expect(result.deletedSlotIds).toEqual([]);
    const rows = await allRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.id)).toContain(foreign.id);
  });

  it("refuses a reversed or empty interval with zero writes", async () => {
    const person = await seedPerson();
    for (const bad of [interval(11, 10), interval(10, 10)]) {
      await expectError(
        addAvailabilitySlotsMerged(t.db, {
          personId: person.id,
          intervals: [interval(14, 15), bad],
          source: "manual",
        }),
        AvailabilitySlotDateOrderError,
      );
    }
    expect(await allRowCount()).toBe(0);
  });

  it("refuses garbage and unknown person ids as ONE indistinguishable refusal (zero writes)", async () => {
    for (const personId of ["not-a-uuid", "00000000-0000-4000-8000-00000000dead"]) {
      const error = (await expectError(
        addAvailabilitySlotsMerged(t.db, {
          personId,
          intervals: [interval(10, 11)],
          source: "manual",
        }),
        AvailabilitySlotRefusedError,
      )) as AvailabilitySlotRefusedError;
      expect(error.reason).toBe("person_not_found");
    }
    expect(await allRowCount()).toBe(0);
  });

  it("refuses an empty batch and a batch over 100 intervals (all or nothing)", async () => {
    const person = await seedPerson();
    const empty = (await expectError(
      addAvailabilitySlotsMerged(t.db, { personId: person.id, intervals: [], source: "manual" }),
      AvailabilitySlotIntervalsError,
    )) as AvailabilitySlotIntervalsError;
    expect(empty.reason).toBe("empty");
    const tooMany = (await expectError(
      addAvailabilitySlotsMerged(t.db, {
        personId: person.id,
        intervals: Array.from({ length: 101 }, (_, i) => interval(i * 2, i * 2 + 1)),
        source: "manual",
      }),
      AvailabilitySlotIntervalsError,
    )) as AvailabilitySlotIntervalsError;
    expect(tooMany.reason).toBe("too_many");
    expect(await allRowCount()).toBe(0);
  });

  it("unions overlapping inputs within one batch before writing", async () => {
    const person = await seedPerson();
    const result = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [interval(10, 11), { startsAt: at(10.5), endsAt: at(12) }],
      source: "manual",
    });
    expect(result.addedCount).toBe(2);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(10));
    expect(rows[0]?.endsAt).toEqual(at(12));
  });
});

describe("moveAvailabilitySlot", () => {
  const minuteAlignedNow = Math.floor(Date.now() / 60_000) * 60_000;
  const base = minuteAlignedNow + 48 * 60 * 60 * 1000;
  const at = (h: number) => new Date(base + h * 60 * 60 * 1000);

  async function allRows() {
    return await t.db
      .select()
      .from(availabilitySlots)
      .orderBy(availabilitySlots.startsAt, availabilitySlots.id);
  }

  it("replaces the row's interval in one transaction (delete + merged insert)", async () => {
    const person = await seedPerson();
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "manual",
    });
    const result = await moveAvailabilitySlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      startsAt: at(14),
      endsAt: at(15.5),
    });
    expect(result.created).toHaveLength(1);
    expect(result.deletedSlotIds).toEqual([]);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(14));
    expect(rows[0]?.endsAt).toEqual(at(15.5));
    expect(rows[0]?.source).toBe("manual");
  });

  it("a moved interval levels with a neighboring row (union, absorbed row hard-deleted)", async () => {
    const person = await seedPerson();
    const moving = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "manual",
    });
    const neighbor = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(14),
      endsAt: at(15),
      source: "agent",
    });
    const result = await moveAvailabilitySlot(t.db, {
      personId: person.id,
      slotId: moving.id,
      startsAt: at(13),
      endsAt: at(14.5),
    });
    expect(result.deletedSlotIds).toEqual([neighbor.id]);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(13));
    expect(rows[0]?.endsAt).toEqual(at(15));
    expect(rows[0]?.source).toBe("manual");
  });

  it("a replacement wholly inside remaining coverage dissolves into it (no duplicate row)", async () => {
    const person = await seedPerson();
    const covering = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(9),
      endsAt: at(13),
      source: "manual",
    });
    const moving = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(15),
      endsAt: at(16),
      source: "manual",
    });
    const result = await moveAvailabilitySlot(t.db, {
      personId: person.id,
      slotId: moving.id,
      startsAt: at(10),
      endsAt: at(11),
    });
    expect(result.created).toEqual([]);
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(covering.id);
  });

  it("refuses a reversed interval and an invisible slot with zero writes", async () => {
    const person = await seedPerson();
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: at(10),
      endsAt: at(11),
      source: "manual",
    });
    await expectError(
      moveAvailabilitySlot(t.db, {
        personId: person.id,
        slotId: slot.id,
        startsAt: at(15),
        endsAt: at(14),
      }),
      AvailabilitySlotDateOrderError,
    );
    const stranger = await seedPerson({ name: "Stranger" });
    for (const attempt of [
      { personId: stranger.id, slotId: slot.id },
      { personId: person.id, slotId: "00000000-0000-4000-8000-00000000dead" },
      { personId: person.id, slotId: "not-a-uuid" },
    ]) {
      const error = (await expectError(
        moveAvailabilitySlot(t.db, { ...attempt, startsAt: at(14), endsAt: at(15) }),
        AvailabilitySlotRefusedError,
      )) as AvailabilitySlotRefusedError;
      expect(error.reason).toBe("slot_not_found");
    }
    const rows = await allRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.startsAt).toEqual(at(10));
  });
});

describe("person-cycle enqueueing on availability changes", () => {
  async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return result.rows;
  }

  /** Drain the queue so a keyed re-enqueue cannot hide behind the job_key replace. */
  const drain = async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  };

  it("AC8: each verb that changed rows enqueues one keyed cycle row — the writing hand and source never matter", async () => {
    const person = await seedPerson();
    // add — an agent-sourced write wakes exactly like a manual one.
    const slot = await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: hours(24),
      endsAt: hours(26),
      source: "agent",
    });
    expect(await pendingCycleRows(person.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: person.id },
        key: personCycleJobKey(person.id),
      },
    ]);

    await drain();
    const merged = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: hours(30), endsAt: hours(31) }],
      source: "manual",
    });
    expect(merged.addedCount).toBe(1);
    expect(await pendingCycleRows(person.id)).toHaveLength(1);

    await drain();
    const moved = await moveAvailabilitySlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      startsAt: hours(40),
      endsAt: hours(41),
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(1);

    await drain();
    await deleteAvailabilitySlot(t.db, {
      personId: person.id,
      slotId: first(moved.created).id,
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(1);
  });

  it("AC8: an all-duplicate merged batch (addedCount 0) is a no-op and enqueues nothing", async () => {
    const person = await seedPerson();
    await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: hours(30), endsAt: hours(32) }],
      source: "manual",
    });

    await drain();
    const duplicate = await addAvailabilitySlotsMerged(t.db, {
      personId: person.id,
      intervals: [{ startsAt: hours(30), endsAt: hours(31) }],
      source: "manual",
    });
    expect(duplicate.addedCount).toBe(0);
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });
});

describe("registerAvailabilityFromNote (AC1)", () => {
  const MOCK_READ: AvailabilityNoteRead = {
    readable: true,
    bands: [
      { kind: "weekly", weekdays: [1, 2, 3, 4, 5], start: "19:00", end: "22:00" },
      { kind: "weekly", weekdays: [6], start: "09:00", end: "12:00" },
    ],
  };
  // The real clock (the list read hides the past), with the boundary the
  // conversion draws: tomorrow 00:00 in Tokyo under the default lead time.
  const NOW = new Date();
  const TOKYO = "Asia/Tokyo";
  const boundary = leadTimeBoundary(NOW, DEFAULT_INTERVIEW_LEAD_TIME, TOKYO);
  const expected = expandAvailabilityNoteBands({
    bands: MOCK_READ.bands,
    timeZone: TOKYO,
    boundary,
  });

  async function pendingCycleRowCount(personId: string): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT 1 FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return result.rows.length;
  }

  /** A person with one declined slot carrying the words (`null` = no words), in Tokyo. */
  async function seedNotedSlot(note: string | null = "Weekdays after 7 pm or Saturday mornings") {
    const person = await seedPerson();
    await setPersonTimeZone(t.db, { personId: person.id, timeZone: TOKYO });
    const organizationId = first(
      await t.db.insert(organizations).values({ name: "note organization" }).returning(),
    ).id;
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    const slot = await proposeInterviewSlot(
      t.db,
      { organizationId },
      { candidacyId: candidacy.id, startsAt: hours(48) },
    );
    await respondToInterviewSlot(t.db, {
      personId: person.id,
      slotId: slot.id,
      response: "declined",
      ...(note === null ? {} : { availabilityNote: note }),
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    return { person, slot };
  }

  async function registeredAt(slotId: string): Promise<Date | null> {
    return first(
      await t.db
        .select({ at: interviewSlots.candidateAvailabilityRegisteredAt })
        .from(interviewSlots)
        .where(eq(interviewSlots.id, slotId)),
    ).at;
  }

  it("unfolds the reading over 84 days in the person's zone, levels it with the hand's rows, stamps the slot, and wakes the cycle — once", async () => {
    const { person, slot } = await seedNotedSlot();
    // A hand-written row overlapping the first unfolded interval's end: the
    // union keeps `manual` and stretches to the hand's end.
    const [head] = expected;
    if (head === undefined) throw new Error("the mock reading unfolds to nothing");
    const handEnd = new Date(head.endsAt.getTime() + 60 * 60 * 1000);
    await addAvailabilitySlot(t.db, {
      personId: person.id,
      startsAt: new Date(head.startsAt.getTime() + 60 * 60 * 1000),
      endsAt: handEnd,
      source: "manual",
    });
    const read = vi.fn(async () => MOCK_READ);
    const outcome = await registerAvailabilityFromNote(
      t.db,
      { personId: person.id, slotId: slot.id, now: NOW },
      { read },
    );
    expect(read).toHaveBeenCalledExactlyOnceWith("Weekdays after 7 pm or Saturday mornings");
    // Every unfolded interval counts (the hand's row covers none wholly).
    expect(expected.length).toBeGreaterThanOrEqual(72);
    expect(outcome).toEqual({ outcome: "registered", addedCount: expected.length });
    const rows = await t.db
      .select()
      .from(availabilitySlots)
      .where(eq(availabilitySlots.personId, person.id))
      .orderBy(availabilitySlots.startsAt);
    expect(rows).toHaveLength(expected.length);
    expect(rows[0]).toMatchObject({ startsAt: head.startsAt, endsAt: handEnd, source: "manual" });
    expect(rows.slice(1).map((row) => [row.startsAt, row.endsAt, row.source])).toEqual(
      expected.slice(1).map((interval) => [interval.startsAt, interval.endsAt, "note"]),
    );
    expect(await registeredAt(slot.id)).toEqual(NOW);
    expect(await pendingCycleRowCount(person.id)).toBe(1);

    // Once per slot: the second call reads nothing and writes nothing.
    const again = await registerAvailabilityFromNote(
      t.db,
      { personId: person.id, slotId: slot.id, now: NOW },
      { read },
    );
    expect(again).toEqual({ outcome: "skipped" });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("a date band lands on that day only; one outside the window is dropped", async () => {
    const { person, slot } = await seedNotedSlot("Afternoon of July 20");
    const inside = addCalendarDays(zonedCalendarDate(boundary, TOKYO), 3);
    const outside = addCalendarDays(inside, 120);
    const outcome = await registerAvailabilityFromNote(
      t.db,
      { personId: person.id, slotId: slot.id, now: NOW },
      {
        read: async () => ({
          readable: true,
          bands: [
            { kind: "date", date: inside, start: "13:00", end: "18:00" },
            { kind: "date", date: outside, start: "13:00", end: "18:00" },
          ],
        }),
      },
    );
    expect(outcome).toEqual({ outcome: "registered", addedCount: 1 });
    expect(await listAvailabilitySlots(t.db, person.id)).toMatchObject([
      {
        startsAt: zonedDateTimeToUtc(inside, "13:00", TOKYO),
        endsAt: zonedDateTimeToUtc(inside, "18:00", TOKYO),
        source: "note",
      },
    ]);
  });

  it("an unreadable note and a seam that answers null write nothing and leave no stamp; no words or someone else's slot is skipped without reading", async () => {
    const { person, slot } = await seedNotedSlot("Next week");
    for (const read of [async () => ({ readable: false, bands: [] }), async () => null]) {
      expect(
        await registerAvailabilityFromNote(
          t.db,
          { personId: person.id, slotId: slot.id, now: NOW },
          { read },
        ),
      ).toEqual({ outcome: "unreadable" });
    }
    expect(await allRowCount()).toBe(0);
    expect(await registeredAt(slot.id)).toBeNull();
    expect(await pendingCycleRowCount(person.id)).toBe(0);

    const stranger = await seedPerson({ name: "Stranger" });
    const read = vi.fn(async () => MOCK_READ);
    expect(
      await registerAvailabilityFromNote(
        t.db,
        { personId: stranger.id, slotId: slot.id, now: NOW },
        { read },
      ),
    ).toEqual({ outcome: "skipped" });
    const wordless = await seedNotedSlot(null);
    expect(
      await registerAvailabilityFromNote(
        t.db,
        { personId: wordless.person.id, slotId: wordless.slot.id, now: NOW },
        { read },
      ),
    ).toEqual({ outcome: "skipped" });
    expect(read).not.toHaveBeenCalled();
  });
});
