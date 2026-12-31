import {
  assessJobAgainstFrame,
  candidateProfileSchema,
  frameFromProfile,
  JOB_FRAME_AXES,
  type JobFrameAxis,
  jobPostingSchema,
  type MatchScoreBand,
  matchScoreBand,
  STRONG_INTEREST_KINDS,
} from "@matchwire/schema";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { personTokenInTx } from "./person-token";
import { sameUuid } from "./ids";
import { jobRecruitingSql } from "./job-recruitment";
import { readForwardRankings } from "./match-rankings";
import { frameConsultationDismissals, interests, jobs, organizations, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The frame consultation engine: does the person's own search
 * frame hide nearby jobs, and which ONE axis is doing the hiding?
 *
 * Evaluated at read time and never stored (the `candidate-suggestions.ts`
 * posture): the card re-derives from the stored forward ranking + the
 * CURRENT profile frame on every read, so editing the frame dissolves the
 * card immediately. The ONLY thing persisted is the person's response
 * (`frame_consultation_dismissals` — the one WRITER is
 * {@link dismissFrameConsultation}; registered in `CHOKE_WRITE_PROTECTION`,
 * ADR-0101).
 *
 * The counting rule is the card's honesty: a job counts toward an axis ONLY
 * when exactly that one axis reads `outside` — so "revisit this condition
 * and N jobs come in" is true under that single axis's relaxation alone
 * (`assessJobAgainstFrame`'s SQL≡TS invariant carries the claim down to the
 * frame predicates). A job outside on two axes counts nowhere. Jobs the
 * person already answered with a strong interest verb are out of the count,
 * and so are unpublished ones and `low`-band standings.
 *
 * This is an EVENT, not a shelf: the card exists only past a named
 * threshold, one axis at a time, and a dismissal (or either exit)
 * anchors a cooldown before the same axis may speak again.
 */

/** How many of the ranking's top standings the scan reads. */
export const FRAME_CONSULTATION_SCAN_LIMIT = 20;
/** The card exists only when one axis alone would admit at least this many jobs. */
export const FRAME_CONSULTATION_MIN_ADMITTED = 3;
/** How long a dismissed (or exited) axis stays quiet before it may re-derive. */
export const FRAME_CONSULTATION_COOLDOWN_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface FrameConsultationInput {
  /** The person whose frame this is (`persons.id` — the session person). */
  personId: string;
  /** Injectable clock for the cooldown comparison (defaults to now). */
  now?: Date;
}

/** The one consultation card a read may surface. */
export interface FrameConsultationCard {
  /** The blocking axis — the decision unit (`/decisions/frame/<axis>`). */
  axis: JobFrameAxis;
  /** How many nearby jobs relaxing exactly this axis would admit. */
  admittedCount: number;
  /** The ranking snapshot's computation time — the card's `waitingSince`. */
  waitingSince: Date;
}

/** One job a single axis is keeping out — the detail page's row. */
export interface FrameConsultationJobRow {
  jobId: string;
  companyName: string;
  jobTitle: string;
  /** The stored forward standing's band (`mid`/`high` by construction — `low` never enters the scan). */
  band: MatchScoreBand;
  /** The ranking's ranker version — the exposure log's attribution. */
  rankerVersion: string;
}

interface FrameScan {
  byAxis: Map<JobFrameAxis, FrameConsultationJobRow[]>;
  /** The scanned snapshot's computation time (rank-0 row). */
  computedAt: Date;
}

/**
 * The shared scan: the stored forward ranking's top standings, banded and
 * assessed against the CURRENT profile frame, folded into per-axis
 * exactly-one-outside buckets (ranking order preserved). `null` when the
 * person is missing/erased or holds no computed ranking — one
 * indistinguishable answer, no existence oracle.
 */
async function scanFrameOutsiders(tx: Transaction, personId: string): Promise<FrameScan | null> {
  const personToken = await personTokenInTx(tx, personId);
  if (personToken === null) return null;
  const [person] = await tx
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) return null;
  const frame = frameFromProfile(candidateProfileSchema.parse(person.resume));
  const rankingRows = await readForwardRankings(tx, {
    direction: "person_to_job",
    sourceId: personId,
  });
  const first = rankingRows[0];
  if (first === undefined) return null;
  const byAxis = new Map<JobFrameAxis, FrameConsultationJobRow[]>();
  const scanned = rankingRows
    .slice(0, FRAME_CONSULTATION_SCAN_LIMIT)
    .filter((row) => matchScoreBand(row.forwardScore) !== "low");
  if (scanned.length === 0) return { byAxis, computedAt: first.computedAt };
  const jobIds = scanned.map((row) => row.jobId);
  const jobRows = await tx
    .select({
      id: jobs.id,
      title: jobs.title,
      posting: jobs.posting,
      companyName: organizations.name,
    })
    .from(jobs)
    .innerJoin(organizations, eq(organizations.id, jobs.organizationId))
    .where(and(inArray(jobs.id, jobIds), isNotNull(jobs.publishedAt), jobRecruitingSql()));
  const jobById = new Map(jobRows.map((row) => [row.id, row]));
  const answered = await tx
    .select({ jobId: interests.jobId })
    .from(interests)
    .where(
      and(
        eq(interests.personToken, personToken),
        eq(interests.direction, "person_to_job"),
        inArray(interests.kind, [...STRONG_INTEREST_KINDS]),
        inArray(interests.jobId, jobIds),
      ),
    );
  const answeredIds = new Set(answered.map((row) => row.jobId));
  for (const row of scanned) {
    const job = jobById.get(row.jobId);
    if (job === undefined || answeredIds.has(row.jobId)) continue;
    const assessment = assessJobAgainstFrame(jobPostingSchema.parse(job.posting), frame);
    const outside = JOB_FRAME_AXES.filter((axis) => assessment[axis] === "outside");
    const axis = outside[0];
    if (axis === undefined || outside.length !== 1) continue;
    const bucket = byAxis.get(axis) ?? [];
    bucket.push({
      jobId: row.jobId,
      companyName: job.companyName,
      jobTitle: job.title,
      band: matchScoreBand(row.forwardScore),
      rankerVersion: row.rankerVersion,
    });
    byAxis.set(axis, bucket);
  }
  return { byAxis, computedAt: first.computedAt };
}

