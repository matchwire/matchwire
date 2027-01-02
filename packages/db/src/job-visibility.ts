import type { DisclosureContext } from "@matchwire/schema";
import { eq, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import {
  agreements,
  jobs,
  jobStaffAssignments,
  orgMemberships,
  persons,
  threads,
  threadTopics,
  threadWorkstates,
} from "./schema";
import { inThreadTopicPeriodSql, threadPeriodJobsSql } from "./thread-topics";

/**
 * The staff-side job visibility seam (ADR-0149): the ONE SQL predicate every
 * staff-facing job read composes into its WHERE, so an `assignee_only` job
 * vanishes — set, order, and every count derived from it — for everyone but
 * the job's own assignees. Deny-by-default (ADR-0067's stance on this axis):
 *
 * - `NOT assignee_only` — normal jobs are visible to the whole staff, exactly
 *   as before the axis existed.
 * - OR the viewer is one of the job's assignees (`job_staff_assignments`,
 *   both roles equal) AND still an active member (`org_memberships` row
 *   exists — removal is DELETE, ADR-0091). No role bypass: `admin` is not a
 *   pass condition.
 * - OR the escheat arm: the viewer is an active `admin` member AND the job
 *   has NO active-member assignee left (every assignee departed) — the only
 *   recovery window; re-assigning staff (`saveJobPeople`) hides it again.
 *
 * `personId: null` (an unbound service key at the MCP boundary) keeps only
 * the first arm: confidential jobs are invisible to callers who are nobody —
 * god-key scopes included; a person-bound credential is the sanctioned path.
 *
 * Grammar mirrors `matchEligibilitySql` (ADR-0136): a pure function returning
 * one parenthesized SQL expression, composed CHOKE-INTERNALLY — no caller
 * parameter opts a staff face out, and none may be added. The predicate
 * references the `jobs` table's own columns, so it composes into any query
 * that has `jobs` in scope (FROM or JOIN). Which modules must compose it is
 * the exhaustive `JOB_STAFF_VISIBILITY_COVERAGE` registry
 * (`job-staff-visibility-coverage.ts`); the DB-free sweep fails the PR on an
 * unclassified `jobs` reader.
 */

/**
 * Who a job read serves — the required viewer axis of every job-posting
 * choke read/write (ADR-0149). Deliberately a discriminated audience, never
 * a boolean opt-out: the staff arm composes {@link jobStaffVisibilitySql};
 * the candidate/engine arm serves surfaces where this axis structurally does
 * not exist (`published_at` stays the market's
 * only visibility fact, and matching/reindex never read assignments).
 */
export type JobPostingViewer =
  | {
      side: "staff";
      /** `persons.id` of the staff viewer, or `null` for an unbound (person-less) caller. */
      personId: string | null;
    }
  | { side: "candidate_or_engine" };

/**
 * The one candidate-side / engine-internal viewer value. Grep-auditable: a
 * call site passing this constant asserts its read serves the market or the
 * engine (registry postures `candidate_side` / `engine_internal`), never a
 * staff face — review any new usage against that claim.
 */
export const CANDIDATE_OR_ENGINE_VIEWER: Extract<
  JobPostingViewer,
  { side: "candidate_or_engine" }
> = { side: "candidate_or_engine" };

/**
 * EXISTS: the job row has at least one assignee who is still an active
 * member — the escheat arm's negation and the assignee arm's spine share
 * this shape so the two cannot drift.
 */
function activeAssigneeExistsSql(extra?: SQL): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM ${jobStaffAssignments}
    JOIN ${orgMemberships}
      ON ${orgMemberships.organizationId} = ${jobStaffAssignments.organizationId}
      AND ${orgMemberships.personId} = ${jobStaffAssignments.personId}
    WHERE ${jobStaffAssignments.jobId} = ${jobs.id}
      AND ${jobStaffAssignments.organizationId} = ${jobs.organizationId}${extra === undefined ? sql`` : sql` AND ${extra}`}
  )`;
}

/**
 * True ⇔ the `jobs` row in scope is visible to this staff viewer. See the
 * module doc for the three arms. Composed inside the read chokes only —
 * never exported behavior for callers to opt out of.
 */
export function jobStaffVisibilitySql(viewer: { personId: string | null }): SQL {
  if (viewer.personId === null) {
    return sql`(NOT ${jobs.assigneeOnly})`;
  }
  const arms: SQL[] = [
    sql`NOT ${jobs.assigneeOnly}`,
    activeAssigneeExistsSql(sql`${jobStaffAssignments.personId} = ${viewer.personId}`),
    sql`(
      EXISTS (
        SELECT 1 FROM ${orgMemberships}
        WHERE ${orgMemberships.organizationId} = ${jobs.organizationId}
          AND ${orgMemberships.personId} = ${viewer.personId}
          AND ${orgMemberships.role} = 'admin'
      )
      AND NOT ${activeAssigneeExistsSql()}
    )`,
  ];
  return sql`(${sql.join(arms, sql` OR `)})`;
}

/**
 * The choke-internal composition helper: the visibility condition for a
 * viewer, or `undefined` when the viewer's side carries no staff axis
 * (candidate/engine reads stay byte-identical to the pre-axis behavior).
 * Callers spread it into `and(...)` alongside {@link jobOrganizationCondition}.
 */
export function jobVisibilityCondition(viewer: JobPostingViewer): SQL | undefined {
  return viewer.side === "staff" ? jobStaffVisibilitySql(viewer) : undefined;
}

/**
 * The OTHER half of the same seam: which organization's jobs this viewer may
 * see at all. Both halves are staff-side axes, so both hang off the viewer
 * discriminant rather than off a caller's judgement.
 *
 * - staff: the viewer's own organization, and only it.
 * - candidate/engine: NO organization narrowing. A candidate belongs to no
 *   organization (ADR-0070: `organizations` is the employer entity, and the
 *   marketplace is one shared pool), so `published_at` is the market's only
 *   visibility fact — exactly what the `candidate_side` posture in
 *   `JOB_STAFF_VISIBILITY_COVERAGE` already declares.
 *
 * A candidate-facing read that wants ONE organization's jobs — "other open
 * jobs at this company" on a posting page — passes that organization
 * explicitly, derived from the job it is about. Organization narrowing is an
 * argument a caller states, never an ambient property of who is asking.
 *
 * `context: null` says the caller HAS no organization to state — the
 * candidate web faces, whose session carries none (ADR-0070). It is
 * accepted only because the candidate/engine arm never reads it; a staff read
 * arriving without one is a wiring bug, and this fails loud rather than
 * silently serving that viewer the whole market.
 *
 * Exported past the package boundary for the SAME reason
 * `matchEligibilitySql` is: the matching engine's counterpart load has `jobs`
 * in scope and must compose this axis rather than restate it — a second
 * `eq(jobs.organization_id, …)` living in the engine would be exactly the
 * drift the seam exists to prevent.
 */
export function jobOrganizationCondition(
  viewer: JobPostingViewer,
  context: DisclosureContext | null,
): SQL | undefined {
  if (viewer.side !== "staff") return undefined;
  if (context === null) throw new Error("a staff job read must state its organization (ADR-0149)");
  return eq(jobs.organizationId, context.organizationId);
}

/**
 * The arm-leg shape for queries whose `jobs` is NOT in scope: true ⇔ the
 * row's job REFERENCE, if it points at a real job, is visible to this staff
 * viewer — phrased as "no invisible job sits at this ref" so a NULL ref
 * (non-job reply thread) and a historical sentinel ref (the nil UUID —
 * no `jobs` row by construction) pass untouched. Decision-queue arms, the
 * decided-records fold, inbox thread predicates, and title-join row filters
 * compose this; a query with `jobs` already in FROM/JOIN scope composes
 * {@link jobStaffVisibilitySql} directly instead.
 */
export function jobRefVisibilitySql(
  viewer: { personId: string | null },
  axes: { organizationId: SQL; jobId: SQL },
): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${jobs}
    WHERE ${jobs.id} = ${axes.jobId}
      AND ${jobs.organizationId} = ${axes.organizationId}
      AND NOT ${jobStaffVisibilitySql(viewer)}
  )`;
}

