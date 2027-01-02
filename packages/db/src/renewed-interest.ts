import { ACTIVE_CANDIDACY_STATES, type CandidacyState } from "@matchwire/schema";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { candidacies, matchOutcomes, persons, requisitions } from "./schema";
import type { AnyDb, Transaction } from "./transaction";

/** A selection on a job that the person withdrew from, and the interest they showed again after it. */
export interface WithdrawnSelection {
  personId: string;
  jobId: string;
  withdrawnAt: Date;
  /** When the person showed interest again after the withdrawal; null while they have not. */
  renewedAt: Date | null;
}

/**
 * The jobs on which a selection with these persons stands withdrawn: no record
 * on the job runs and the newest one is `withdrawn`. One row per person and job.
 *
 * `renewedAt` is the instant of the `mutual_interest` outcome later than that
 * withdrawal. While it is set, the job reads as any job with mutual interest
 * and no selection record. A later `interested` row without an outcome is not a
 * renewal here: it opened no chat and told nobody. The company may still
 * propose an interview on such a row (`interestRenewedAfter`).
 *
 * This is the one reading for the interest writer, the sharing clock, the
 * person's engagement lists, page and suggestions, the company's chat list and
 * band, and the job page. Reads of the selection records themselves, such as
 * the company's pipeline, keep the withdrawn one.
 */
export async function listWithdrawnSelections(
  db: AnyDb | Transaction,
  input: { personIds: readonly string[]; jobIds?: readonly string[] },
): Promise<WithdrawnSelection[]> {
  if (input.personIds.length === 0 || input.jobIds?.length === 0) return [];
  const records = await db
    .select({
      organizationId: candidacies.organizationId,
      personId: candidacies.personId,
      personToken: persons.subjectToken,
      jobId: requisitions.jobId,
      state: candidacies.state,
      stateChangedAt: candidacies.stateChangedAt,
    })
    .from(candidacies)
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.id, candidacies.requisitionId),
        eq(requisitions.organizationId, candidacies.organizationId),
      ),
    )
    .innerJoin(persons, eq(persons.id, candidacies.personId))
    .where(
      and(
        inArray(candidacies.personId, [...input.personIds]),
        input.jobIds === undefined
          ? isNotNull(requisitions.jobId)
          : inArray(requisitions.jobId, [...input.jobIds]),
      ),
    )
    .orderBy(desc(candidacies.stateChangedAt), desc(candidacies.id));

  const running = new Set<string>();
  const newest = new Map<string, { jobId: string; record: (typeof records)[number] }>();
  for (const record of records) {
    if (record.jobId === null) continue;
    const key = pairKey(record.personToken, record.jobId);
    if (!newest.has(key)) newest.set(key, { jobId: record.jobId, record });
    if ((ACTIVE_CANDIDACY_STATES as readonly CandidacyState[]).includes(record.state)) {
      running.add(key);
    }
  }
  const withdrawn = [...newest].filter(
    ([key, { record }]) => record.state === "withdrawn" && !running.has(key),
  );
  if (withdrawn.length === 0) return [];

  const outcomes = await db
    .select({
      personToken: matchOutcomes.personToken,
      jobId: matchOutcomes.jobId,
      at: sql<Date>`max(${matchOutcomes.occurredAt})`.mapWith((value) => new Date(value)),
    })
    .from(matchOutcomes)
    .where(
      and(
        inArray(matchOutcomes.organizationId, [
          ...new Set(withdrawn.map(([, { record }]) => record.organizationId)),
        ]),
        eq(matchOutcomes.kind, "mutual_interest"),
        inArray(matchOutcomes.personToken, [
          ...new Set(withdrawn.map(([, { record }]) => record.personToken)),
        ]),
        inArray(matchOutcomes.jobId, [...new Set(withdrawn.map(([, { jobId }]) => jobId))]),
      ),
    )
    .groupBy(matchOutcomes.personToken, matchOutcomes.jobId);
  const mutualAt = new Map(
    outcomes.map((row) => [pairKey(row.personToken, row.jobId ?? ""), row.at]),
  );
  return withdrawn.map(([key, { jobId, record }]) => {
    const at = mutualAt.get(key);
    return {
      personId: record.personId,
      jobId,
      withdrawnAt: record.stateChangedAt,
      renewedAt: at !== undefined && at > record.stateChangedAt ? at : null,
    };
  });
}

/**
 * Whether the person can show interest in the job again: they withdrew from
 * its selection, the pair is still mutual and no renewal answers the
 * withdrawal yet. `mutual` is the pair's fold, which every caller holds.
 */
export function canRenewInterest(
  selection: WithdrawnSelection | undefined,
  mutual: boolean,
): selection is WithdrawnSelection {
  return mutual && selection !== undefined && selection.renewedAt === null;
}

function pairKey(personToken: string, jobId: string): string {
  return `${personToken}\n${jobId}`;
}
