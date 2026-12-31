import {
  type DisclosureContext,
  MATCH_DECLINE_NOTE_MAX_LENGTH,
  type MatchDeclineKind,
  type MatchDeclineLapseCause,
  matchDeclineKindSchema,
  matchDeclineLapseCauseSchema,
} from "@matchwire/schema";
import { and, desc, eq, inArray, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { seatRecordVisibleSql } from "./job-visibility";
import { isUniqueViolation } from "./pg-errors";
import { jobs, type MatchDecline, matchDeclines, persons } from "./schema";
import { type RequisitionSeat, seatColumns } from "./seat";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The reasoned-decline seam (ADR-0137) contains the only writers of
 * `match_declines` (registered in `CHOKE_WRITE_PROTECTION`) — registration,
 * explicit release, and the two write-time lapse verbs the content chokes
 * call. The REASONED RECORD is the suppression, never the candidacy
 * transition: a `declined` transition without a decline record keeps
 * ADR-0136's immediate-release behavior.
 *
 * Suppression semantics (enforced by `matchEligibilitySql`, job→persons
 * direction only): a row suppresses while `released_at IS NULL AND lapsed_at
 * IS NULL` — org-wide for `company_unfit`, the declined job only for
 * `requirements_unmet` and `timing_not_now`, the latter only while
 * `now() < resume_at` (serve-time date check; waiting is DB state, ADR-0080 —
 * no timer, no scheduler). Release physics per kind:
 *
 * - `company_unfit` — explicit {@link releaseMatchDecline} only; free-text
 *   note mandatory at registration.
 * - `requirements_unmet` — lapses when either side's matching-relevant
 *   projection changes (`match-relevant-projection.ts`), stamped at the two
 *   write chokes via the lapse cores below.
 * - `timing_not_now` — `resume_at` mandatory; the return is a serve-time
 *   comparison, and the row stays active (a re-decline supersedes it).
 * - `match_passed` (ADR-0235 §5) — the company's reason-less pass
 *   on a matched candidate, on the job seat only, no note, no date; it
 *   never lapses on content change and clears only by explicit release (the
 *   candidate detail page's valve, or the card's few-seconds undo) or by a
 *   later reasoned decline superseding it on the same seat. Written by
 *   `matched-candidates.ts` through {@link registerMatchDeclineCore}.
 *
 * The reason NEVER crosses the realm boundary: no candidate-facing wire
 * field, no MCP contract, no notification (ADR-0084 extended). Reads are
 * org-scoped and bounded; the candidate realm has no path to them.
 *
 * A decline is its seat's record (ADR-0149), the organization-wide kind
 * included: the three staff faces — the person's list, the explicit release
 * and the re-entry annotation — take the staff viewer as a required
 * argument and compose `seatRecordVisibleSql` here, so to a staff member
 * the seat does not exist for — a job they cannot see, a seat on the agreed
 * terms that is not theirs — the record does not exist.
 * What the record SUPPRESSES is the engine's business and is not narrowed:
 * staff visibility never enters matching.
 */

/** The staff member a decline face answers; `null` is a caller bound to no person. */
export interface MatchDeclineViewer {
  personId: string | null;
}

/**
 * True ⇔ the `match_declines` row in scope is one this viewer may be shown
 * and may release: its seat exists for them (`seatRecordVisibleSql` — a job
 * they can see, or a seat on the agreed terms that is theirs, ADR-0229).
 * Correlated on the row's own seat pair, so it composes into a read and
 * into the release's `WHERE` alike. The ONE spelling of "this decline
 * exists for this viewer": the staff faces here and the job page's
 * withheld-people count (`countMatchExclusions`) compose it, and nothing
 * restates it.
 */
export function declineVisibleSql(viewer: MatchDeclineViewer, organizationId: string): SQL {
  return seatRecordVisibleSql(viewer, organizationId, {
    jobId: sql`${matchDeclines.jobId}`,
    agreementId: sql`${matchDeclines.agreementId}`,
  });
}

/** Why {@link registerMatchDeclineCore} refused. Refusals write NOTHING. */
export type MatchDeclineRefusalReason =
  /** The person does not exist (erased or garbage id — no existence oracle). */
  | "person_not_found"
  /** The job does not exist in the caller's organization (cross-organization is indistinguishable). */
  | "job_not_found"
  /** `company_unfit` requires a non-empty free-text rationale. */
  | "note_required"
  /** The rationale exceeds the engineering ceiling. */
  | "note_too_long"
  /** `timing_not_now` requires the resume date. */
  | "resume_at_required"
  /** A resume date on a non-timing kind is a caller bug — never silently ignored. */
  | "resume_at_not_allowed";

/** Stable, non-leaky refusal safe to surface verbatim. */
export class MatchDeclineRefusedError extends Error {
  override name = "MatchDeclineRefusedError";
  constructor(
    readonly reason: MatchDeclineRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<MatchDeclineRefusalReason, string> = {
  person_not_found: "no such person",
  job_not_found: "no such job in this organization",
  note_required: "company_unfit requires a free-text rationale",
  note_too_long: `the rationale exceeds ${MATCH_DECLINE_NOTE_MAX_LENGTH} characters`,
  resume_at_required: "timing_not_now requires a resume date",
  resume_at_not_allowed: "only timing_not_now takes a resume date",
};

function refuse(reason: MatchDeclineRefusalReason): never {
  throw new MatchDeclineRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/**
 * True ⇔ the `match_declines` row in scope is a LIVE decline that takes its
 * person out of the job at `now`: neither released nor lapsed, on this job or
 * the org-wide `company_unfit`, and a `timing_not_now` only until its
 * `resume_at` — as the standing predicate and the eligibility seam judge it.
 * {@link suppressedPersonIdsInTx} and the job board's last activity
 * (`job-board.ts`) share it, so the time never counts an interest that the
 * decline hides; each names the organization and the person itself.
 * Package-internal.
 */
export function liveDeclineOnJobSql(jobId: SQLWrapper, now: Date): SQL {
  return sql`(${matchDeclines.releasedAt} IS NULL
    AND ${matchDeclines.lapsedAt} IS NULL
    AND ((${matchDeclines.kind} = 'company_unfit' AND ${matchDeclines.jobId} IS NOT NULL) OR ${matchDeclines.jobId} = ${jobId})
    AND (${matchDeclines.kind} <> 'timing_not_now' OR ${matchDeclines.resumeAt} > ${now.toISOString()}::timestamptz))`;
}

/**
 * The persons among `personIds` with a live decline on this job at `now`
 * ({@link liveDeclineOnJobSql}). The company's matched-candidates faces
 * (`matched-candidates.ts`) and the fit scan's interest leg
 * (`job-fit-interest-pairs.ts`) both call it, so a pair the company passed
 * leaves both the faces and the judged universe at once, and a released pass
 * returns it to both. Package-internal.
 */
export async function suppressedPersonIdsInTx(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  personIds: readonly string[],
  now: Date,
): Promise<Set<string>> {
  if (personIds.length === 0) return new Set();
  const rows = await tx
    .select({ personId: matchDeclines.personId })
    .from(matchDeclines)
    .where(
      and(
        eq(matchDeclines.organizationId, context.organizationId),
        inArray(matchDeclines.personId, [...personIds]),
        liveDeclineOnJobSql(sql`${jobId}`, now),
      ),
    );
  return new Set(rows.map((row) => row.personId));
}

export interface RegisterMatchDeclineInput {
  /** The declined person (persons.id). */
  personId: string;
  /** The seat the decline happened on — the job (a suppression), or the agreed terms (a record; ADR-0229). */
  seat: RequisitionSeat;
  kind: MatchDeclineKind;
  /** Free-text rationale — mandatory (non-empty) for `company_unfit`, optional otherwise. */
  note?: string;
  /** `timing_not_now` only: suppress until this instant. */
  resumeAt?: Date;
  /** The deciding staff person (persons.id), when a human actor is known. */
  decidedBy?: string;
}

function isMatchPassCallerBug(
  kind: "company_unfit" | "requirements_unmet" | "timing_not_now" | "match_passed",
  note: string,
  input: RegisterMatchDeclineInput,
) {
  return kind === "match_passed" && (note !== "" || input.seat.kind !== "job");
}

/**
 * Validate one registration with ZERO writes — kind-specific requirements
 * first (they are caller-fixable), then id shapes. Returns the normalized
 * note (trimmed; empty → null).
 */
function validateRegistration(input: RegisterMatchDeclineInput): string | null {
  const kind = matchDeclineKindSchema.parse(input.kind);
  const note = input.note?.trim() ?? "";
  if (kind === "company_unfit" && note === "") refuse("note_required");
  if (note.length > MATCH_DECLINE_NOTE_MAX_LENGTH) refuse("note_too_long");
  if (kind === "timing_not_now" && input.resumeAt === undefined) refuse("resume_at_required");
  if (kind !== "timing_not_now" && input.resumeAt !== undefined) refuse("resume_at_not_allowed");
  // The matched candidate's pass carries no reason and sits on a job seat
  // by construction: its two doors (`matched-candidates.ts`) never spell a
  // note or an agreement, so either is a caller bug, not a refusal.
  if (isMatchPassCallerBug(kind, note, input)) {
    throw new RangeError("match_passed takes no note and only a job seat");
  }
  if (!UUID_PATTERN.test(input.personId)) refuse("person_not_found");
  if (input.seat.kind === "job" && !UUID_PATTERN.test(input.seat.jobId)) refuse("job_not_found");
  if (input.decidedBy !== undefined && !UUID_PATTERN.test(input.decidedBy)) {
    throw new RangeError("decidedBy must be a UUID (the session person, never a form value)");
  }
  return note === "" ? null : note;
}

/**
 * The ONLY verb that registers a decline (kind-specific requirements
 * in {@link MatchDeclineRefusalReason}; refusals write nothing). It takes the
 * caller's transaction: `transitionCandidacy`'s `declined` transition writes
 * the transition and the suppression atomically, and a pass on a matched
 * candidate, or a proposal that leaves the matched job out
 * (`matched-candidates.ts`), writes `match_passed`; fixtures that need a
 * decline row without a candidacy ride it through `withTransaction`.
 * Supersede: an active row at the same (org, person, seat) is released in the
 * SAME transaction (`released_by` = the registering actor) and the new row is
 * appended — history stays readable, the partial unique stays satisfied.
 * The seat is the job or the agreed terms (ADR-0229): a job row is the
 * suppression the eligibility seam reads; an agreed-terms row is the
 * canon's record of the reasoned decline and suppresses nothing (the seam
 * keys on jobs and never sees it). The agreement's existence is the FK's
 * business — the candidacy choke holds the seat row when it composes this.
 */
export async function registerMatchDeclineCore(
  tx: Transaction,
  context: DisclosureContext,
  input: RegisterMatchDeclineInput,
): Promise<MatchDecline> {
  const note = validateRegistration(input);
  if (input.seat.kind === "job") {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, input.seat.jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1);
    if (job === undefined) refuse("job_not_found");
  }
  const [person] = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person === undefined) refuse("person_not_found");
  await tx
    .update(matchDeclines)
    .set({ releasedAt: new Date(), releasedBy: input.decidedBy ?? null })
    .where(
      and(
        eq(matchDeclines.organizationId, context.organizationId),
        eq(matchDeclines.personId, input.personId),
        input.seat.kind === "job"
          ? eq(matchDeclines.jobId, input.seat.jobId)
          : eq(matchDeclines.agreementId, input.seat.agreementId),
        isNull(matchDeclines.releasedAt),
        isNull(matchDeclines.lapsedAt),
      ),
    );
  let inserted: MatchDecline | undefined;
  try {
    [inserted] = await tx
      .insert(matchDeclines)
      .values({
        organizationId: context.organizationId,
        personId: input.personId,
        ...seatColumns(input.seat),
        kind: input.kind,
        note,
        decidedBy: input.decidedBy ?? null,
        resumeAt: input.resumeAt ?? null,
      })
      .returning();
  } catch (error) {
    if (
      isUniqueViolation(error, "match_declines_active_unique") ||
      isUniqueViolation(error, "match_declines_agreement_active_unique")
    ) {
      // A concurrent registration on the same seat won between our release
      // and insert; the seat holds THEIR reason. Translate at the CORE so
      // every composer (the direct verb, `transitionCandidacy`, the verdict
      // path) fails loud instead of surfacing a raw constraint violation.
      throw new Error("match decline registration lost a concurrent register race — retry");
    }
    throw error;
  }
  if (inserted === undefined) {
    throw new Error("match decline insert returned no row");
  }
  return inserted;
}

export interface ReleaseMatchDeclineInput {
  /** The decline row to release (`match_declines.id`). */
  declineId: string;
}

/**
 * Explicitly release one active decline — the valve every kind can be opened
 * with at any time (the ONLY exit for `company_unfit`). One-shot stamps:
 * `released_at`/`released_by` are set once and never cleared; a later decline
 * is a new row. Released as the required staff viewer (ADR-0149), who is
 * also the `released_by` stamp: the condition rides the update's own
 * `WHERE`, so a decline on a seat that does not exist for the viewer is not
 * released, whatever its kind. Idempotent: a non-active, cross-organization,
 * nonexistent, garbage, or not-visible id is one indistinguishable no-op
 * returning null (no oracle).
 */
export async function releaseMatchDecline(
  db: AnyDb,
  context: DisclosureContext,
  viewer: MatchDeclineViewer,
  input: ReleaseMatchDeclineInput,
): Promise<MatchDecline | null> {
  if (!UUID_PATTERN.test(input.declineId)) return null;
  if (viewer.personId !== null && !UUID_PATTERN.test(viewer.personId)) {
    throw new RangeError("the viewer must be a UUID (the session person, never a form value)");
  }
  return await withTransaction(db, async (tx) => {
    const [released] = await tx
      .update(matchDeclines)
      .set({ releasedAt: new Date(), releasedBy: viewer.personId })
      .where(
        and(
          eq(matchDeclines.id, input.declineId),
          eq(matchDeclines.organizationId, context.organizationId),
          isNull(matchDeclines.releasedAt),
          isNull(matchDeclines.lapsedAt),
          declineVisibleSql(viewer, context.organizationId),
        ),
      )
      .returning();
    return released ?? null;
  });
}

/**
 * Lapse every active `requirements_unmet` decline of one person — called by
 * the profile write choke (`saveCandidateProfile`) inside ITS transaction
 * when the person's matching-relevant projection changed. Cross-organization
 * by design: the person's content changed for every org that declined on it.
 * `company_unfit` and `timing_not_now` never lapse on content change.
 */
export async function lapseMatchDeclinesForProfileChange(
  tx: Transaction,
  personId: string,
): Promise<MatchDecline[]> {
  return await lapseRequirementsUnmet(tx, eq(matchDeclines.personId, personId), "profile_changed");
}

/**
 * Lapse every active `requirements_unmet` decline on one job — called by the
 * posting write choke (`saveJobPosting`) inside ITS transaction when the
 * job's matching-relevant projection changed.
 */
export async function lapseMatchDeclinesForJobChange(
  tx: Transaction,
  jobId: string,
): Promise<MatchDecline[]> {
  return await lapseRequirementsUnmet(tx, eq(matchDeclines.jobId, jobId), "job_changed");
}

async function lapseRequirementsUnmet(
  tx: Transaction,
  scope: SQL,
  cause: MatchDeclineLapseCause,
): Promise<MatchDecline[]> {
  return await tx
    .update(matchDeclines)
    .set({ lapsedAt: new Date(), lapseCause: cause })
    .where(
      and(
        scope,
        eq(matchDeclines.kind, "requirements_unmet"),
        isNull(matchDeclines.releasedAt),
        isNull(matchDeclines.lapsedAt),
      ),
    )
    .returning();
}

/** The room rail keeps its state face bounded — plenty for one (org, person) pair. */
const DECLINE_LIST_LIMIT = 20;

/** One active decline for the room rail's state face. */
export interface MatchDeclineListEntry {
  id: string;
  /**
   * The seat (ADR-0229): exactly one of `jobId` / `agreementId` names it —
   * the table's `num_nonnulls = 1` check holds the pair.
   */
  jobId: string | null;
  agreementId: string | null;
  /** The job's title — null on the agreed terms. */
  jobTitle: string | null;
  kind: MatchDeclineKind;
  note: string | null;
  resumeAt: Date | null;
  createdAt: Date;
  /** Display name of the registering staff person; null when unknown or erased. */
  decidedByName: string | null;
}

/**
 * The org's active declines against one person, newest first, bounded — the
 * candidate room rail's read. Org-scoped through the caller's
 * `DisclosureContext`; the candidate realm has no module that calls this.
 * Every seat lists (ADR-0229): `jobs` joins LEFT so a reasoned decline
 * recorded on the agreed terms rides as `{ jobId: null, agreementId,
 * jobTitle: null }` — a record on the rail, never a suppression (the
 * eligibility seam keys on jobs and does not read it).
 *
 * Read as the required staff viewer (ADR-0149): a decline recorded on a seat
 * that does not exist for the viewer is not listed, the organization-wide
 * kind (`company_unfit`) included. The bound applies after that narrowing.
 */
export async function listMatchDeclinesForPerson(
  db: AnyDb,
  context: DisclosureContext,
  viewer: MatchDeclineViewer,
  personId: string,
): Promise<MatchDeclineListEntry[]> {
  if (!UUID_PATTERN.test(personId)) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: matchDeclines.id,
        jobId: matchDeclines.jobId,
        agreementId: matchDeclines.agreementId,
        jobTitle: jobs.title,
        kind: matchDeclines.kind,
        note: matchDeclines.note,
        resumeAt: matchDeclines.resumeAt,
        createdAt: matchDeclines.createdAt,
        decidedByName: persons.name,
      })
      .from(matchDeclines)
      .leftJoin(jobs, eq(jobs.id, matchDeclines.jobId))
      .leftJoin(persons, eq(persons.id, matchDeclines.decidedBy))
      .where(
        and(
          eq(matchDeclines.organizationId, context.organizationId),
          eq(matchDeclines.personId, personId),
          isNull(matchDeclines.releasedAt),
          isNull(matchDeclines.lapsedAt),
          declineVisibleSql(viewer, context.organizationId),
        ),
      )
      .orderBy(desc(matchDeclines.createdAt), matchDeclines.id)
      .limit(DECLINE_LIST_LIMIT);
    return rows.map((row) => ({ ...row, kind: matchDeclineKindSchema.parse(row.kind) }));
  });
}

