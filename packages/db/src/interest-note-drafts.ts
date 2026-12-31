import { INTEREST_NOTE_MAX_LENGTH } from "@matchwire/schema";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { interestNoteDrafts, jobs } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The outreach-draft seam — the ONE writer and the ONE reader of
 * `interest_note_drafts` (registered in `CHOKE_WRITE_PROTECTION`, ADR-0101):
 * matchwire's draft of the person's note to a company for a job the person
 * found themselves (ADR-0235 §4).
 *
 * The row is its owner's alone: both functions are keyed on the person's own
 * id, and no company-side read joins the table. A match card that stands
 * only because a company proposed the job has no card row to hold a draft,
 * so the person's cards (`personMatchCardsInTx`) open its box with the draft
 * kept here, through this seam's own batch read. matchwire never sends it —
 * the note itself still goes through the interest choke, by the person's own
 * hand or their agent's. Nothing here generates: the only caller of the
 * writer is the person's own press for a draft on the job page, and a read
 * prepares nothing (D-052).
 * A row outlives the interest it was sent with, a withdrawal, and a match
 * card that arrives later; it dies with its owner and with its job.
 */

/** The saved draft as its owner reads it. */
export interface InterestNoteDraft {
  body: string;
  generatedAt: Date;
}

/**
 * The person's saved draft for the job, or `null`. A garbage id, somebody
 * else's row, a job that does not exist and a pair with no draft are the same
 * `null`, so the read is no existence oracle. Whether the JOB is visible to
 * the person is the caller's gate (the posting view's `published_at` fact) —
 * this read answers the pair only.
 */
export async function getInterestNoteDraft(
  db: AnyDb | Transaction,
  input: { personId: string; jobId: string },
): Promise<InterestNoteDraft | null> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ body: interestNoteDrafts.body, generatedAt: interestNoteDrafts.generatedAt })
      .from(interestNoteDrafts)
      .where(
        and(
          eq(interestNoteDrafts.personId, input.personId),
          eq(interestNoteDrafts.jobId, input.jobId),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}

/**
 * The person's saved drafts for several jobs at once, keyed by job — the
 * batch form of {@link getInterestNoteDraft}, inside the caller's
 * transaction (the person's match cards read it for the cards a company's
 * proposal stood up). Jobs with no draft are absent.
 */
export async function keptNoteDraftsByJobInTx(
  tx: Transaction,
  input: { personId: string; jobIds: readonly string[] },
): Promise<Map<string, InterestNoteDraft>> {
  if (input.jobIds.length === 0) return new Map();
  const rows = await tx
    .select({
      jobId: interestNoteDrafts.jobId,
      body: interestNoteDrafts.body,
      generatedAt: interestNoteDrafts.generatedAt,
    })
    .from(interestNoteDrafts)
    .where(
      and(
        eq(interestNoteDrafts.personId, input.personId),
        inArray(interestNoteDrafts.jobId, [...input.jobIds]),
      ),
    );
  return new Map(rows.map((row) => [row.jobId, { body: row.body, generatedAt: row.generatedAt }]));
}

export interface SetInterestNoteDraftInput {
  personId: string;
  jobId: string;
  body: string;
  /** The caller's clock at generation; defaults to now. */
  now?: Date;
}

/**
 * Write the (person, job) draft in place — the ONE writer. Writes only for a
 * PUBLISHED job (`published_at` is the market's one visibility fact); a
 * garbage id, a missing job and an unpublished one write nothing and answer
 * `false`. An empty body, or one longer than an interest note may be, throws
 * before the database is touched: the person may send a draft exactly as it
 * is, so it must be sendable as it is.
 */
export async function setInterestNoteDraft(
  db: AnyDb,
  input: SetInterestNoteDraftInput,
): Promise<boolean> {
  const body = input.body.trim();
  if (body === "" || body.length > INTEREST_NOTE_MAX_LENGTH) {
    throw new RangeError("an interest-note draft must be 1 to INTEREST_NOTE_MAX_LENGTH characters");
  }
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return false;
  const generatedAt = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, input.jobId), isNotNull(jobs.publishedAt)))
      .limit(1);
    if (job === undefined) return false;
    await tx
      .insert(interestNoteDrafts)
      .values({ personId: input.personId, jobId: input.jobId, body, generatedAt })
      .onConflictDoUpdate({
        target: [interestNoteDrafts.personId, interestNoteDrafts.jobId],
        set: { body, generatedAt },
      });
    return true;
  });
}
