import {
  DELEGATION_VERBS,
  type DelegationVerb,
  delegationVerbSchema,
  deriveOpenToSideJob,
  deriveOpenToWork,
  type DisclosureContext,
  PATROL_DEFAULT_WINDOW_MS,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
} from "@matchwire/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { UUID_PATTERN } from "./ids";
import { enqueueJobInTx } from "./queue";
import {
  type CandidateStandingDelegation,
  candidateStandingDelegations,
  delegationConsumptions,
  jobs,
  organizations,
  persons,
} from "./schema";
import { type RequisitionSeat, seatColumns } from "./seat";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Only the coordinator uses a standing delegation for slot answers. A connected agent
 * acts under its own grant. Record consumption with the corresponding move so concurrent
 * runs cannot answer twice (ADR-0109). Only the person may grant or revoke on the
 * candidate screen. MCP tools must not call either writer (ADR-0093). Keep writes in
 * the registered module (ADR-0101).
 */

export interface StandingDelegationRef {
  /** The delegating person (persons.id — the candidate realm session's own). */
  personId: string;
  verb: DelegationVerb;
}

/** The per-verb state rendered by the UI: true = matchwire answers, false = the person answers. */
export type StandingDelegationState = Record<DelegationVerb, boolean>;

/**
 * Parse one ref at the choke mouth: an out-of-vocabulary verb throws `ZodError`, so the grant surface
 * can never mint a row outside the live vocabulary.
 */
function parseGrantableRef(input: StandingDelegationRef): { verb: DelegationVerb } {
  return { verb: delegationVerbSchema.parse(input.verb) };
}

function delegationWhere(personId: string, verb: DelegationVerb) {
  return and(
    eq(candidateStandingDelegations.personId, personId),
    eq(candidateStandingDelegations.verb, verb),
  );
}

async function activeDelegation(
  tx: Transaction,
  personId: string,
  verb: DelegationVerb,
): Promise<CandidateStandingDelegation | undefined> {
  const [row] = await tx
    .select()
    .from(candidateStandingDelegations)
    .where(and(delegationWhere(personId, verb), isNull(candidateStandingDelegations.revokedAt)))
    .limit(1);
  return row;
}

/**
 * Grant one standing delegation. Idempotent: an already-active `(person, verb)` returns the existing row
 * unchanged (the partial unique `candidate_standing_delegations_active_unique` makes the race safe — a
 * concurrent duplicate insert loses and the winner is re-read). Refuses a retired verb before touching
 * the DB.
 */
