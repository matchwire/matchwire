import {
  type AgentActivityKind,
  agentActivityKindSchema,
  type DisclosureContext,
  type Provenance,
  provenanceSchema,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { agentActivityEvents, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The agent-activity seam contains the only writer of
 * `agent_activity_events` (ADR-0101-registered): {@link recordAgentActivityEventsIfNew},
 * the batch writer both production paths call — the daily candidate-side job
 * scan (`candidate-agent-scan.ts`) and the job-publish fan-out
 * (`candidate-agent-job-fan.ts`). A person with
 * no rows here has no `considered` / `frame_matched` entry on the report's
 * highlight — nothing is shown instead of a false zero.
 *
 * Capture discipline (ADR-0064): the row is PII-free — the person appears
 * only as an opaque `person_token` (resolved from the caller's `personId`
 * inside the organization transaction), the kind is a closed vocabulary (`ZodError`
 * on anything else,
 * BEFORE the transaction), and mutation is trigger-refused (append-only).
 */

/** Typed refusal: the person does not exist in the caller's organization (or the id is garbage). */
export class AgentActivityPersonNotFoundError extends Error {
  constructor(readonly personId: string) {
    super(
      `person ${personId} does not exist in this organization — no agent activity was recorded`,
    );
  }
}

export interface RecordAgentActivityEventInput {
  /** The candidate the agent acted for (`persons.id` — resolved to `subject_token` in-tx). */
  personId: string;
  /** The closed activity kind (`agentActivityKindSchema`). */
  kind: AgentActivityKind;
  /** The considered job (`jobs.id` — stored opaque, capture outlives the job). */
  jobId: string;
  /** Event time (defaults to now). */
  occurredAt?: Date;
  /** How the event entered the system (`provenanceSchema`). */
  provenance: Provenance;
}

/**
 * Record MANY agent-activity events, skipping the ones already recorded.
 * The writer of both production paths (the daily candidate-side job scan and
 * the job-publish fan-out): a daily re-scan re-derives the same person×job
 * facts, and "considered" is a one-time fact, so the repeat must be a no-op
 * rather than a second row.
 *
 * Idempotence is the UNIQUE `(organization_id, person_token, kind, job_id)`
 * index (migration 0092) + `onConflictDoNothing`, NOT a read-then-write —
 * two overlapping cron fires cannot slip through a TOCTOU window. `inserted`
 * counts only rows this call actually appended, so a caller can log "what was
 * new" honestly.
 *
 * Closed vocabularies and id shapes are validated for EVERY input before the
 * transaction opens (one
 * bad entry writes nothing at all), the person is resolved to its
 * `subject_token` inside the transaction, and an unknown person is the typed
 * {@link AgentActivityPersonNotFoundError} with zero writes. An empty input
 * list touches the database not at all. Also accepts a {@link Transaction},
 * so a composed operation (the fan-out's ledger-write + cycle-enqueue
 * pair) can ride ONE atomic transaction — the write becomes its savepoint.
 */
export async function recordAgentActivityEventsIfNew(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  inputs: readonly RecordAgentActivityEventInput[],
): Promise<{ inserted: number }> {
  const validated = inputs.map((input) => {
    const kind = agentActivityKindSchema.parse(input.kind);
    const provenance = provenanceSchema.parse(input.provenance);
    if (!UUID_PATTERN.test(input.jobId)) {
      throw new RangeError(`jobId ${input.jobId} is not a UUID`);
    }
    if (!UUID_PATTERN.test(input.personId)) {
      throw new AgentActivityPersonNotFoundError(input.personId);
    }
    return { ...input, kind, provenance };
  });
  // Collapse in-batch repeats on the constraint's own key, so one call can
  // never depend on the speculative-insertion semantics of ON CONFLICT.
  const unique = new Map(
    validated.map((input) => [JSON.stringify([input.personId, input.kind, input.jobId]), input]),
  );
  if (unique.size === 0) return { inserted: 0 };

  return await withTransaction(db, async (tx) => {
    const tokens = new Map<string, string>();
    for (const personId of new Set([...unique.values()].map((input) => input.personId))) {
      const [person] = await tx
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, personId))
        .limit(1);
      if (person === undefined) {
        throw new AgentActivityPersonNotFoundError(personId);
      }
      tokens.set(personId, person.subjectToken);
    }
    const now = new Date();
    const rows = await tx
      .insert(agentActivityEvents)
      .values(
        [...unique.values()].map((input) => ({
          organizationId: context.organizationId,
          provenance: input.provenance,
          occurredAt: input.occurredAt ?? now,
          // Non-null by construction: every personId was resolved above.
          personToken: tokens.get(input.personId) as string,
          kind: input.kind,
          jobId: input.jobId,
        })),
      )
      // Targeted at the dedupe anchor specifically: a violation of any OTHER
      // constraint must still be a loud failure, never a silent "already
      // recorded".
      .onConflictDoNothing({
        target: [
          agentActivityEvents.organizationId,
          agentActivityEvents.personToken,
          agentActivityEvents.kind,
          agentActivityEvents.jobId,
        ],
      })
      .returning({ id: agentActivityEvents.id });
    return { inserted: rows.length };
  });
}

/** One agent-activity fact for a person×job pair as consumed by the system-row read. */
export interface AgentActivityEventEntry {
  id: string;
  kind: AgentActivityKind;
  occurredAt: Date;
}

/**
 * The pair's agent-activity facts, oldest first, form the read half of this seam — the scout room's agent
 * narration system rows exist ONLY when a row exists here; an absent fact renders no row and invents nothing.
 * Person-scoped and bounded by the pair (one candidate × one job); a missing / cross-organization / erased person or
 * a garbage id yields the same empty list — no existence oracle (the `listPersonInterests` posture).
 */
export async function listAgentActivityEventsForPersonJob(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string; jobId: string },
): Promise<AgentActivityEventEntry[]> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return [];
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return [];
    return await tx
      .select({
        id: agentActivityEvents.id,
        kind: agentActivityEvents.kind,
        occurredAt: agentActivityEvents.occurredAt,
      })
      .from(agentActivityEvents)
      .where(
        and(
          eq(agentActivityEvents.organizationId, context.organizationId),
          eq(agentActivityEvents.personToken, person.subjectToken),
          eq(agentActivityEvents.jobId, input.jobId),
        ),
      )
      .orderBy(asc(agentActivityEvents.occurredAt), asc(agentActivityEvents.id));
  });
}

/**
 * Process the oldest matches first so a person with more jobs than one run can handle
 * still makes progress. Return the same empty list for missing, malformed or inaccessible
 * references.
 */
export async function listFrameMatchedJobIdsForPerson(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string; limit: number },
): Promise<string[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return [];
    const rows = await tx
      .select({ jobId: agentActivityEvents.jobId })
      .from(agentActivityEvents)
      .where(
        and(
          eq(agentActivityEvents.organizationId, context.organizationId),
          eq(agentActivityEvents.personToken, person.subjectToken),
          eq(agentActivityEvents.kind, "frame_matched"),
        ),
      )
      .orderBy(asc(agentActivityEvents.occurredAt), asc(agentActivityEvents.id))
      .limit(input.limit);
    return rows.map((row) => row.jobId);
  });
}
