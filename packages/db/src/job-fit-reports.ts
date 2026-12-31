import {
  type DisclosureContext,
  type JobFitReportPayload,
  jobFitReportPayloadSchema,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { jobFitReports } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The only writer of `job_fit_reports` (ADR-0101-registered) and the readers of
 * its payload: the per-(organization, job, person) criteria judgment report.
 *
 * ONE row per pair — the `candidate_job_assessments` regime verbatim: the
 * truth is the pair UNIQUE, {@link upsertJobFitReport} targets it explicitly,
 * a report is a work product REBUILT when its digest inputs move, and the
 * re-run suppression lives in the `input_digest` comparison at the caller.
 * The payload is `jobFitReportPayloadSchema`-parsed on the way in AND out,
 * so the no-evidence-no-verdict rule (supports/against must seat evidence)
 * holds for every row that ever reaches a surface.
 */

/** One fit report row, payload already parsed. */
export interface JobFitReport {
  id: string;
  jobId: string;
  personId: string;
  payload: JobFitReportPayload;
  inputDigest: string;
  modelId: string;
  generatedAt: Date;
}

export interface UpsertJobFitReportInput {
  jobId: string;
  personId: string;
  payload: JobFitReportPayload;
  /** sha256 over (criteria digest, profile version, locale) — unchanged digest = skip the LLM. */
  inputDigest: string;
  modelId: string;
  generatedAt?: Date;
}

const assertUuid = (name: string, value: string): void => {
  if (!UUID_PATTERN.test(value)) throw new RangeError(`${name} ${value} is not a UUID`);
};

const selection = {
  id: jobFitReports.id,
  jobId: jobFitReports.jobId,
  personId: jobFitReports.personId,
  payload: jobFitReports.payload,
  inputDigest: jobFitReports.inputDigest,
  modelId: jobFitReports.modelId,
  generatedAt: jobFitReports.generatedAt,
};

type SelectedRow = {
  id: string;
  jobId: string;
  personId: string;
  payload: unknown;
  inputDigest: string;
  modelId: string;
  generatedAt: Date;
};

const toEntry = (row: SelectedRow): JobFitReport => ({
  id: row.id,
  jobId: row.jobId,
  personId: row.personId,
  payload: jobFitReportPayloadSchema.parse(row.payload),
  inputDigest: row.inputDigest,
  modelId: row.modelId,
  generatedAt: row.generatedAt,
});

/**
 * Create or rebuild the pair's ONE fit report. The payload is Zod-parsed
 * BEFORE the transaction — a drifted shape (including a judgment whose
 * `supports`/`against` lost its evidence) writes nothing.
 */
export async function upsertJobFitReport(
  db: AnyDb,
  context: DisclosureContext,
  input: UpsertJobFitReportInput,
): Promise<JobFitReport> {
  assertUuid("jobId", input.jobId);
  assertUuid("personId", input.personId);
  const payload = jobFitReportPayloadSchema.parse(input.payload);
  if (input.inputDigest.trim() === "") throw new RangeError("inputDigest must not be empty");
  if (input.modelId.trim() === "") throw new RangeError("modelId must not be empty");
  const generatedAt = input.generatedAt ?? new Date();

  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .insert(jobFitReports)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        personId: input.personId,
        payload,
        inputDigest: input.inputDigest,
        modelId: input.modelId,
        generatedAt,
      })
      .onConflictDoUpdate({
        target: [jobFitReports.organizationId, jobFitReports.jobId, jobFitReports.personId],
        set: {
          payload,
          inputDigest: input.inputDigest,
          modelId: input.modelId,
          generatedAt,
        },
      })
      .returning(selection);
    if (row === undefined) throw new Error("job fit report missing after upsert");
    return toEntry(row);
  });
}

/**
 * THE read seam for the inspection surfaces: the pair's report, or `null`
 * for a pair never judged (the pending face) — indistinguishable from a
 * pair outside the viewer's organization.
 */
export async function getJobFitReport(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; personId: string },
): Promise<JobFitReport | null> {
  if (!UUID_PATTERN.test(input.jobId) || !UUID_PATTERN.test(input.personId)) return null;
  const [row] = await db
    .select(selection)
    .from(jobFitReports)
    .where(
      and(
        eq(jobFitReports.organizationId, context.organizationId),
        eq(jobFitReports.jobId, input.jobId),
        eq(jobFitReports.personId, input.personId),
      ),
    )
    .limit(1);
  return row === undefined ? null : toEntry(row);
}

/** Counts and nothing else — the impact line's whole vocabulary. */
export interface JobFitReadingCounts {
  total: number;
  positive: number;
  even: number;
  weak: number;
}

function isCountedReading(reading: string) {
  return reading === "positive" || reading === "even" || reading === "weak";
}

/**
 * The brief-revision impact line's read: how many stored fit
 * reports this job has and their reading distribution — TYPE-LEVEL counts
 * only, so an impact display can never grow into a person enumeration.
 * "How many will be re-judged" is answered with the real number of judged
 * pairs and their CURRENT readings; no predicted movement exists anywhere
 * (a prediction before re-judging would be free composition).
 */
export async function countJobFitReadings(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  jobId: string,
): Promise<JobFitReadingCounts> {
  const counts: JobFitReadingCounts = { total: 0, positive: 0, even: 0, weak: 0 };
  if (!UUID_PATTERN.test(jobId)) return counts;
  const rows = await db
    .select({
      reading: sql<string>`${jobFitReports.payload} ->> 'reading'`,
      count: sql<number>`count(*)::int`,
    })
    .from(jobFitReports)
    .where(
      and(eq(jobFitReports.organizationId, context.organizationId), eq(jobFitReports.jobId, jobId)),
    )
    .groupBy(sql`${jobFitReports.payload} ->> 'reading'`);
  for (const row of rows) {
    counts.total += row.count;
    if (isCountedReading(row.reading)) {
      counts[row.reading] += row.count;
    }
  }
  return counts;
}