/**
 * Route replies and check staff access against the same job so whoever receives the
 * turn can answer. Use the current job or the last job if the chat moved to agreed
 * terms (ADR-0229). For a chat that never had a job, fall back to
 * {@link threadRoutingRecorderSql} after the assignee. Notifications use the job at
 * the time of each message instead (`threadPeriodJobsSql`, ADR-0149). This expression
 * needs `threads` in scope.
 */
export function threadRoutingJobSql(): SQL {
  return sql`CASE
    WHEN ${threads.subjectKind} = 'job' THEN ${threads.subjectRef}
    ELSE (
      SELECT ${threadTopics.ref} FROM ${threadTopics}
      WHERE ${threadTopics.threadId} = ${threads.id} AND ${threadTopics.kind} = 'job'
      ORDER BY ${threadTopics.openedAt} DESC, ${threadTopics.id} DESC
      LIMIT 1
    )
  END`;
}

/**
 * The job whose staff visibility decides who reads the `threads` row in
 * scope (ADR-0149, ADR-0229) — the ONE thread→job expression of the
 * visibility axis:
 *
 * - the topic is a job: that job;
 * - the topic is the agreed terms: the job the chat LAST had as a topic
 *   ({@link threadRoutingJobSql}) — terms agreed in a job's chat stay with
 *   that job's readers, and a chat born from a terms-only proposal, which
 *   never had a job, has none;
 * - anything else (a person-subject or subject-less thread): NULL.
 *
 * NULL means no job can be invisible at that ref, so the thread rides
 * through for the whole staff. Every reader and recipient gate that narrows
 * a thread by its job composes this fragment — {@link threadJobVisibleSql},
 * and in `decision-queue.ts` the reply arm's assignee leg, the reply detail
 * and the thread-assignee recipient read — so a second spelling of the CASE
 * cannot drift from it. Requires `threads` in scope.
 */