/** What changed since the prior decline — the re-entry annotation's cause grade (ADR-0137). */
export type MatchDeclineReturnCause = MatchDeclineLapseCause | "released" | "resume_at_arrived";

/** The prior reason + what changed, for one re-entering person. */
export interface ReturnedDeclineNote {
  personId: string;
  kind: MatchDeclineKind;
  cause: MatchDeclineReturnCause;
}

/**
 * The re-entry annotations for one served job's match rows: per person, the
 * LATEST decline that no longer suppresses this job (released, lapsed, or a
 * `timing_not_now` whose date arrived — the row itself may still be active),
 * scoped to "this job or org-wide `company_unfit`". One row per person, never
 * a history inventory (ADR-0136's line discipline). Bounded by the serve's
 * own result set (`personIds`); a post-serve read, so it emits nothing.
 *
 * Read as the required staff viewer (ADR-0149): the annotation is drawn
 * only from declines recorded on jobs the viewer can see, so an
 * organization-wide one recorded on a job hidden from them annotates
 * nothing — the person re-enters as one never declined, or under the latest
 * decline the viewer may be shown.
 */
export async function latestReturnedDeclines(
  db: AnyDb,
  context: DisclosureContext,
  viewer: MatchDeclineViewer,
  input: { jobId: string; personIds: readonly string[] },
): Promise<Map<string, ReturnedDeclineNote>> {
  const personIds = input.personIds.filter((id) => UUID_PATTERN.test(id));
  if (!UUID_PATTERN.test(input.jobId) || personIds.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const rows = (
      await tx.execute(sql`
        SELECT DISTINCT ON (${matchDeclines.personId})
          ${matchDeclines.personId} AS person_id,
          ${matchDeclines.kind} AS kind,
          ${matchDeclines.releasedAt} AS released_at,
          ${matchDeclines.lapsedAt} AS lapsed_at,
          ${matchDeclines.lapseCause} AS lapse_cause
        FROM ${matchDeclines}
        WHERE ${matchDeclines.organizationId} = ${context.organizationId}
          AND ${matchDeclines.personId} = ANY(ARRAY[${sql.join(
            personIds.map((id) => sql`${id}::uuid`),
            sql`, `,
          )}])
          AND (
            (${matchDeclines.kind} = 'company_unfit' AND ${matchDeclines.jobId} IS NOT NULL)
            OR ${matchDeclines.jobId} = ${input.jobId}
          )
          AND ${declineVisibleSql(viewer, context.organizationId)}
          AND NOT (
            ${matchDeclines.releasedAt} IS NULL
            AND ${matchDeclines.lapsedAt} IS NULL
            AND (${matchDeclines.kind} <> 'timing_not_now' OR ${matchDeclines.resumeAt} > now())
          )
        ORDER BY ${matchDeclines.personId}, ${matchDeclines.createdAt} DESC
      `)
    ).rows as {
      person_id: string;
      kind: string;
      released_at: string | Date | null;
      lapsed_at: string | Date | null;
      lapse_cause: string | null;
    }[];
    return new Map(
      rows.map((row) => {
        const cause: MatchDeclineReturnCause =
          row.released_at !== null
            ? "released"
            : row.lapsed_at !== null
              ? matchDeclineLapseCauseSchema.parse(row.lapse_cause)
              : "resume_at_arrived";
        return [
          row.person_id,
          { personId: row.person_id, kind: matchDeclineKindSchema.parse(row.kind), cause },
        ];
      }),
    );
  });
}