export async function grantStandingDelegation(
  db: AnyDb,
  input: StandingDelegationRef,
): Promise<CandidateStandingDelegation> {
  const { verb } = parseGrantableRef(input);
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist in this organization`);
    }
    const [inserted] = await tx
      .insert(candidateStandingDelegations)
      .values({ personId: input.personId, verb })
      .onConflictDoNothing()
      .returning();
    if (inserted !== undefined) {
      // A fresh grant hands the coordinator new latitude, so it re-plans in
      // the same transaction. The idempotent re-grant changes nothing, and a
      // revoke only narrows what a run may do — neither wakes it.
      await enqueueJobInTx(
        tx,
        PERSON_CYCLE_TASK,
        { personId: input.personId },
        { jobKey: personCycleJobKey(input.personId) },
      );
      return inserted;
    }
    const existing = await activeDelegation(tx, input.personId, verb);
    if (existing === undefined) {
      // Unreachable outside a torn race with a concurrent revoke; fail loud.
      throw new Error("standing delegation grant lost a revoke race — retry");
    }
    return existing;
  });
}

/**
 * Revoke one standing delegation, restoring per-action consultation. `revoked_at` is set once and
 * never cleared; a later grant appends a NEW row, so the grant/revoke history stays readable. Idempotent:
 * revoking an inactive `(person, verb)` is a no-op returning null.
 */
export async function revokeStandingDelegation(
  db: AnyDb,
  input: StandingDelegationRef,
): Promise<CandidateStandingDelegation | null> {
  const { verb } = parseGrantableRef(input);
  return await withTransaction(db, async (tx) => {
    const [revoked] = await tx
      .update(candidateStandingDelegations)
      .set({ revokedAt: new Date() })
      .where(
        and(delegationWhere(input.personId, verb), isNull(candidateStandingDelegations.revokedAt)),
      )
      .returning();
    return revoked ?? null;
  });
}

/**
 * The person's current per-verb state used by the settings "AI coordinator" tab and the coordinator's run. Historical
 * rows of retired verbs (`reply`, `apply`, `continue`) fall outside `DELEGATION_VERBS` and stay invisible.
 */
export async function listStandingDelegations(
  db: AnyDb,
  personId: string,
): Promise<StandingDelegationState> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ verb: candidateStandingDelegations.verb })
      .from(candidateStandingDelegations)
      .where(
        and(
          eq(candidateStandingDelegations.personId, personId),
          isNull(candidateStandingDelegations.revokedAt),
        ),
      );
    const active = new Set(rows.map((row) => row.verb));
    return Object.fromEntries(
      DELEGATION_VERBS.map((verb) => [verb, active.has(verb)]),
    ) as StandingDelegationState;
  });
}

export type ConsumeStandingDelegationInput = {
  /** The gate ref's person axis (subject_token — the pair's person). */
  personToken: string;
  /** The write surface asking (the MCP tool name). */
  toolName: string;
  verb: DelegationVerb;
} & ({ seat: RequisitionSeat; jobId?: never } | { jobId: string; seat?: never });

export interface ConsumedDelegation {
  delegationId: string;
  consumptionId: string;
}

/**
 * The coordinator's consume step resolves the subject person by token, enforces the intent interlock, finds
 * the active delegation, and — only if all three hold — append the consumption attribution and return it.
 * `null` = no pass (unknown token, dormant intent, no active delegation); the gate then falls back to its
 * normal auto-file + refuse path. The consumption insert rides THIS transaction and is a hard precondition of
 * the non-null return (fail closed).
 *
 * Intent interlock: a delegation row may exist while the person's derived intent is off on BOTH axes
 * (job-change via `deriveOpenToWork`, side-job via `deriveOpenToSideJob` — ADR-0165; the row is kept, not
 * revoked), but it is then DORMANT. A candidate who is resting cannot have matchwire answer for them. The
 * coordinator's run consumes THIS gate for every move.
 */
export async function consumeStandingDelegation(
  db: AnyDb,
  context: DisclosureContext,
  input: ConsumeStandingDelegationInput,
): Promise<ConsumedDelegation | null> {
  const verb = delegationVerbSchema.parse(input.verb);
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id, resume: persons.resume })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) return null;
    const resume = person.resume as { mobility?: string; sideJobDesire?: string };
    const jobChangeOutward = deriveOpenToWork(resume.mobility);
    if (!jobChangeOutward && !deriveOpenToSideJob(resume.sideJobDesire)) return null;
    const delegation = await activeDelegation(tx, person.id, verb);
    if (delegation === undefined) return null;
    const [consumption] = await tx
      .insert(delegationConsumptions)
      .values({
        organizationId: context.organizationId,
        // The system's own observation of its own answer (the impressions posture, D25).
        provenance: "observed",
        delegationId: delegation.id,
        personToken: input.personToken,
        ...seatColumns(input.seat ?? { kind: "job", jobId: input.jobId }),
        toolName: input.toolName,
        occurredAt: new Date(),
      })
      .returning({ id: delegationConsumptions.id });
    if (consumption === undefined) {
      throw new Error("delegation consumption attribution was not recorded");
    }
    return { delegationId: delegation.id, consumptionId: consumption.id };
  });
}

/** One consumption row as the connected AI's patrol digest reads it. */
export interface DelegationConsumptionView {
  occurredAt: Date;
  /**
   * The consumed delegation's verb, read through `delegation_id`. The log
   * deliberately has no FK there (capture outlives erasure), so a consumption
   * can outlive its delegation row — then this is null and the display falls
   * back to {@link DelegationConsumptionView.toolName}.
   */
  verb: DelegationVerb | null;
  /** The write surface the pass admitted (the MCP tool name), recorded verbatim. */
  toolName: string;
  /** The organization the pass reached; null if the organization row is gone. */
  organizationName: string | null;
  /** The job the pass named, when its row still resolves (no FK either). */
  jobTitle: string | null;
}

export interface PersonDelegationConsumptionsPage {
  /**
   * Oldest-first (`occurred_at, id` ascending), at most `limit` rows — the
   * same {@link DelegationConsumptionView} row shape; the answerer is always
   * the coordinator, so no subject axis widens it.
   */
  rows: DelegationConsumptionView[];
  /** True when rows past this page match — pass `nextCursor` back to continue. */
  hasMore: boolean;
  /**
   * ALWAYS present — the anchor after the last row this call covered (the
   * window's leading edge when nothing matched), so the next patrol passes it
   * back and receives only what happened since.
   */
  nextCursor: string;
}

/** Boundary row carried by a patrol cursor (`occurred_at::text`, µs preserved). */
interface PatrolCursorPayload {
  occurredAt: string;
  id: string;
}

/** All uuids sort after this, so an edge anchor `(t, NIL)` skips nothing at instant `t`. */
const NIL_UUID = "00000000-0000-0000-0000-000000000000";

function encodePatrolCursor(payload: PatrolCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodePatrolCursor(cursor: string): PatrolCursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { occurredAt, id } = parsed as { occurredAt?: unknown; id?: unknown };
  const isTamperedCursor =
    typeof occurredAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(occurredAt) ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id);
  if (isTamperedCursor) {
    throw new InvalidCursorError();
  }
  return { occurredAt, id };
}

/**
 * The patrol digest's person-axis consumption read: ONE person's
 * `delegation_consumptions`, `(occurred_at, id)` ascending keyset. Read-only —
 * the seam's writer set is unchanged — and the person's own self-read
 * (ADR-0067), resolving through `persons.subjectToken`: an unknown person
 * reads as an empty log rather than an oracle.
 *
 * Cursor protocol: no cursor = a first patrol, reading from
 * {@link PATROL_DEFAULT_WINDOW_MS} before the call; a returned `nextCursor` is
 * a client-held opaque token (`base64url(JSON)`, the keyset precedent) — the
 * server keeps NO per-connection read state. A token this module did not mint
 * refuses with {@link InvalidCursorError} before touching the DB.
 */
export async function listDelegationConsumptionsForPersonSince(
  db: AnyDb,
  input: { personId: string; cursor?: string; limit: number },
): Promise<PersonDelegationConsumptionsPage> {
  const isLimitOutsideRange =
    !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100;
  if (isLimitOutsideRange) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  // May throw InvalidCursorError — deliberately BEFORE withTransaction, so a
  // refused token never opens a transaction or touches the DB.
  const held =
    input.cursor === undefined
      ? null
      : { token: input.cursor, boundary: decodePatrolCursor(input.cursor) };
  const boundary = held === null ? null : held.boundary;
  return await withTransaction(db, async (tx) => {
    // The window's leading edge, read once per call from the transaction's own
    // clock in the text form the cursor round-trips (µs preserved).
    const edge = await tx.execute(sql`SELECT now()::text AS "nowText"`);
    const nowText = (edge.rows[0] as { nowText: string }).nowText;
    const edgeCursor = encodePatrolCursor({ occurredAt: nowText, id: NIL_UUID });
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) {
      return { rows: [], hasMore: false, nextCursor: held === null ? edgeCursor : held.token };
    }
    const continuation =
      boundary === null
        ? sql`${delegationConsumptions.occurredAt} >= now() - make_interval(secs => ${PATROL_DEFAULT_WINDOW_MS / 1000})`
        : sql`(${delegationConsumptions.occurredAt} > ${boundary.occurredAt}::timestamptz OR (${delegationConsumptions.occurredAt} = ${boundary.occurredAt}::timestamptz AND ${delegationConsumptions.id} > ${boundary.id}::uuid))`;
    let rows: {
      occurredAt: Date;
      occurredAtText: string;
      id: string;
      verb: DelegationVerb | null;
      toolName: string;
      organizationName: string | null;
      jobTitle: string | null;
    }[];
    try {
      rows = await tx
        .select({
          occurredAt: delegationConsumptions.occurredAt,
          occurredAtText: sql<string>`${delegationConsumptions.occurredAt}::text`,
          id: delegationConsumptions.id,
          verb: candidateStandingDelegations.verb,
          toolName: delegationConsumptions.toolName,
          organizationName: organizations.name,
          jobTitle: jobs.title,
        })
        .from(delegationConsumptions)
        .leftJoin(
          candidateStandingDelegations,
          eq(candidateStandingDelegations.id, delegationConsumptions.delegationId),
        )
        .leftJoin(organizations, eq(organizations.id, delegationConsumptions.organizationId))
        .leftJoin(jobs, eq(jobs.id, delegationConsumptions.jobId))
        .where(and(eq(delegationConsumptions.personToken, person.subjectToken), continuation))
        .orderBy(delegationConsumptions.occurredAt, delegationConsumptions.id)
        .limit(input.limit + 1);
    } catch (error) {
      // A shape-valid but semantically invalid cursor timestamp (month 13,
      // hour 25) refuses typed instead of leaking a raw SQL error.
      throw boundary !== null ? translateCursorCast(error) : error;
    }
    const pageRows = rows.slice(0, input.limit);
    const last = pageRows.at(-1);
    const nextCursor =
      last === undefined
        ? held === null
          ? edgeCursor
          : held.token
        : encodePatrolCursor({ occurredAt: last.occurredAtText, id: last.id });
    return {
      rows: pageRows.map((row) => ({
        occurredAt: row.occurredAt,
        verb: row.verb,
        toolName: row.toolName,
        organizationName: row.organizationName,
        jobTitle: row.jobTitle,
      })),
      hasMore: rows.length > input.limit,
      nextCursor,
    };
  });
}