export function threadVisibilityJobSql(): SQL {
  return sql`CASE
    WHEN ${threads.subjectKind} IN ('job', 'agreement') THEN ${threadRoutingJobSql()}
  END`;
}

/**
 * Use the current topic for actions and workstate writes. A person topic or a thread
 * without a subject imposes no job check. Historical messages can belong to other
 * jobs, so inbox reads must check each period separately.
 */
export function threadJobVisibleSql(
  viewer: { personId: string | null },
  organizationId: string,
): SQL {
  return jobRefVisibilitySql(viewer, {
    organizationId: sql`${organizationId}`,
    jobId: threadVisibilityJobSql(),
  });
}

/**
 * The periods of an organization's chats as THIS staff viewer reads them
 * (ADR-0149, ADR-0177) — the cut with each period's job
 * (`threadPeriodJobsSql`) and one column added. A parenthesized subselect
 * the caller aliases; every column of the cut, plus
 *
 * - `job_id` — the period's job, NULL when it has none (`threadPeriodJobsSql`
 *   owns the reading: the topic when the topic is a job, and for a period on
 *   the agreed terms the job the chat had as a topic most recently BEFORE it
 *   — {@link threadVisibilityJobSql}'s reading, put to every period instead
 *   of the last one);
 * - `readable` — the period's job is one this viewer can see, or the period
 *   has no job. So for a chat's LAST period `readable` answers exactly what
 *   {@link threadJobVisibleSql} answers for the chat.
 *
 * A chat is read period by period: what was written while the chat was on a
 * job a staff member cannot see is not theirs to read, and what was written
 * before or after is. Every staff read of a chat's CONTENT composes this
 * ({@link threadReadableSql}, {@link threadInstantReadableSql}); who may ACT
 * on a chat — reply, triage, whose turn it is — stays on
 * {@link threadJobVisibleSql}, the last period alone. The notification of a
 * line of a chat — a message, an answer to agreed terms, a request for
 * another job — is addressed, and names its job, by the period the line was
 * written in (`threadLinePeriod`, the same cut without a viewer); the notice
 * of a request starts from those people and reaches the ones whose own page
 * of the chat lists the request (ADR-0231).
 *
 * Only the chats that ever had an `assignee_only` job as a topic are cut: no
 * other chat can hold a period this predicate answers FALSE for, so a chat
 * absent from the result is readable whole. Consumers therefore phrase their
 * test as "no unreadable period …", never as "a readable period exists".
 * `threadIds` narrows further, by a subselect of thread ids.
 */
export function staffThreadPeriodsSql(
  viewer: { personId: string | null },
  organizationId: string,
  options: { threadIds?: SQL } = {},
): SQL {
  return threadPeriodsReadableSql(
    organizationId,
    (jobId) => jobRefVisibilitySql(viewer, { organizationId: sql`${organizationId}`, jobId }),
    options,
  );
}

/**
 * {@link staffThreadPeriodsSql}'s cut with `readable` answered by
 * `periodReadable` for each period's job — the one body behind the viewer's
 * form and the recipient's ({@link agreementSeatRecipientSql}), so the two
 * cut the same chats the same way and differ only in whose sight marks a
 * period.
 */
function threadPeriodsReadableSql(
  organizationId: string,
  periodReadable: (jobId: SQL) => SQL,
  options: { threadIds?: SQL } = {},
): SQL {
  const narrowed =
    options.threadIds === undefined
      ? sql``
      : sql` WHERE restricted.thread_id IN (${options.threadIds})`;
  const restrictedTopicChats = sql`
    SELECT restricted.thread_id FROM (
      SELECT ${threadTopics.threadId} AS thread_id
        FROM ${threadTopics}
        JOIN ${jobs}
          ON ${jobs.id} = ${threadTopics.ref}
          AND ${jobs.organizationId} = ${threadTopics.organizationId}
        WHERE ${threadTopics.organizationId} = ${organizationId}
          AND ${threadTopics.kind} = 'job'
          AND ${jobs.assigneeOnly}
      UNION
      SELECT ${threads.id}
        FROM ${threads}
        JOIN ${jobs}
          ON ${jobs.id} = ${threads.subjectRef}
          AND ${jobs.organizationId} = ${threads.organizationId}
        WHERE ${threads.organizationId} = ${organizationId}
          AND ${threads.subjectKind} = 'job'
          AND ${jobs.assigneeOnly}
    ) AS restricted${narrowed}`;
  const periodJobVisible = periodReadable(sql`period_jobs.job_id`);
  return sql`(
    SELECT
      period_jobs.thread_id,
      period_jobs.topic_id,
      period_jobs.kind,
      period_jobs.ref,
      period_jobs.opened_at,
      period_jobs.position,
      period_jobs.starts_at,
      period_jobs.ends_at,
      period_jobs.job_id,
      ${periodJobVisible} AS readable
    FROM ${threadPeriodJobsSql(organizationId, { threadIds: restrictedTopicChats })} AS period_jobs
  )`;
}

