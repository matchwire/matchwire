import { and, eq, exists, inArray, or, type SQL, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobStaffVisibilitySql } from "./job-visibility";
import { impressions, interests, jobs, matchCards, persons } from "./schema";
import type { AnyDb, Transaction } from "./transaction";

/**
 * Whether a person has SURFACED to an organization — the one definition of
 * "the organization already met this person" (product canon §6: an
 * organization learns of a candidate only through a match to its own job or
 * the candidate's own interest). True when the person exists and at least
 * one of three records stands:
 *
 * - a `match_cards` row of this organization for the person (answered,
 *   passed or released alike — the engine drew the pair);
 * - an `impressions` row of this organization showing the person
 *   (`item_kind = 'person'`, `item_ref` = the person's `subject_token`)
 *   with `context.jobId` naming one of this organization's jobs (the
 *   exposure arm of ADR-0143);
 * - the person's own `person_to_job` × `interested` row in `interests` on one
 *   of this organization's jobs (withdrawn later or not).
 *
 * None of the three has a deleting writer, so once true the answer stays
 * true. Every other record an organization holds on a person (a proposal, a
 * thread, a candidacy, an evaluation request, a pool membership) is written
 * only after one of these three, so it is not counted — a pool membership
 * counting itself would let an add justify the next add. A `saved` or
 * `dismissed` interest never reaches the organization, and an exposure that
 * stamps no job (a pool or browse read) is not a match; neither counts. This
 * read is per organization, not per staff member: the pool it gates is the
 * organization's shared shelf. A garbage or unknown id is `false`, the same
 * answer as a person who never surfaced, so callers refuse both with one
 * `person_not_found` and expose no existence oracle.
 */
export async function isPersonSurfacedToOrganization(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  personId: string,
): Promise<boolean> {
  return (await surfacedThrough(db, context, [personId], undefined)).has(personId.toLowerCase());
}

/**
 * Whether a person has surfaced to the organization through a job THIS staff
 * member can see — the same three records as
 * {@link isPersonSurfacedToOrganization}, each counted only when the job it
 * names passes `jobStaffVisibilitySql` for the viewer (ADR-0149): a job that
 * is not assignee-only counts for everyone, an assignee-only job for its
 * current assignees, and for the organization's admins once no assignee is
 * left. One record more counts here: the organization's proposal of a job
 * the viewer can see (`job_to_person` × `offered`, standing or answered since,
 * like the other arms), because a proposal of a
 * job everyone sees is that job's fact, read on the person's page by every
 * staff member who sees the job, whatever job first brought the person in
 * (ADR-0149). A proposal follows a formed pair (ADR-0143), so the
 * organization-level read already answers true for it and does not count it.
 * The candidate room and the evaluation entrances (the evaluation's save and
 * read, and the evaluation request's candidates) gate on this read, so a
 * person met only on a job the viewer cannot see reads exactly like a person
 * who does not exist, and adding such a job never changes what the viewer is
 * answered. A viewer with no person (a service key bound to nobody) sees the
 * jobs that are not assignee-only, as `jobStaffVisibilitySql` reads it. A
 * garbage or unknown id is `false`.
 */
export async function isPersonSurfacedToStaff(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  viewer: { personId: string | null },
  personId: string,
): Promise<boolean> {
  return (await surfacedPersonIdsToStaff(db, context, viewer, [personId])).has(
    personId.toLowerCase(),
  );
}

/**
 * {@link isPersonSurfacedToStaff} over many ids in one query: the ids among
 * `personIds` that read true, as the query returns them (lower-case). Garbage
 * and unknown ids are simply absent, so a caller that needs every id names
 * them in lower case and compares the sizes.
 */
export async function surfacedPersonIdsToStaff(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  viewer: { personId: string | null },
  personIds: readonly string[],
): Promise<Set<string>> {
  return surfacedThrough(db, context, personIds, jobStaffVisibilitySql(viewer));
}

/**
 * The one query both reads share. `jobVisible`, when given, is a condition on
 * the `jobs` row each arm names and adds the proposal arm; without it the
 * match-card arm reads no job at all and no proposal is read, so the
 * organization-level answer stays the query it always was.
 */
async function surfacedThrough(
  db: AnyDb | Transaction,
  context: { organizationId: string },
  personIds: readonly string[],
  jobVisible: SQL | undefined,
): Promise<Set<string>> {
  const ids = personIds.filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return new Set();
  const matchedBase = db.select({ one: sql`1` }).from(matchCards);
  const matched = (
    jobVisible === undefined
      ? matchedBase
      : matchedBase.innerJoin(jobs, and(eq(jobs.id, matchCards.jobId), jobVisible))
  ).where(
    and(eq(matchCards.organizationId, context.organizationId), eq(matchCards.personId, persons.id)),
  );
  const exposed = db
    .select({ one: sql`1` })
    .from(impressions)
    .innerJoin(
      jobs,
      and(
        eq(jobs.organizationId, context.organizationId),
        sql`${jobs.id}::text = ${impressions.context} ->> 'jobId'`,
        jobVisible,
      ),
    )
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.itemKind, "person"),
        eq(impressions.itemRef, persons.subjectToken),
      ),
    );
  const interested = db
    .select({ one: sql`1` })
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, context.organizationId),
        eq(interests.personToken, persons.subjectToken),
        eq(interests.direction, "person_to_job"),
        eq(interests.kind, "interested"),
        exists(
          db
            .select({ one: sql`1` })
            .from(jobs)
            .where(
              and(
                eq(jobs.organizationId, context.organizationId),
                eq(jobs.id, interests.jobId),
                jobVisible,
              ),
            ),
        ),
      ),
    );
  const arms = [exists(matched), exists(exposed), exists(interested)];
  if (jobVisible !== undefined) {
    arms.push(
      exists(
        db
          .select({ one: sql`1` })
          .from(interests)
          .innerJoin(
            jobs,
            and(
              eq(jobs.organizationId, context.organizationId),
              eq(jobs.id, interests.jobId),
              jobVisible,
            ),
          )
          .where(
            and(
              eq(interests.organizationId, context.organizationId),
              eq(interests.personToken, persons.subjectToken),
              eq(interests.direction, "job_to_person"),
              eq(interests.kind, "offered"),
            ),
          ),
      ),
    );
  }
  const rows = await db
    .select({ id: persons.id })
    .from(persons)
    .where(and(inArray(persons.id, ids), or(...arms)));
  return new Set(rows.map((row) => row.id));
}
