import {
  ACTIVE_CANDIDACY_STATES,
  type DisclosureContext,
  type ProgressWorkFlags,
  STRONG_INTEREST_KINDS,
} from "@matchwire/schema";
import { type SQL, sql } from "drizzle-orm";
import { openProposalTermsSql } from "./agreements";
import { textArray } from "./candidate-decisions";
import { openDecisionExistsForPerson } from "./decision-queue";
import { UUID_PATTERN } from "./ids";
import { agreementRowSeatVisibleSql, threadReadableSql } from "./job-visibility";
import { agreements, candidacies, interests, persons, threadParticipants, threads } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Talent pools derive these flags across the organization at read time.
 * Row chips and counts share the same predicates.
 *
 * - `in_contact` — an active candidacy or a chat about a job or agreed terms that
 *   the viewer can read. Pool contact counts use only the chat predicate.
 * - `considering` — a job proposal that qualifies under {@link employerInterestPairExists}
 *   or a visible, unanswered proposal of terms. Contact takes precedence over both.
 * - `decision_pending` — the person has an open person-scoped decision item
 *   (`decision-queue.ts`'s {@link openDecisionExistsForPerson} — the queue arms' own open
 *   predicates).
 *
 * The viewer limits which periods of a chat count as contact (ADR-0149).
 * Active candidacies and interests are independent of chat visibility.
 */

/** Count contact if the viewer can read any period of the chat, even after its topic changes. */
export function candidateThreadParticipationExists(
  organizationId: string,
  viewer: { personId: string | null },
  personIdExpr: SQL,
): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${threadParticipants}
    JOIN ${threads}
      ON ${threads.id} = ${threadParticipants.threadId}
      AND ${threads.organizationId} = ${organizationId}
      AND ${threads.subjectKind} IN ('job', 'agreement')
    WHERE ${threadParticipants.organizationId} = ${organizationId}
      AND ${threadParticipants.role} = 'candidate'
      AND ${threadParticipants.personId} = ${personIdExpr}
      AND ${threadReadableSql(viewer, organizationId)}
  )`;
}

function activeCandidacyExists(organizationId: string, personIdExpr: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${candidacies}
    WHERE ${candidacies.organizationId} = ${organizationId}
      AND ${candidacies.personId} = ${personIdExpr}
      AND ${candidacies.state} = ANY(${textArray([...ACTIVE_CANDIDACY_STATES])})
  )`;
}

export function inContactExists(
  organizationId: string,
  viewer: { personId: string | null },
  personIdExpr: SQL,
): SQL {
  return sql`(${activeCandidacyExists(organizationId, personIdExpr)}
    OR ${candidateThreadParticipationExists(organizationId, viewer, personIdExpr)})`;
}

/**
 * The `resolveInterestState` fold's SQL mirror, restricted to what `considering` needs: at
 * least one job in the organization where the employer side's LATEST strong verb is `offered` (a
 * `job_to_person` × `interested` row from before the proposal vocabulary folds as `offered`,
 * so the SQL admits both spellings) and the candidate side's latest strong verb is not
 * negative (`not_interested`/`withdrawn`/`passed`); no candidate strong verb at all also
 * qualifies. "Latest" is the shared fold order
 * (`isLaterEvent`): `occurred_at`, then `created_at`, then `id` — the property test pins the
 * SQL against the fold on generated event streams, so the two implementations cannot drift.
 * Weak verbs (`saved`/`dismissed`) are excluded up front — they never change strong state.
 * Defined only over convention-valid streams (the `recordInterest` gate: `withdrawn` is
 * seeker-side, `declined` hirer-side — the fold throws on violations, the DB cannot produce
 * them).
 */
function employerInterestPairExists(organizationId: string, personTokenExpr: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM (
      SELECT DISTINCT ON (${interests.jobId}, ${interests.direction})
        ${interests.jobId} AS job_id,
        ${interests.direction} AS direction,
        ${interests.kind} AS kind
      FROM ${interests}
      WHERE ${interests.organizationId} = ${organizationId}
        AND ${interests.personToken} = ${personTokenExpr}
        AND ${interests.kind} = ANY(${textArray([...STRONG_INTEREST_KINDS])})
      ORDER BY ${interests.jobId}, ${interests.direction},
        ${interests.occurredAt} DESC, ${interests.createdAt} DESC, ${interests.id} DESC
    ) AS latest_strong
    GROUP BY latest_strong.job_id
    HAVING bool_or(latest_strong.direction = 'job_to_person' AND latest_strong.kind IN ('offered', 'interested'))
      AND NOT bool_or(
        latest_strong.direction = 'person_to_job'
        AND latest_strong.kind IN ('not_interested', 'withdrawn', 'passed')
      )
  )`;
}

export function consideringExists(
  organizationId: string,
  viewer: { personId: string | null },
  personIdExpr: SQL,
  personTokenExpr: SQL,
): SQL {
  const openTerms = sql`EXISTS (
    SELECT 1 FROM ${agreements}
    WHERE ${agreements.organizationId} = ${organizationId}
      AND ${agreements.personId} = ${personIdExpr}
      AND ${openProposalTermsSql()}
      AND ${agreementRowSeatVisibleSql(viewer, organizationId)}
  )`;
  return sql`((${employerInterestPairExists(organizationId, personTokenExpr)} OR ${openTerms})
    AND NOT ${inContactExists(organizationId, viewer, personIdExpr)})`;
}

/** Bind a bounded id list as a `uuid[]` parameter array. */
function uuidArray(ids: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )}]::uuid[]`;
}

/**
 * Bulk progress-flag read for the row chips: one statement over a BOUNDED person-id list
 * (the displayed rows only — the `loadEvaluationBadges` shape), three EXISTS columns per
 * person from the shared predicates above. `viewer` is the staff session's person (or
 * `null` for an unbound MCP credential — assignee-only jobs' threads then make no state,
 * ADR-0149); the shape mirrors `saveThreadWorkstate`'s viewer, deliberately required so a
 * new caller cannot compile without stating whom the read serves. Ignore malformed person IDs.
 */
export async function progressStatesFor(
  db: AnyDb,
  context: DisclosureContext,
  personIds: string[],
  viewer: { personId: string | null },
): Promise<Map<string, ProgressWorkFlags>> {
  const ids = personIds.filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0) return new Map();
  const organizationId = context.organizationId;
  const personIdExpr = sql`${persons.id}`;
  const personTokenExpr = sql`${persons.subjectToken}`;
  return await withTransaction(db, async (tx) => {
    const result = await tx.execute(sql`
      SELECT
        ${persons.id} AS "personId",
        ${consideringExists(organizationId, viewer, personIdExpr, personTokenExpr)} AS "considering",
        ${inContactExists(organizationId, viewer, personIdExpr)} AS "inContact",
        ${openDecisionExistsForPerson(organizationId, viewer, personIdExpr)} AS "decisionPending"
      FROM ${persons}
      WHERE ${persons.id} = ANY(${uuidArray(ids)})
    `);
    const rows = result.rows as unknown as {
      personId: string;
      considering: boolean;
      inContact: boolean;
      decisionPending: boolean;
    }[];
    return new Map(
      rows.map((row) => [
        row.personId,
        {
          considering: row.considering,
          inContact: row.inContact,
          decisionPending: row.decisionPending,
        },
      ]),
    );
  });
}