/**
 * True ⇔ the `threads` row in scope has at least one period this staff viewer
 * can read ({@link staffThreadPeriodsSql}) — the chat EXISTS for them, as the
 * record of those periods. Wider than {@link threadJobVisibleSql}: a chat
 * whose topic moved to a job the viewer cannot see stays, cut down to what
 * came before. `periods` lets a statement that reads the cut more than once
 * name it once (a CTE) and pass the name.
 */
export function threadReadableSql(
  viewer: { personId: string | null },
  organizationId: string,
  periods: SQL = staffThreadPeriodsSql(viewer, organizationId),
): SQL {
  return sql`${threads.id} NOT IN (
    SELECT whole.thread_id FROM ${periods} AS whole
    GROUP BY whole.thread_id
    HAVING NOT bool_or(whole.readable)
  )`;
}

/**
 * When the `threads` row in scope begins for the viewer of `periods`
 * ({@link staffThreadPeriodsSql}): the thread's own birth, or — when its
 * first period is not theirs to read — the opening of the first period that
 * is. The lower bound of everything that viewer's page of the chat lists.
 */
export function threadReadableBirthSql(periods: SQL): SQL {
  return sql`COALESCE(
    (
      SELECT min(begins.opened_at) FROM ${periods} AS begins
      WHERE begins.thread_id = ${threads.id}
        AND begins.readable
        AND EXISTS (
          SELECT 1 FROM ${periods} AS opening
          WHERE opening.thread_id = ${threads.id}
            AND opening.position = 1
            AND NOT opening.readable
        )
    ),
    ${threads.createdAt}
  )`;
}

/**
 * True ⇔ the instant `at` of the chat `threadId` falls in a period the viewer
 * of `periods` ({@link staffThreadPeriodsSql}) can read — the row test of
 * everything a chat's page lists by time: a message, a proposal, a request.
 * `at` is the row's own stamp, the database clock's (`lockInterestPair`);
 * the half-open comparison is `inThreadTopicPeriodSql`'s, so a row stamped
 * with the instant the chat turned belongs to the NEW topic. The delivery
 * log puts it to the line a
 * notification of a message, an answer to agreed terms or a request is
 * about, on that line's stamp, and to the row's own instant only for a row
 * about a chat of another kind (`deliveryReadableSql`).
 */
export function threadInstantReadableSql(periods: SQL, threadId: SQLWrapper, at: SQLWrapper): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${periods} AS unreadable
    WHERE unreadable.thread_id = ${threadId}
      AND NOT unreadable.readable
      AND ${inThreadTopicPeriodSql("unreadable", at)}
  )`;
}

/**
 * True ⇔ the instant `at` of the `threads` row in scope may be counted to the
 * chat's CURRENT job on a face that answers about that job to whoever opened
 * it (the job's room, the board's count): it was not written while the chat
 * was on ANOTHER job that only its assignees see. Such a line is that job's —
 * the room of the job the chat turned to afterwards neither lists it nor
 * counts it, for anyone. The person-less reading of {@link
 * staffThreadPeriodsSql} names exactly the periods on assignee-only jobs.
 * Requires `threads` in scope.
 */
export function threadInstantOnCurrentJobSql(organizationId: string, at: SQLWrapper): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${staffThreadPeriodsSql({ personId: null }, organizationId)} AS elsewhere
    WHERE elsewhere.thread_id = ${threads.id}
      AND NOT elsewhere.readable
      AND elsewhere.job_id IS DISTINCT FROM ${threads.subjectRef}
      AND ${inThreadTopicPeriodSql("elsewhere", at)}
  )`;
}

/**
 * True ⇔ the `agreements` row in scope is a line of the page of its chat
 * that a reader with the period test `periodReadable` holds (ADR-0149): the
 * record was written, and its answer — once given — was given, in periods of
 * the chat that reader reads. The record is placed on its `created_at` and
 * the answer on its `answered_at`, with the half-open test the page places
 * every line by ({@link inThreadTopicPeriodSql}), over the reader's cut of
 * that chat ({@link threadPeriodsReadableSql}, which is
 * {@link staffThreadPeriodsSql} for a viewer) — the two instants
 * `latestAgreementForPair` reads the page's own record by. A record made
 * before any chat (a terms-only proposal not yet answered) has no period to
 * be hidden in and is TRUE. `periodReadable` answers for one period's job
 * (NULL where the period has none). Requires `agreements` in scope.
 */
function agreementLinesReadableSql(
  organizationId: string,
  periodReadable: (jobId: SQL) => SQL,
): SQL {
  const inPeriod = (at: SQLWrapper) => inThreadTopicPeriodSql("agreement_period", at);
  return sql`(
    ${agreements.threadId} IS NULL
    OR NOT EXISTS (
      SELECT 1
      FROM ${threadPeriodsReadableSql(organizationId, periodReadable, { threadIds: sql`${agreements.threadId}` })} AS agreement_period
      WHERE agreement_period.thread_id = ${agreements.threadId}
        AND NOT agreement_period.readable
        AND (
          ${inPeriod(agreements.createdAt)}
          OR (${agreements.answeredAt} IS NOT NULL AND ${inPeriod(agreements.answeredAt)})
        )
    )
  )`;
}