async function axesInCooldown(
  tx: Transaction,
  personId: string,
  clock: Date,
): Promise<Set<JobFrameAxis>> {
  const floor = new Date(clock.getTime() - FRAME_CONSULTATION_COOLDOWN_DAYS * DAY_MS);
  const rows = await tx
    .select({ axis: frameConsultationDismissals.axis })
    .from(frameConsultationDismissals)
    .where(
      and(
        eq(frameConsultationDismissals.personId, personId),
        sql`${frameConsultationDismissals.dismissedAt} > ${floor.toISOString()}::timestamptz`,
      ),
    );
  return new Set(rows.map((row) => row.axis));
}

/**
 * The card, or nothing: among the axes past
 * {@link FRAME_CONSULTATION_MIN_ADMITTED} and outside their cooldown, ONE —
 * the largest admitted count, ties broken by {@link JOB_FRAME_AXES} order.
 * One card at a time by design: two simultaneous "revisit this condition"
 * claims would compete for the same decision.
 */
export async function listFrameConsultation(
  db: AnyDb,
  input: FrameConsultationInput,
): Promise<FrameConsultationCard | null> {
  return await withTransaction(db, async (tx) => {
    const card = await standingFrameInTx(tx, input);
    if (card === null) return null;
    const { axis, admittedCount, waitingSince } = card;
    return { axis, admittedCount, waitingSince };
  });
}

/** Keep the exact bucket that won the scan for readers that need the jobs. */
export async function standingFrameInTx(tx: Transaction, input: FrameConsultationInput) {
  const scan = await scanFrameOutsiders(tx, input.personId);
  if (scan === null) return null;
  const cooldown = await axesInCooldown(tx, input.personId, input.now ?? new Date());
  let best: { axis: JobFrameAxis; jobs: FrameConsultationJobRow[] } | null = null;
  for (const axis of JOB_FRAME_AXES) {
    const jobs = scan.byAxis.get(axis);
    if (jobs === undefined || jobs.length < FRAME_CONSULTATION_MIN_ADMITTED || cooldown.has(axis))
      continue;
    // Strict > keeps the earlier axis on a tie — the JOB_FRAME_AXES order.
    if (best === null || jobs.length > best.jobs.length) best = { axis, jobs };
  }
  if (best === null) return null;
  return { ...best, admittedCount: best.jobs.length, waitingSince: scan.computedAt };
}

