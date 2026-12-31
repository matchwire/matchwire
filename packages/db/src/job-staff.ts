import {
  type DisclosureContext,
  type JobPeople,
  type JobStaffPerson,
  type JobStaffRole,
  jobPeopleSchema,
  type SaveJobPeopleInput,
  saveJobPeopleInputSchema,
} from "@matchwire/schema";
import { and, asc, eq, inArray, notExists } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobStaffVisibilitySql } from "./job-visibility";
import { jobs, jobStaffAssignments, orgMemberships, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Job-staff choke points are the one read/write path for per-job owners and interviewers,
 * stored as one `(person, role)` row in `job_staff_assignments`.
 * The decision queue, interviewer slot matching, the job-room/brief UI, and employer MCP all
 * call these; nothing else touches the table (CHOKE_WRITE_PROTECTION, ADR-0101).
 *
 * Conventions enforced here:
 * - Every write `saveJobPeopleInputSchema.parse`s its input BEFORE touching the DB (ADR-0065; reject = no write,
 *   the ZodError propagates).
 * - Every access runs inside ONE `withTransaction` transaction with an explicit organization predicate. The two
 *   seats that the posting choke calls (`seatCreatedJobOwner`, `seatOwnerOnUnstaffedJob`) run inside that
 *   choke's transaction, so the job and its owner commit or roll back together.
 * - Every refusal is typed and writes NOTHING. An invisible job (nonexistent, cross-organization, garbage id,
 *   assignee-only-invisible to the acting person) is ONE
 *   indistinguishable `job_not_found`; an unknown person (cross-organization, nonexistent) is ONE indistinguishable
 *   `not_org_member` — no existence oracles.
 * - The table is a routing hint, never a decision permission. ONE deliberate exception (ADR-0149): assignment IS
 *   the staff-side VISIBILITY axis — `jobStaffVisibilitySql` derives from these rows, and `saveJobPeople` is the
 *   one sharing verb for an `assignee_only` job (adding someone to the staff is what discloses it). Decision
 *   routing, org scoping, and the disclosure gate stay unbranched by assignment.
 * - No reindex pairing: assignments are not a chunks projection target — they must never influence candidate
 *   search.
 */

export type JobStaffRefusalReason = "job_not_found" | "not_org_member" | "not_full_staff";

/** Typed refusal — zero writes. `job_not_found` / `not_org_member` are ONE indistinguishable answer per axis (no existence oracle). */
export class JobStaffRefusedError extends Error {
  override name = "JobStaffRefusedError";
  constructor(
    readonly reason: JobStaffRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const EMPTY_JOB_PEOPLE: JobPeople = { owners: [], interviewers: [] };

async function requireVisibleJob(
  tx: Transaction,
  context: DisclosureContext,
  actor: { personId: string | null },
  jobId: string,
): Promise<void> {
  if (UUID_PATTERN.test(jobId) && (actor.personId === null || UUID_PATTERN.test(actor.personId))) {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.organizationId, context.organizationId),
          // The actor's own staff visibility (ADR-0149): an assignee-only job
          // an actor cannot see cannot have its staff reassigned by them — an
          // escheat-visible admin passes (re-assigning IS the recovery path).
          jobStaffVisibilitySql(actor),
        ),
      )
      .limit(1);
    if (job !== undefined) {
      return;
    }
  }
  throw new JobStaffRefusedError("job_not_found", "no such job in this organization");
}

/**
 * Read the job's staff assignments, persons-joined so callers get display
 * names (UI/read-model ready), membership-joined so only CURRENT members
 * appear: seat removal deliberately keeps assignment rows (ADR-0149 — they
 * are routing hints, and a re-granted seat gets them back intact), so the
 * ghost of a removed member is filtered here, at read time. The
 * zero-assignment shape `{ owners: [], interviewers: [] }` is also what an
 * invisible job (nonexistent, cross-organization, garbage id) returns — a
 * read needs no existence oracle (the `getJobBrief` stance). Arrays are
 * ordered by person name ascending with person id as the tiebreaker; no
 * stored position exists.
 */
export async function getJobPeople(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<JobPeople> {
  if (!UUID_PATTERN.test(jobId)) {
    return EMPTY_JOB_PEOPLE;
  }
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        role: jobStaffAssignments.role,
        personId: persons.id,
        name: persons.name,
      })
      .from(jobStaffAssignments)
      .innerJoin(persons, eq(persons.id, jobStaffAssignments.personId))
      .innerJoin(
        orgMemberships,
        and(
          eq(orgMemberships.organizationId, jobStaffAssignments.organizationId),
          eq(orgMemberships.personId, jobStaffAssignments.personId),
        ),
      )
      .where(
        and(
          eq(jobStaffAssignments.jobId, jobId),
          eq(jobStaffAssignments.organizationId, context.organizationId),
        ),
      )
      .orderBy(asc(persons.name), asc(persons.id));
    const owners: JobStaffPerson[] = [];
    const interviewers: JobStaffPerson[] = [];
    for (const row of rows) {
      const person = { personId: row.personId, name: row.name };
      if (row.role === "owner") {
        owners.push(person);
      } else {
        interviewers.push(person);
      }
    }
    return jobPeopleSchema.parse({ owners, interviewers });
  });
}