/**
 * True ⇔ the record of the `agreements` row in scope, and its answer, are
 * lines of this staff viewer's page of the record's chat — the chat leg of
 * the agreement seat's rule ({@link agreementRowSeatVisibleSql},
 * `readAgreementSeatAs` in `seat-staff.ts`). A period is the viewer's when
 * its job is one they can see, or it has none — {@link staffThreadPeriodsSql}'s
 * `readable`, put to the record's two instants. So the seat follows the page
 * of the chat, not the chat's topic at the read: terms agreed while the chat
 * was on an assignee-only job stay with that job's readers after the chat
 * turns to a job everyone sees, and terms agreed where everyone reads stay
 * everyone's after it turns to such a job. Requires `agreements` in scope.
 */
export function agreementOnChatPageSql(
  viewer: { personId: string | null },
  organizationId: string,
): SQL {
  return agreementLinesReadableSql(organizationId, (jobId) =>
    jobRefVisibilitySql(viewer, { organizationId: sql`${organizationId}`, jobId }),
  );
}

/**
 * True ⇔ this staff viewer reads at least one period of the chat of the
 * `agreements` row in scope ({@link threadReadableSql}) — the chat exists
 * for them, and a seat that exists for them may name it. A record made
 * before any chat has no chat to withhold and is TRUE. The agreement seat
 * reads it to decide whether to hand over the record's chat
 * (`readAgreementSeatAs` in `seat-staff.ts`), never whether the seat
 * exists: that is {@link agreementOnChatPageSql}'s. Requires `agreements`
 * in scope.
 */
export function agreementChatVisibleSql(
  viewer: { personId: string | null },
  organizationId: string,
): SQL {
  return sql`(
    ${agreements.threadId} IS NULL
    OR EXISTS (
      SELECT 1 FROM ${threads}
      WHERE ${threads.id} = ${agreements.threadId}
        AND ${threads.organizationId} = ${organizationId}
        AND ${threadReadableSql(
          viewer,
          organizationId,
          staffThreadPeriodsSql(viewer, organizationId, { threadIds: sql`${agreements.threadId}` }),
        )}
    )
  )`;
}

/**
 * True ⇔ the person `person` is on the staff of the `agreements` row in
 * scope — `agreementStaffAddressees` (`seat-staff.ts`), `owner` ∪
 * `interviewer`, said where a list read's `WHERE` can hold it. The staff is
 * read over the period the answer was given in — the period whose topic is
 * the record itself, as `threadLinePeriod` finds it — so it is the staff of
 * the job the chat was on when the terms were agreed, whatever the chat
 * turned to afterwards. Full staff of the organization, and one of:
 *
 * - the record's recorder;
 * - an interviewer of that period's job ({@link threadPeriodJobsSql}'s
 *   `job_id`: the job the chat had as a topic most recently before it);
 * - while the recorder is no longer full staff: the chat's assignee, as
 *   `threadAssigneesByThread` resolves one for that period, or — with no
 *   such assignee — an owner of that job.
 *
 * A record no period holds (a record not answered with proceed) has the
 * recorder alone. Every table it reads is aliased or read in its own
 * subquery, so `person` may be a column of the caller's row. Requires
 * `agreements` in scope.
 */
export function agreementSeatStaffSql(organizationId: string, person: SQL): SQL {
  const assigned = (role: "owner" | "interviewer") => sql`EXISTS (
    SELECT 1 FROM ${jobStaffAssignments} AS seat_assignment
    WHERE seat_assignment.organization_id = ${organizationId}
      AND seat_assignment.job_id = seat_period.job_id
      AND seat_assignment.role = ${role}
      AND seat_assignment.person_id = ${person}
  )`;
  const chatAssignee = (extra: SQL) => sql`EXISTS (
    SELECT 1
    FROM ${threadWorkstates} AS seat_workstate
    JOIN ${persons} AS seat_assignee
      ON seat_assignee.id = seat_workstate.assignee_person_id
    JOIN ${orgMemberships} AS seat_assignee_member
      ON seat_assignee_member.person_id = seat_assignee.id
      AND seat_assignee_member.organization_id = ${organizationId}
      AND seat_assignee_member.role <> 'evaluator'
    WHERE seat_workstate.thread_id = ${agreements.threadId}
      AND seat_workstate.organization_id = ${organizationId}
      AND ${jobRefRecipientSql({
        organizationId: sql`${organizationId}`,
        jobId: sql`seat_period.job_id`,
        recipientToken: sql`seat_assignee.subject_token`,
      })}
      AND ${extra}
  )`;
  return sql`(
    EXISTS (
      SELECT 1 FROM ${orgMemberships} AS seat_member
      WHERE seat_member.organization_id = ${organizationId}
        AND seat_member.person_id = ${person}
        AND seat_member.role <> 'evaluator'
    )
    AND (
      ${agreements.recordedByPersonId} = ${person}
      OR EXISTS (
        SELECT 1 FROM (
          SELECT answer_period.job_id
          FROM ${threadPeriodJobsSql(organizationId, { threadIds: sql`${agreements.threadId}` })} AS answer_period
          WHERE answer_period.thread_id = ${agreements.threadId}
            AND answer_period.kind = 'agreement'
            AND answer_period.ref = ${agreements.id}
          ORDER BY answer_period.position
          LIMIT 1
        ) AS seat_period
        WHERE ${assigned("interviewer")}
          OR (
            NOT EXISTS (
              SELECT 1 FROM ${orgMemberships} AS seat_recorder
              WHERE seat_recorder.organization_id = ${organizationId}
                AND seat_recorder.person_id = ${agreements.recordedByPersonId}
                AND seat_recorder.role <> 'evaluator'
            )
            AND (
              ${chatAssignee(sql`seat_workstate.assignee_person_id = ${person}`)}
              OR (NOT ${chatAssignee(sql`TRUE`)} AND ${assigned("owner")})
            )
          )
      )
    )
  )`;
}

