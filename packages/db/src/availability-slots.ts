import {
  type AvailabilityNoteRead,
  type AvailabilitySlotOutput,
  availabilitySlotSchema,
  type AvailabilitySlotSource,
  DEFAULT_INTERVIEW_LEAD_TIME,
  expandAvailabilityNoteBands,
  leadTimeBoundary,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
} from "@matchwire/schema";
import { and, eq, gt, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { getPersonInterviewLeadTime, getPersonTimeZone } from "./candidate-profile";
import { UUID_PATTERN } from "./ids";
import { markAvailabilityNoteRegistered } from "./interview-slots";
import { findPerson } from "./person-lookup";
import { enqueueJobInTx } from "./queue";
import { availabilitySlots, candidacies, interviewSlots } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The candidate availability seam contains the only writers of
 * `availability_slots` (registered in `CHOKE_WRITE_PROTECTION`, ADR-0101).
 * A slot is a REAL date-time interval owned by the person —
 * the abolished weekday×time recurring pattern must never re-enter here.
 * Rows are only added and hard-deleted (erasable
 * person data, never capture); what a company learns of a candidate's rows
 * is `slot-proposal-overlap.ts`'s to say.
 *
 * Every write runs inside `withTransaction`. Every refusal is
 * typed and writes NOTHING; an invisible person or slot (nonexistent,
 * someone else's, garbage id) is ONE indistinguishable
 * `AvailabilitySlotRefusedError` — no existence oracle.
 */

export type AvailabilitySlotRefusalReason = "person_not_found" | "slot_not_found";

/** One indistinguishable refusal for invisible persons/slots — no existence oracle. */
export class AvailabilitySlotRefusedError extends Error {
  override name = "AvailabilitySlotRefusedError";
  constructor(
    readonly reason: AvailabilitySlotRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

/** Typed mirror of the `availability_slots_date_order_check` DB CHECK. */
export class AvailabilitySlotDateOrderError extends Error {
  override name = "AvailabilitySlotDateOrderError";
  constructor() {
    super("a slot must end after it starts");
  }
}

/** The merged write accepts at most this many intervals per call — all or nothing. */
export const MERGE_INTERVALS_MAX = 100;

export type AvailabilitySlotIntervalsRefusalReason = "empty" | "too_many";

/** Typed refusal for a merged-write batch the choke cannot accept as a whole (no partial write, ever). */
export class AvailabilitySlotIntervalsError extends Error {
  override name = "AvailabilitySlotIntervalsError";
  constructor(readonly reason: AvailabilitySlotIntervalsRefusalReason) {
    super(
      reason === "empty"
        ? "at least one interval is required"
        : `at most ${MERGE_INTERVALS_MAX} intervals per write`,
    );
  }
}

export interface AddAvailabilitySlotInput {
  personId: string;
  startsAt: Date;
  endsAt: Date;
  source: AvailabilitySlotSource;
}

export interface DeleteAvailabilitySlotInput {
  personId: string;
  slotId: string;
}

const slotProjection = (row: typeof availabilitySlots.$inferSelect): AvailabilitySlotOutput =>
  availabilitySlotSchema.parse({
    id: row.id,
    personId: row.personId,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    source: row.source,
    createdAt: row.createdAt,
  });

/**
 * The person's schedule changed — wake their agent in the same transaction
 * so pending date decisions re-derive against the new availability. Every
 * verb that actually changed rows calls this, whatever the slot's source or
 * the writing hand (the fact "their availability moved" is the same); the
 * job key collapses a burst of edits onto one pending run.
 */
async function enqueuePersonCycle(tx: Transaction, personId: string): Promise<void> {
  await enqueueJobInTx(
    tx,
    PERSON_CYCLE_TASK,
    { personId },
    { jobKey: personCycleJobKey(personId) },
  );
}

async function requireVisiblePerson(tx: Transaction, personId: string): Promise<void> {
  if ((await findPerson(tx, personId)) === undefined) {
    throw new AvailabilitySlotRefusedError(
      "person_not_found",
      "no such person in this organization",
    );
  }
}

/**
 * Add one real availability interval. Past instants are NOT refused — the
 * list hides them naturally, so an agent's bulk write that straddles "now"
 * never fails halfway.
 */
export async function addAvailabilitySlot(
  db: AnyDb,
  input: AddAvailabilitySlotInput,
): Promise<AvailabilitySlotOutput> {
  if (input.endsAt.getTime() <= input.startsAt.getTime()) {
    throw new AvailabilitySlotDateOrderError();
  }
  return await withTransaction(db, async (tx) => {
    await requireVisiblePerson(tx, input.personId);
    const [inserted] = await tx
      .insert(availabilitySlots)
      .values({
        personId: input.personId,
        startsAt: input.startsAt,
        endsAt: input.endsAt,
        source: input.source,
      })
      .returning();
    if (inserted === undefined) {
      throw new Error("availability slot insert returned no row");
    }
    await enqueuePersonCycle(tx, input.personId);
    return slotProjection(inserted);
  });
}

/**
 * The person's FUTURE availability (`ends_at > now()` — an in-progress slot
 * is still honestly usable), `starts_at` ascending. The settings panel and
 * the application-detail ∩ filter share this one read. An invisible person
 * simply lists empty — a read needs no existence oracle.
 */
export async function listAvailabilitySlots(
  db: AnyDb,
  personId: string,
): Promise<AvailabilitySlotOutput[]> {
  if (!UUID_PATTERN.test(personId)) {
    return [];
  }
  const rows = await withTransaction(db, (tx) =>
    tx
      .select()
      .from(availabilitySlots)
      .where(
        and(eq(availabilitySlots.personId, personId), gt(availabilitySlots.endsAt, sql`now()`)),
      )
      .orderBy(availabilitySlots.startsAt, availabilitySlots.id),
  );
  return rows.map(slotProjection);
}

/**
 * The calendar's DISPLAY read: the future predicate widened by a 7-day
 * grace (`ends_at > now() - 7 days`) so the visible week's already-elapsed
 * slots stay on the canvas — still the person's to move or delete. Every
 * matching read (the application-detail ∩, the agent's slot answers) keeps
 * `listAvailabilitySlots`' strict future-only contract.
 */
export async function listAvailabilitySlotsWithRecentPast(
  db: AnyDb,
  personId: string,
): Promise<AvailabilitySlotOutput[]> {
  if (!UUID_PATTERN.test(personId)) {
    return [];
  }
  const rows = await withTransaction(db, (tx) =>
    tx
      .select()
      .from(availabilitySlots)
      .where(
        and(
          eq(availabilitySlots.personId, personId),
          gt(availabilitySlots.endsAt, sql`now() - interval '7 days'`),
        ),
      )
      .orderBy(availabilitySlots.startsAt, availabilitySlots.id),
  );
  return rows.map(slotProjection);
}

/** Hard-DELETE one slot the person owns. A missing target (someone else's row, garbage id) is ONE indistinguishable refusal. */
export async function deleteAvailabilitySlot(
  db: AnyDb,
  input: DeleteAvailabilitySlotInput,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const deleted =
      UUID_PATTERN.test(input.slotId) && UUID_PATTERN.test(input.personId)
        ? await tx
            .delete(availabilitySlots)
            .where(
              and(
                eq(availabilitySlots.id, input.slotId),
                eq(availabilitySlots.personId, input.personId),
              ),
            )
            .returning({ id: availabilitySlots.id })
        : [];
    if (deleted.length === 0) {
      throw new AvailabilitySlotRefusedError("slot_not_found", "no such slot for this person");
    }
    // Removing a slot narrows the schedule — a date decision in flight must
    // re-derive against what remains, so the delete is an event too.
    await enqueuePersonCycle(tx, input.personId);
  });
}

export interface AddAvailabilitySlotsMergedInput {
  personId: string;
  /** Real instant intervals — the caller (the web action) has already expanded any weekly repeat server-side. */
  intervals: readonly { startsAt: Date; endsAt: Date }[];
  /**
   * Who is registering: the person's hand (the grid's expansion and merge are
   * their confirm gesture) or the save-time conversion of their own
   * written time bands (`note`). A union row takes the highest of
   * `manual > note > agent` among the input and what it absorbed.
   */
  source: AvailabilitySlotSource;
}

export interface AddAvailabilitySlotsMergedResult {
  /** The inserted union rows, `starts_at` ascending. */
  created: AvailabilitySlotOutput[];
  /** Absorbed pre-existing rows, hard-deleted in the same transaction. */
  deletedSlotIds: string[];
  /**
   * Input intervals NOT wholly inside the union of the PRE-EXISTING rows (as
   * of transaction start) — the honest toast count. 0 = the whole batch was
   * already covered: a no-op, nothing written.
   */
  addedCount: number;
}

/** Epoch-ms interval — the merge works on pure instants (no day bucket; "same day" is a grid artifact). */
interface EpochInterval {
  startsAt: number;
  endsAt: number;
}

/** Pure interval union over overlap-OR-touch (closed boundaries: 10–11 and 11–12 merge into 10–12). */
function unionIntervals(intervals: readonly EpochInterval[]): EpochInterval[] {
  const sorted = [...intervals].sort((a, b) => a.startsAt - b.startsAt || a.endsAt - b.endsAt);
  const union: EpochInterval[] = [];
  for (const interval of sorted) {
    const last = union[union.length - 1];
    if (last !== undefined && interval.startsAt <= last.endsAt) {
      last.endsAt = Math.max(last.endsAt, interval.endsAt);
    } else {
      union.push({ ...interval });
    }
  }
  return union;
}

/**
 * Add many real intervals at once, MERGED with the store: the inputs plus
 * every existing row that overlaps or touches them (transitively — a merged
 * blob can reach further rows) are levelled into a pure interval union;
 * absorbed rows are hard-DELETEd and one union row per blob INSERTed, all in
 * ONE transaction (the add + hard-delete store posture is preserved — no
 * UPDATE verb). The union row's `source` is the highest of
 * `manual > note > agent` over the input and the absorbed rows: a person's
 * hand always wins (the merge is their confirm gesture), and their own
 * written words win over their agent.
 *
 * All or nothing: any refusal (interval order, invisible person, empty or
 * oversized batch) writes NOTHING, and `addedCount: 0` (every input already
 * wholly inside the existing union) is a deliberate zero-write no-op.
 * Past instants are NOT refused, matching {@link addAvailabilitySlot}.
 */
export async function addAvailabilitySlotsMerged(
  db: AnyDb,
  input: AddAvailabilitySlotsMergedInput,
): Promise<AddAvailabilitySlotsMergedResult> {
  if (input.intervals.length === 0) throw new AvailabilitySlotIntervalsError("empty");
  if (input.intervals.length > MERGE_INTERVALS_MAX) {
    throw new AvailabilitySlotIntervalsError("too_many");
  }
  for (const interval of input.intervals) {
    if (interval.endsAt.getTime() <= interval.startsAt.getTime()) {
      throw new AvailabilitySlotDateOrderError();
    }
  }
  return await withTransaction(db, async (tx) => {
    await requireVisiblePerson(tx, input.personId);
    const inputs: EpochInterval[] = input.intervals.map((interval) => ({
      startsAt: interval.startsAt.getTime(),
      endsAt: interval.endsAt.getTime(),
    }));
    const result = await levelIntervalsIntoStore(tx, input.personId, inputs, input.source);
    // An all-duplicate batch (addedCount 0) wrote nothing and wakes nothing.
    if (result.addedCount > 0) {
      await enqueuePersonCycle(tx, input.personId);
    }
    return result;
  });
}

type SlotRow = typeof availabilitySlots.$inferSelect;

/** The merge's precedence: a person's hand, then their own words, then their agent. */
const SOURCE_RANK: Record<AvailabilitySlotSource, number> = { manual: 0, note: 1, agent: 2 };

function highestSource(sources: readonly AvailabilitySlotSource[]): AvailabilitySlotSource {
  return sources.reduce((best, next) => (SOURCE_RANK[next] < SOURCE_RANK[best] ? next : best));
}

interface MergeBlob extends EpochInterval {
  hasInput: boolean;
  rows: SlotRow[];
}

/**
 * The one leveling core (shared by {@link addAvailabilitySlotsMerged} and
 * {@link moveAvailabilitySlot}): union the input intervals with every
 * existing row they overlap or touch (transitively), hard-DELETE the
 * absorbed rows, INSERT one union row per blob whose `source` is the highest
 * of `manual > note > agent` over `source` and the absorbed rows — all inside
 * the caller's transaction. `addedCount: 0` (every input already wholly
 * inside the existing union) writes nothing.
 */
async function levelIntervalsIntoStore(
  tx: Transaction,
  personId: string,
  inputs: readonly EpochInterval[],
  source: AvailabilitySlotSource = "manual",
): Promise<AddAvailabilitySlotsMergedResult> {
  /** Connected components over overlap-or-touch across inputs ∪ fetched rows. */
  const sweepBlobs = (rows: readonly SlotRow[]): MergeBlob[] => {
    const tagged: { startsAt: number; endsAt: number; row: SlotRow | undefined }[] = [
      ...inputs.map((interval) => ({ ...interval, row: undefined })),
      ...rows.map((row) => ({
        startsAt: row.startsAt.getTime(),
        endsAt: row.endsAt.getTime(),
        row,
      })),
    ].sort((a, b) => a.startsAt - b.startsAt || a.endsAt - b.endsAt);
    const blobs: MergeBlob[] = [];
    for (const item of tagged) {
      const last = blobs[blobs.length - 1];
      if (last !== undefined && item.startsAt <= last.endsAt) {
        last.endsAt = Math.max(last.endsAt, item.endsAt);
        if (item.row === undefined) last.hasInput = true;
        else last.rows.push(item.row);
      } else {
        blobs.push({
          startsAt: item.startsAt,
          endsAt: item.endsAt,
          hasInput: item.row === undefined,
          rows: item.row === undefined ? [] : [item.row],
        });
      }
    }
    return blobs;
  };
  // Fixpoint fetch: a blob that absorbed a row can now TOUCH a further row
  // outside the previous probe span, so the span grows until stable. Rows
  // inside the span but not connected to any input land in input-free
  // blobs and stay untouched.
  let spanStart = Math.min(...inputs.map((interval) => interval.startsAt));
  let spanEnd = Math.max(...inputs.map((interval) => interval.endsAt));
  let existingRows: SlotRow[] = [];
  let inputBlobs: MergeBlob[] = [];
  for (;;) {
    existingRows = await tx
      .select()
      .from(availabilitySlots)
      .where(
        and(
          eq(availabilitySlots.personId, personId),
          lte(availabilitySlots.startsAt, new Date(spanEnd)),
          gte(availabilitySlots.endsAt, new Date(spanStart)),
        ),
      )
      .orderBy(availabilitySlots.startsAt, availabilitySlots.id);
    inputBlobs = sweepBlobs(existingRows).filter((blob) => blob.hasInput);
    const nextStart = Math.min(spanStart, ...inputBlobs.map((blob) => blob.startsAt));
    const nextEnd = Math.max(spanEnd, ...inputBlobs.map((blob) => blob.endsAt));
    if (nextStart === spanStart && nextEnd === spanEnd) break;
    spanStart = nextStart;
    spanEnd = nextEnd;
  }
  // The honest count judges each input against the PRE-EXISTING union only
  // (a covering row always overlaps the input, so it is always fetched).
  const existingUnion = unionIntervals(
    existingRows.map((row) => ({
      startsAt: row.startsAt.getTime(),
      endsAt: row.endsAt.getTime(),
    })),
  );
  const addedCount = inputs.filter(
    (interval) =>
      !existingUnion.some(
        (union) => union.startsAt <= interval.startsAt && interval.endsAt <= union.endsAt,
      ),
  ).length;
  if (addedCount === 0) {
    return { created: [], deletedSlotIds: [], addedCount: 0 };
  }
  const deletedSlotIds: string[] = [];
  const inserts: { startsAt: Date; endsAt: Date; source: AvailabilitySlotSource }[] = [];
  for (const blob of inputBlobs) {
    const [only] = blob.rows;
    if (
      blob.rows.length === 1 &&
      only !== undefined &&
      only.startsAt.getTime() === blob.startsAt &&
      only.endsAt.getTime() === blob.endsAt
    ) {
      // The blob IS one existing row (every input in it already covered) —
      // rewriting it would churn ids for no interval change.
      continue;
    }
    deletedSlotIds.push(...blob.rows.map((row) => row.id));
    inserts.push({
      startsAt: new Date(blob.startsAt),
      endsAt: new Date(blob.endsAt),
      source: highestSource([source, ...blob.rows.map((row) => row.source)]),
    });
  }
  if (deletedSlotIds.length > 0) {
    await tx.delete(availabilitySlots).where(inArray(availabilitySlots.id, deletedSlotIds));
  }
  const inserted = await tx
    .insert(availabilitySlots)
    .values(
      inserts.map((interval) => ({
        personId,
        startsAt: interval.startsAt,
        endsAt: interval.endsAt,
        source: interval.source,
      })),
    )
    .returning();
  return {
    created: inserted
      .map(slotProjection)
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()),
    deletedSlotIds,
    addedCount,
  };
}

export interface MoveAvailabilitySlotInput {
  personId: string;
  slotId: string;
  /** The moved/resized interval — real instants the caller computed from {date, time, zone}. */
  startsAt: Date;
  endsAt: Date;
}

export interface MoveAvailabilitySlotResult {
  /** The union rows the new interval landed in, `starts_at` ascending (empty when it vanished into existing coverage). */
  created: AvailabilitySlotOutput[];
  /** Absorbed pre-existing rows (the moved row itself excluded), hard-deleted in the same transaction. */
  deletedSlotIds: string[];
}

/**
 * Move or edge-resize one slot the person owns: in ONE
 * transaction the target row is hard-DELETEd and its replacement interval is
 * levelled into the remaining store exactly like
 * {@link addAvailabilitySlotsMerged} — the add + hard-delete posture is
 * preserved (no UPDATE verb), and a replacement wholly inside existing
 * coverage simply dissolves into it (no duplicate row). A missing target
 * (someone else's row, garbage id) is ONE
 * indistinguishable refusal, and any refusal writes NOTHING.
 */
export async function moveAvailabilitySlot(
  db: AnyDb,
  input: MoveAvailabilitySlotInput,
): Promise<MoveAvailabilitySlotResult> {
  if (input.endsAt.getTime() <= input.startsAt.getTime()) {
    throw new AvailabilitySlotDateOrderError();
  }
  return await withTransaction(db, async (tx) => {
    const deleted =
      UUID_PATTERN.test(input.slotId) && UUID_PATTERN.test(input.personId)
        ? await tx
            .delete(availabilitySlots)
            .where(
              and(
                eq(availabilitySlots.id, input.slotId),
                eq(availabilitySlots.personId, input.personId),
              ),
            )
            .returning({ id: availabilitySlots.id })
        : [];
    if (deleted.length === 0) {
      throw new AvailabilitySlotRefusedError("slot_not_found", "no such slot for this person");
    }
    const result = await levelIntervalsIntoStore(tx, input.personId, [
      { startsAt: input.startsAt.getTime(), endsAt: input.endsAt.getTime() },
    ]);
    // A successful move always changed rows (the target was hard-deleted,
    // even when the replacement dissolved into existing coverage).
    await enqueuePersonCycle(tx, input.personId);
    return { created: result.created, deletedSlotIds: result.deletedSlotIds };
  });
}

/**
 * The save-time reading of one note's words — the LLM seam the db module
 * receives and never owns (the `ClassifyConditionSeam` posture): the
 * structured reading, or `null` when the model could not be reached.
 */
export type AvailabilityNoteSeam = (text: string) => Promise<AvailabilityNoteRead | null>;

export type RegisterAvailabilityFromNoteOutcome =
  /** The words became registered availability; `addedCount` is the merge's honest count. */
  | { outcome: "registered"; addedCount: number }
  /** The seam answered nothing usable (unreachable, or no concrete band); nothing written. */
  | { outcome: "unreadable" }
  /** Not this person's slot, no note, or already registered — nothing to do, nothing read. */
  | { outcome: "skipped" };

/**
 * Turn the time bands a candidate wrote beside a slot into registered
 * availability (product canon §2 matchwire, §3 7–8; D-139), ONCE per slot:
 * the slot's `candidate_availability_registered_at` being NULL is the gate,
 * so a second call reads nothing and writes nothing. The seam runs OUTSIDE
 * the transaction (no row lock across an LLM wait); the levelled rows and the
 * stamp land in ONE transaction, so the candidate's "registered" sentence
 * never stands without rows nor rows without it. An unreadable note leaves
 * no stamp: the words still reach the company, and the candidate is told.
 * The bands unfold in the person's stored zone (`timeZone` overrides — the
 * screen's effective zone — else `persons.time_zone`, else UTC) from their
 * lead-time boundary, exactly the calendar walk the grid's weekly repeat
 * makes. Not a judgement (§4): no band is guessed.
 */
export async function registerAvailabilityFromNote(
  db: AnyDb,
  input: { personId: string; slotId: string; timeZone?: string; now?: Date },
  deps: { read: AvailabilityNoteSeam },
): Promise<RegisterAvailabilityFromNoteOutcome> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.slotId)) {
    return { outcome: "skipped" };
  }
  const [slot] = await db
    .select({ note: interviewSlots.candidateAvailabilityNote })
    .from(interviewSlots)
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .where(
      and(
        eq(interviewSlots.id, input.slotId),
        eq(candidacies.personId, input.personId),
        isNull(interviewSlots.candidateAvailabilityRegisteredAt),
      ),
    )
    .limit(1);
  if (slot === undefined || slot.note === null) return { outcome: "skipped" };
  const read = await deps.read(slot.note);
  if (read === null || !read.readable) return { outcome: "unreadable" };
  const now = input.now ?? new Date();
  const [lead, storedZone] = await Promise.all([
    getPersonInterviewLeadTime(db, input.personId),
    getPersonTimeZone(db, input.personId),
  ]);
  const timeZone = input.timeZone ?? storedZone ?? "UTC";
  const intervals = expandAvailabilityNoteBands({
    bands: read.bands,
    timeZone,
    boundary: leadTimeBoundary(now, lead ?? DEFAULT_INTERVIEW_LEAD_TIME, timeZone),
  });
  if (intervals.length === 0) return { outcome: "unreadable" };
  return await withTransaction(db, async (tx) => {
    const { addedCount } = await addAvailabilitySlotsMerged(tx, {
      personId: input.personId,
      intervals,
      source: "note",
    });
    await markAvailabilityNoteRegistered(tx, input.slotId, now);
    return { outcome: "registered", addedCount };
  });
}