/**
 * Replace the job's whole staff assignment set — latest wins, one transaction (the `saveJobBrief` replacement
 * stance, DELETE + INSERT because the set shrinks too). The acting identity (`actorPersonId` — a web session's
 * person, or an MCP credential's bound person, `null` for an unbound key) scopes the job lookup with the
 * actor's own staff visibility (ADR-0149): this verb is the ONE way an `assignee_only` job is shared, so only
 * someone who can see the job (assignee, or escheat-visible admin) can reshape its staff. Every check runs
 * BEFORE the first write, so every refusal is zero-write:
 *
 * - `job_not_found` — invisible job (no existence oracle; assignee-only-invisible included).
 * - `not_org_member` — some person is not on this organization's team (cross-organization and nonexistent person IDs are the
 *   same refusal).
 * - `not_full_staff` — an `evaluator` listed as owner/interviewer: decision recipients stay closed over full
 *   staff through the `requireFullStaff` data-layer mirror.
 */
export async function saveJobPeople(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string; people: SaveJobPeopleInput; actorPersonId: string | null },
): Promise<void> {
  const people = saveJobPeopleInputSchema.parse(input.people);
  await withTransaction(db, async (tx) => {
    await requireVisibleJob(tx, context, { personId: input.actorPersonId }, input.jobId);
    await replaceJobPeople(tx, context, input.jobId, people);
  });
}

/**
 * Seat one person as the only owner of a job that the caller's transaction just created. The job is the
 * caller's own uncommitted row, so no visibility check applies. The person passes the same checks as in
 * {@link saveJobPeople}: `not_org_member` and `not_full_staff` throw, and the caller's transaction rolls
 * back with the job.
 */
export async function seatCreatedJobOwner(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; personId: string },
): Promise<void> {
  const people = saveJobPeopleInputSchema.parse({ owners: [input.personId], interviewers: [] });
  await replaceJobPeople(tx, context, input.jobId, people);
}

/**
 * Seat one person as owner of a job that has nobody, inside the caller's transaction. It writes only when
 * all three hold: the job has no assignment row at all, the job is not kept to its assignees (seating there
 * would disclose the job), and the person is an `admin` or `member` of the organization. Otherwise it writes
 * nothing. It never throws a refusal, so the caller's own write stands either way. Returns whether it wrote.
 */
export async function seatOwnerOnUnstaffedJob(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; personId: string },
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.jobId) || !UUID_PATTERN.test(input.personId)) return false;
  // The caller holds the job's row lock, so the job's flag cannot move under this read. Its assignments can.
  const [open] = await tx
    .select({ jobId: jobs.id })
    .from(jobs)
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.organizationId, jobs.organizationId),
        eq(orgMemberships.personId, input.personId),
        inArray(orgMemberships.role, ["admin", "member"]),
      ),
    )
    .where(
      and(
        eq(jobs.id, input.jobId),
        eq(jobs.organizationId, context.organizationId),
        eq(jobs.assigneeOnly, false),
        notExists(
          tx
            .select({ id: jobStaffAssignments.id })
            .from(jobStaffAssignments)
            .where(eq(jobStaffAssignments.jobId, jobs.id)),
        ),
      ),
    )
    .limit(1);
  if (open === undefined) return false;
  // `saveJobPeople` takes no lock on the job, so it can write this same row between the read above and this
  // insert. The publication must not fail on that: the row the form saved stands.
  await tx
    .insert(jobStaffAssignments)
    .values({
      organizationId: context.organizationId,
      jobId: input.jobId,
      personId: input.personId,
      role: "owner",
    })
    .onConflictDoNothing();
  return true;
}

/**
 * The one whole-set write of a job's assignments, inside the caller's transaction: check every person, then
 * DELETE + INSERT. Every check runs before the first write.
 */
async function replaceJobPeople(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  people: ReturnType<typeof saveJobPeopleInputSchema.parse>,
): Promise<void> {
  const everyone = [...new Set([...people.owners, ...people.interviewers])];
  const members = await tx
    .select({
      personId: orgMemberships.personId,
      role: orgMemberships.role,
    })
    .from(orgMemberships)
    .where(
      and(
        eq(orgMemberships.organizationId, context.organizationId),
        inArray(orgMemberships.personId, everyone),
      ),
    );
  const memberById = new Map(members.map((member) => [member.personId, member]));
  if (everyone.some((personId) => !memberById.has(personId))) {
    throw new JobStaffRefusedError("not_org_member", "every assignee must be on this team");
  }

  for (const personId of everyone) {
    if (memberById.get(personId)?.role === "evaluator") {
      throw new JobStaffRefusedError(
        "not_full_staff",
        "owners and interviewers must be full staff",
      );
    }
  }

  await tx
    .delete(jobStaffAssignments)
    .where(
      and(
        eq(jobStaffAssignments.jobId, jobId),
        eq(jobStaffAssignments.organizationId, context.organizationId),
      ),
    );
  const rows: { role: JobStaffRole; personId: string }[] = [
    ...people.owners.map((personId) => ({ role: "owner" as const, personId })),
    ...people.interviewers.map((personId) => ({ role: "interviewer" as const, personId })),
  ];
  await tx.insert(jobStaffAssignments).values(
    rows.map((row) => ({
      organizationId: context.organizationId,
      jobId,
      personId: row.personId,
      role: row.role,
    })),
  );
}