/**
 * True ⇔ the seat on the `agreements` row in scope exists for this staff
 * viewer (ADR-0149, ADR-0229) — `readAgreementSeatAs` (`seat-staff.ts`) answered
 * in SQL, of a row the caller's own read already holds: whoever holds the
 * record and its answer on their page of its chat
 * ({@link agreementOnChatPageSql}), and whoever is on the seat's staff. A
 * viewer bound to no person is on nobody's staff. It answers as the keyed
 * read does; {@link agreementSeatVisibleSql} is this expression put to a
 * record named by id. Requires `agreements` in scope.
 */
export function agreementRowSeatVisibleSql(
  viewer: { personId: string | null },
  organizationId: string,
): SQL {
  const staff =
    viewer.personId === null
      ? sql`FALSE`
      : agreementSeatStaffSql(organizationId, sql`${viewer.personId}::uuid`);
  return sql`(${agreementOnChatPageSql(viewer, organizationId)} OR ${staff})`;
}

/**
 * True ⇔ the seat on the agreed terms `agreementId` exists for this staff
 * viewer — {@link agreementRowSeatVisibleSql} in the form a list read
 * composes into its `WHERE`, ahead of its keyset, its `DISTINCT ON` and its
 * `LIMIT`. An unknown agreement is nobody's. `agreementId` must not be a
 * column of an `agreements` row in the caller's scope — the fragment reads
 * the table under its own name.
 */
export function agreementSeatVisibleSql(
  viewer: { personId: string | null },
  organizationId: string,
  agreementId: SQL,
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${agreements}
    WHERE ${agreements.id} = ${agreementId}
      AND ${agreements.organizationId} = ${organizationId}
      AND ${agreementRowSeatVisibleSql(viewer, organizationId)}
  )`;
}

/**
 * True ⇔ a record kept on a seat (ADR-0229) exists for this staff viewer:
 * a record on a job's seat when the job is one they can see
 * ({@link jobRefVisibilitySql}), a record on the agreed terms when that seat
 * exists for them ({@link agreementSeatVisibleSql}). The ONE expression the
 * staff reads of a seat's records compose — an evaluation, a decline, a
 * recorded decision, a count — so a record follows its seat and no read
 * restates either rule. `jobId` / `agreementId` are the row's own seat pair,
 * exactly one of them set.
 */
export function seatRecordVisibleSql(
  viewer: { personId: string | null },
  organizationId: string,
  seat: { jobId: SQL; agreementId: SQL },
): SQL {
  return sql`(
    ${jobRefVisibilitySql(viewer, { organizationId: sql`${organizationId}`, jobId: seat.jobId })}
    AND (
      ${seat.agreementId} IS NULL
      OR ${agreementSeatVisibleSql(viewer, organizationId, seat.agreementId)}
    )
  )`;
}

/**
 * {@link agreementSeatVisibleSql} on the RECIPIENT axis: true ⇔ the seat on
 * the agreed terms `agreementId` exists for the person `recipientPersonId`,
 * whose `persons.subject_token` is `recipientToken` — the pair of
 * {@link jobAssigneeRecipientSql} for a fire point whose subject is such a
 * seat. The chat leg is the record and its answer put to the recipient's
 * periods of the chat — {@link jobRefRecipientSql} over each period's job,
 * the mirror of the viewer's {@link agreementOnChatPageSql}; the staff leg is
 * the same fragment the viewer form composes.
 */
export function agreementSeatRecipientSql(axes: {
  organizationId: string;
  agreementId: SQL;
  recipientPersonId: SQL;
  recipientToken: SQL;
}): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${agreements}
    WHERE ${agreements.id} = ${axes.agreementId}
      AND ${agreements.organizationId} = ${axes.organizationId}
      AND (
        ${agreementLinesReadableSql(axes.organizationId, (jobId) =>
          jobRefRecipientSql({
            organizationId: sql`${axes.organizationId}`,
            jobId,
            recipientToken: axes.recipientToken,
          }),
        )}
        OR ${agreementSeatStaffSql(axes.organizationId, axes.recipientPersonId)}
      )
  )`;
}