export const FRAME_PREFERENCE = {
  occupation: "desiredOccupations",
  location: "desiredLocations",
  salary: "desiredSalaries",
  workstyle: "desiredOfficeFrequency",
} as const;

export class FrameConsultationNotFoundError extends Error {
  constructor() {
    super("No such frame card or job");
  }
}

/** Serialize explicit answers across jobs and preference edits before the inputs change. */
export async function requireFrameAnswerInTx(
  tx: Transaction,
  personId: string,
  axis: JobFrameAxis,
  jobId?: string,
) {
  // A preference edit already holds the person row for update.
  if (jobId !== undefined) {
    await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, personId))
      .for("no key update");
  }
  const card = await standingFrameInTx(tx, { personId });
  if (
    card?.axis !== axis ||
    (jobId !== undefined && !card.jobs.some((job) => sameUuid(job.jobId, jobId)))
  ) {
    throw new FrameConsultationNotFoundError();
  }
}

/** The frame seat's read: the axis's kept-out jobs plus the scanned snapshot's instant. */
export interface FrameConsultationSeatRead {
  jobs: FrameConsultationJobRow[];
  /** The ranking snapshot's computation time — the same instant the queue's card carries as `waitingSince`. */
  computedAt: Date;
}

/**
 * The detail page's rows: the jobs exactly this axis keeps out, ranking
 * order, with the scanned snapshot's `computedAt` (the seat's `waitingSince`
 * is the card's — one instant, read from the same scan). Deliberately NOT
 * gated by the threshold or the cooldown — the list answers "what is this
 * axis hiding" whenever asked; whether a CARD stands is
 * {@link listFrameConsultation}'s question alone. `null` when the person is
 * missing/erased or holds no computed ranking (the scan's own answer).
 */
export async function listFrameConsultationJobs(
  db: AnyDb,
  input: { personId: string; axis: JobFrameAxis },
): Promise<FrameConsultationSeatRead | null> {
  return await withTransaction(db, async (tx) => {
    const scan = await scanFrameOutsiders(tx, input.personId);
    if (scan === null) return null;
    return { jobs: scan.byAxis.get(input.axis) ?? [], computedAt: scan.computedAt };
  });
}

export interface DismissFrameConsultationInput {
  personId: string;
  axis: JobFrameAxis;
  /** Injectable clock for tests (defaults to now). */
  now?: Date;
}

/** Refuse a token outside the axis vocabulary — the writer's boundary check. */
function frameAxisOf(value: unknown): JobFrameAxis {
  const axis = JOB_FRAME_AXES.find((candidate) => candidate === value);
  if (axis === undefined) throw new RangeError(`${String(value)} is not a frame axis`);
  return axis;
}

/** The row the one writer appended — echoed to whichever surface wrote it. */
export interface FrameConsultationDismissalRow {
  axis: JobFrameAxis;
  dismissedAt: Date;
}

/**
 * The one writer of `frame_consultation_dismissals`: record the person's
 * answer to the axis's card — a pass or either exit (both exits also write
 * this row, so an answered card never re-asks the next morning). The axis
 * re-derives naturally after {@link FRAME_CONSULTATION_COOLDOWN_DAYS} — and
 * only while the threshold still holds. Returns the appended row, so a
 * surface that echoes what it wrote (the MCP verb) needs no second read; the
 * web action discards it.
 */
export async function dismissFrameConsultation(
  db: AnyDb,
  input: DismissFrameConsultationInput,
): Promise<FrameConsultationDismissalRow> {
  const axis = frameAxisOf(input.axis);
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist`);
    }
    const [row] = await tx
      .insert(frameConsultationDismissals)
      .values({
        personId: input.personId,
        axis,
        dismissedAt: input.now ?? new Date(),
      })
      .returning({
        axis: frameConsultationDismissals.axis,
        dismissedAt: frameConsultationDismissals.dismissedAt,
      });
    if (row === undefined) throw new Error("frame_consultation_dismissals insert returned no row");
    return row;
  });
}