/**
 * The staff member who ROUTES — and may speak in — a chat that never had a
 * job topic: the person who recorded the agreement the chat is about NOW
 * (`threads.subject_ref`), while they are still full staff of the
 * organization — a chat born from a terms-only proposal, whose
 * company side would otherwise go dark until somebody assigns it. NULL
 * everywhere else, and deliberately so:
 *
 * - a chat WITH a routing job ({@link threadRoutingJobSql}) keeps routing on
 *   that job even when the job has no owner — this leg never re-routes a
 *   chat that ever was about a job;
 * - a recorder who left the organization or became an `evaluator` resolves
 *   NULL (unroutable, like an evaluator assignee or an ownerless job — the
 *   failure direction is closed, never a fan-out to the organization);
 * - a topicless chat has no agreement to read.
 *
 * It reads `agreements` and `org_memberships` only — there is no job to put
 * the ADR-0149 predicate to. The assignee leg is NOT in here: every routing
 * reader checks the assignee first, exactly as they do around the routing
 * job. One fragment for the reply arm's routing, its displayed addressee
 * and the company's voice ({@link threadEmployerVoiceSql}), so /messages,
 * /org/decisions and the reply box cannot disagree; the notification of a
 * line of the chat reads the same rule over the line's period instead.
 * Requires `threads` in scope.
 */
export function threadRoutingRecorderSql(): SQL {
  return sql`CASE
    WHEN ${threads.subjectKind} = 'agreement' AND ${threadRoutingJobSql()} IS NULL THEN (
      SELECT ${agreements.recordedByPersonId}
      FROM ${agreements}
      JOIN ${orgMemberships}
        ON ${orgMemberships.organizationId} = ${agreements.organizationId}
        AND ${orgMemberships.personId} = ${agreements.recordedByPersonId}
        AND ${orgMemberships.role} <> 'evaluator'
      WHERE ${agreements.id} = ${threads.subjectRef}
        AND ${agreements.organizationId} = ${threads.organizationId}
    )
  END`;
}

/**
 * Who may speak AS THE COMPANY in the `threads` row in scope (ADR-0069) — the ONE predicate
 * the message writer
 * (`postMessageCore`), the agreement recorder (`recordAgreement`) and the
 * thread detail's `viewerCanReply` compose, so the reply box, the seam and
 * the MCP tool cannot disagree. True ⇔ the viewer is an active `admin` or
 * `member` of the thread's organization (an `evaluator` is nobody here) AND
 *
 * - the chat HAS a routing job ({@link threadRoutingJobSql}): the viewer
 *   holds a `job_staff_assignments` row on it (owner and interviewer equal),
 *   OR the viewer is an `admin` AND that job is visible to them under
 *   {@link jobStaffVisibilitySql} — a normal job always is; an
 *   `assignee_only` job only once every assignee has left (the escheat arm).
 *   No new judgement: the admin's voice is exactly the admin's sight.
 * - the chat has NO routing job (an agreed-terms chat that never had a job
 *   topic): the viewer is the agreement's full-staff recorder
 *   ({@link threadRoutingRecorderSql}) OR an `admin`.
 *
 * The `thread_participants` employer row — the staff member seated at the
 * mutual instant (ADR-0142) — is a RECORD of how the chat opened and takes no
 * part here: staffing the job (`saveJobPeople`, the one sharing verb of
 * ADR-0149) is what gives and takes the voice, so a handover, a second
 * interviewer or a departure needs no seat to be moved. `personId: null` (an
 * unbound service credential) is nobody: FALSE. Requires `threads` in
 * scope; the organization axis is the row's own `threads.organization_id`.
 * Always a boolean, never SQL NULL: a chat with no routing job whose recorder
 * resolves NULL (a subject-less or person-subject thread, a recorder who left
 * or became an evaluator) would otherwise yield `NULL = $viewer` → NULL for a
 * non-admin, and the detail's `viewerCanReply: boolean` must stay a boolean.
 */
export function threadEmployerVoiceSql(viewer: { personId: string | null }): SQL {
  if (viewer.personId === null) {
    return sql`FALSE`;
  }
  const membership = (extra: SQL) => sql`EXISTS (
    SELECT 1 FROM ${orgMemberships}
    WHERE ${orgMemberships.organizationId} = ${threads.organizationId}
      AND ${orgMemberships.personId} = ${viewer.personId}
      AND ${extra}
  )`;
  return sql`COALESCE((
    ${membership(sql`${orgMemberships.role} <> 'evaluator'`)}
    AND CASE
      WHEN ${threadRoutingJobSql()} IS NOT NULL THEN (
        EXISTS (
          SELECT 1 FROM ${jobStaffAssignments}
          WHERE ${jobStaffAssignments.organizationId} = ${threads.organizationId}
            AND ${jobStaffAssignments.jobId} = ${threadRoutingJobSql()}
            AND ${jobStaffAssignments.personId} = ${viewer.personId}
        )
        OR (
          ${membership(sql`${orgMemberships.role} = 'admin'`)}
          AND EXISTS (
            SELECT 1 FROM ${jobs}
            WHERE ${jobs.id} = ${threadRoutingJobSql()}
              AND ${jobs.organizationId} = ${threads.organizationId}
              AND ${jobStaffVisibilitySql(viewer)}
          )
        )
      )
      ELSE (
        ${threadRoutingRecorderSql()} = ${viewer.personId}
        OR ${membership(sql`${orgMemberships.role} = 'admin'`)}
      )
    END
  ), FALSE)`;
}

/**
 * The notification fan-out intersection: true ⇔ the recipient
 * token (`persons.subject_token`) belongs to one of the job's assignees who
 * is still an active member — both roles equal. The full-staff fire points
 * (`material_request_resolved`'s declaration arm) AND this into their query
 * ONLY when the subject job is `assignee_only` (normal jobs keep the
 * org-wide audience byte-identically); an empty intersection means no human
 * delivery. Deliveries are per-recipient across ALL channels, and a job's
 * endpoint, which every reader of the job reads, carries a row only when the
 * delivery log serves it to all of them
 * (`notificationDeliveryServedToEveryJobReader`, ADR-0149).
 */
export function jobAssigneeRecipientSql(axes: {
  organizationId: SQL;
  jobId: SQL;
  recipientToken: SQL;
}): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM ${jobStaffAssignments}
    JOIN ${orgMemberships}
      ON ${orgMemberships.organizationId} = ${jobStaffAssignments.organizationId}
      AND ${orgMemberships.personId} = ${jobStaffAssignments.personId}
    JOIN ${persons} AS recipient_person
      ON recipient_person.id = ${jobStaffAssignments.personId}
    WHERE ${jobStaffAssignments.jobId} = ${axes.jobId}
      AND ${jobStaffAssignments.organizationId} = ${axes.organizationId}
      AND recipient_person.subject_token = ${axes.recipientToken}
  )`;
}

/**
 * {@link jobAssigneeRecipientSql} conditioned on the flag and phrased over a
 * job REFERENCE: true ⇔ no assignee-only job sits at this ref that excludes
 * this recipient. The recipient-axis twin of {@link jobRefVisibilitySql}, and
 * used the same way — a NULL ref, a sentinel ref, and an ordinary job all
 * pass untouched, so a flag-off audience stays byte-identical.
 *
 * The `material_request_resolved` fire point branches on the flag in JS
 * because it has already loaded the job row. A per-ROW correlation cannot: the reply
 * fan-out resolves one recipient per thread, so the flag has to be read in
 * SQL beside the intersection. Same rule, expressed where the row is.
 *
 * It carries the ESCHEAT arm too, so this is the exact mirror of
 * {@link jobStaffVisibilitySql} rather than a second, narrower rule. The
 * JS fire point omits escheat: with no assignee left its intersection is empty. A reply's
 * audience IS the thread's assignee, and the queue's routing predicate
 * ({@link jobRefVisibilitySql}, escheat included) already decides whether
 * that row is the viewer's turn. Two predicates disagreeing on one viewer
 * class is exactly how a badge starts counting rows its page then drops —
 * the drift `decision-queue.ts` declares structurally impossible.
 */
export function jobRefRecipientSql(axes: {
  organizationId: SQL;
  jobId: SQL;
  recipientToken: SQL;
}): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${jobs}
    WHERE ${jobs.id} = ${axes.jobId}
      AND ${jobs.organizationId} = ${axes.organizationId}
      AND ${jobs.assigneeOnly}
      AND NOT ${jobAssigneeRecipientSql(axes)}
      AND NOT ${escheatRecipientSql(axes)}
  )`;
}

/**
 * The escheat arm on the RECIPIENT axis: the token belongs to an active
 * `admin` member AND the job has no active-member assignee left. Requires
 * `jobs` in scope — it is, inside {@link jobRefRecipientSql}'s subquery, and
 * it shares {@link activeAssigneeExistsSql} with the viewer-axis arm so the
 * two cannot drift.
 */
function escheatRecipientSql(axes: { organizationId: SQL; recipientToken: SQL }): SQL {
  return sql`(
    EXISTS (
      SELECT 1
      FROM ${orgMemberships}
      JOIN ${persons} AS escheat_person
        ON escheat_person.id = ${orgMemberships.personId}
      WHERE ${orgMemberships.organizationId} = ${axes.organizationId}
        AND ${orgMemberships.role} = 'admin'
        AND escheat_person.subject_token = ${axes.recipientToken}
    )
    AND NOT ${activeAssigneeExistsSql()}
  )`;
}
