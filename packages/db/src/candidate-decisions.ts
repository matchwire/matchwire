import {
  CANDIDATE_DECISION_KINDS,
  type CandidateAgreementDecision,
  type CandidateContinueDecision,
  type CandidateDecision,
  type CandidateDecisionKind,
  type CandidateDecisionsPage,
  type CandidateDecisionsTop,
  candidateDecisionSchema,
  type CandidateFactDecision,
  candidateFactDecisionSchema,
  type CandidateFrameDecision,
  candidateFrameDecisionSchema,
  type CandidateMatchDecision,
  candidateMatchDecisionSchema,
  type CandidateMatchRoundNote,
  type CandidateMaterialDecision,
  type CandidateProposalDecision,
  type CandidateProposalTerms,
  candidateProfileSchema,
  candidateProposalTermsSchema,
  type CandidateSlotDecision,
  type CandidateSuggestion,
  type DecidedRecord,
  type DecidedRecordsPage,
  decidedRecordSchema,
  deriveJobFacts,
  judgeMatchFit,
  PRE_OFFER_CANDIDACY_STATES,
  SUGGESTION_RULE_KEYS,
  type SuggestionRuleKey,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { openProposalTermsSql } from "./agreements";
import { listCandidateSuggestions } from "./candidate-suggestions";
import { recordShownImpressions } from "./impressions";
import {
  type FrameConsultationCard,
  type FrameConsultationJobRow,
  listFrameConsultation,
  standingFrameInTx,
} from "./frame-consultation";
import { type PersonMatchCard, personMatchCardsInTx } from "./match-cards";
import { type IsJobExcluded, readOrDrawMatchRound } from "./match-round";
import { UUID_PATTERN } from "./ids";
import { openedOnlyToBeEndedSql } from "./opened-to-end";
import { personTokenInTx } from "./person-token";
import { interviewDoneSlotConditions } from "./interview-done";
import {
  agreements,
  candidacies,
  candidacyTransitions,
  interests,
  interviewSlots,
  jobs,
  matchOutcomes,
  materialRequests,
  organizations,
  persons,
  requisitions,
  suggestionDismissals,
} from "./schema";
import { type RequisitionSeat, seatOf } from "./seat";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

const CANDIDATE_DECISIONS_PAGE_MAX_LIMIT = 100;

/**
 * The shared person-token bridge now lives in its own leaf module (`person-token.ts`) so a read
 * model can take the one query without this module's transitive reach; re-exported here because
 * this is the spelling every caller already imports.
 */
export { personTokenInTx };

/**
 * Derive each person's queue across employers (ADR-0070). A separate table could keep
 * stale decisions after the person answers them (ADR-0080). Group slot choices by
 * candidacy, job proposals by job (ADR-0235) and independent proposals by organization.
 * Never show terms on an agreement item (ADR-0229). Only requests that delegation could
 * not answer need a material decision (ADR-0163).
 *
 * Order each query by immutable arrival time and ID and limit it before combining results
 * so no query scans the person's whole history (ADR-0100). A frame or fact has no row UUID,
 * so merge those cards after rows at the same instant. Derive
 * suggestions and counts in the same transaction. Look up the employer through the job
 * and leave missing names blank to avoid misattribution. Never store message previews
 * (ADR-0069). Return identical empty pages for erased and unknown people.
 */

/**
 * A parameterized `ARRAY[$1, $2, …]::text[]` from a code-owned value list —
 * drizzle's sql template expands a bare JS array into a record constructor,
 * which Postgres cannot cast to `text[]`; element-wise binding keeps every
 * value a parameter. Exported for sibling person-scoped read models.
 */
export function textArray(values: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;
}

/** Both decision queues and histories accept only windows with an exact end. */
export function decisionOffset(offset = 0, limit: number): number {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(offset + limit)) {
    throw new RangeError("invalid decision page offset");
  }
  return offset;
}

/** Refuse a page size outside `1..100`; never silently clamp it. */
function assertLimit(limit: number, label: string): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > CANDIDATE_DECISIONS_PAGE_MAX_LIMIT) {
    throw new RangeError(`${label} must be an integer in 1..100`);
  }
}

/**
 * The unified column row every queue arm SELECTs (snake_case in SQL, quoted
 * camelCase out). `frame`, `fact` and `match` are structurally absent: no SQL
 * arm emits them — the derived cards merge in JS after the union.
 */
interface DecisionPageRow {
  kind: Exclude<CandidateDecisionKind, "frame" | "fact" | "match">;
  ref: string;
  waitingSinceText: string;
  jobId: string | null;
  /** The continue and material arms' agreed-terms seat (ADR-0229); NULL on a job seat and on every other arm. */
  agreementId: string | null;
  threadId: string | null;
  /** The continue arm's completed slot (`interview_slots.id`); NULL on every other arm. */
  slotId: string | null;
  /** The material arm's columns (ADR-0163); NULL on every other arm. */
  materialKind: string | null;
  materialDetail: string | null;
  materialOrigin: string | null;
  materialNote: string | null;
  jobTitle: string | null;
  companyName: string | null;
}

/** The queue arms' shared ingredients, resolved once per read. */
interface ArmContext {
  personId: string;
  personToken: string;
}

/**
 * The `slot` arm's FROM+WHERE core: unresponded proposed FUTURE slots on the
 * person's ACTIVE candidacies (`countCandidaciesAwaitingSlotResponse`'s
 * predicate), grouped per candidacy by the callers. The freshness predicate
 * `starts_at > now()` drops a slot
 * the instant it passes — a response demand about a past slot is stale by
 * construction; the pipeline detail keeps the past rows, noted.
 */
function slotArmCore(arm: ArmContext): SQL {
  return sql`
    FROM ${interviewSlots}
    JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
    JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
    WHERE ${candidacies.personId} = ${arm.personId}
      AND ${interviewSlots.status} = 'proposed'
      AND ${interviewSlots.candidateResponse} IS NULL
      AND ${interviewSlots.startsAt} > now()
      AND ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})`;
}

/** The `slot` arm page selection: one row per candidacy, `waiting_since = MIN(created_at)`. */
function slotArmSelect(arm: ArmContext, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'slot' AS kind,
      ${candidacies.id} AS ref,
      MIN(${interviewSlots.createdAt}) AS waiting_since,
      ${requisitions.jobId} AS job_id,
      NULL::uuid AS agreement_id,
      NULL::uuid AS thread_id,
      NULL::uuid AS slot_id,
      NULL::text AS material_kind,
      NULL::text AS material_detail,
      NULL::text AS material_origin,
      NULL::text AS material_note
    ${slotArmCore(arm)}
    GROUP BY ${candidacies.id}, ${requisitions.jobId}
    ORDER BY waiting_since ASC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

/** One open proposed slot a person could still answer — the `slot` seat's supply, slot-grained. */
export interface OpenProposedSlot {
  slotId: string;
  seat: RequisitionSeat;
  /**
   * The slot's OWN employer — the counterpart the delegated arm must answer
   * under. Carried on the row because the supply now spans employers and the caller has no
   * anchor to guess from.
   */
  organizationId: string;
  startsAt: Date;
  endsAt: Date | null;
}

/**
 * Every unresponded `proposed` FUTURE slot the person could answer ({@link slotArmCore}) — slot-grained where
 * the queue is candidacy-grained, because the delegated execution arm picks ONE slot, not one
 * decision card. Reusing the arm core keeps this read and the `slot` seat the SAME predicate: a slot this returns is
 * exactly a slot the seat shows, so autonomy and consultation can never disagree about the supply.
 *
 * Ordered `starts_at ASC, id ASC` — deterministic input for the earliest-fit pick.
 */
export async function listOpenProposedSlotsForPerson(
  db: AnyDb,
  input: { personId: string },
): Promise<OpenProposedSlot[]> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return [];
    const arm: ArmContext = { personId: input.personId, personToken };
    const result = await tx.execute(sql`
      SELECT
        page.slot_id AS "slotId",
        page.job_id AS "jobId",
        page.agreement_id AS "agreementId",
        page.organization_id AS "organizationId",
        page.starts_at::text AS "startsAtText",
        page.ends_at::text AS "endsAtText"
      FROM (
        SELECT
          ${interviewSlots.id} AS slot_id,
          ${requisitions.jobId} AS job_id,
          ${requisitions.agreementId} AS agreement_id,
          ${interviewSlots.organizationId} AS organization_id,
          ${interviewSlots.startsAt} AS starts_at,
          ${interviewSlots.endsAt} AS ends_at
        ${slotArmCore(arm)}
      ) AS page
      ORDER BY page.starts_at ASC, page.slot_id ASC
    `);
    const rows = result.rows as unknown as {
      slotId: string;
      jobId: string | null;
      agreementId: string | null;
      organizationId: string;
      startsAtText: string;
      endsAtText: string | null;
    }[];
    return rows.map((row) => ({
      slotId: row.slotId,
      seat: seatOf(row),
      organizationId: row.organizationId,
      startsAt: new Date(row.startsAtText),
      endsAt: row.endsAtText === null ? null : new Date(row.endsAtText),
    }));
  });
}

/**
 * The `continue` arm's FROM+WHERE core: the person's own
 * pre-offer candidacy (`PRE_OFFER_CANDIDACY_STATES` — the first interview
 * runs on the record the room opened at `applied`) whose confirmed
 * slot IS a completed interview (the shared INTERVIEW_DONE predicate) with NO
 * candidate verdict yet. The LATERAL
 * resolves the LATEST such completed slot (`starts_at DESC, id DESC` —
 * several confirmed slots may exist per candidacy, and an old slot's
 * candidate verdict may stay NULL forever: continue is a signal, not a
 * ledger) and carries `done.slot_id` + `done.starts_at` — when the
 * interview completed, i.e. when this decision ARRIVED (immutable order
 * key). Only pre-offer states qualify. On entry to `offered` or `accepted`,
 * `transitionCandidacyCore` in `candidacies.ts` records `passed` for each
 * completed, confirmed interview that still lacks an employer verdict.
 * The candidate's own verdict or a terminal transition ends the decision.
 */
function continueArmCore(arm: ArmContext): SQL {
  return sql`
    FROM ${candidacies}
    JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
    LEFT JOIN ${agreements} ON ${agreements.id} = ${requisitions.agreementId}
    JOIN LATERAL (
      SELECT ${interviewSlots.id} AS slot_id, ${interviewSlots.startsAt} AS starts_at
      FROM ${interviewSlots}
      WHERE ${interviewDoneSlotConditions(sql`${candidacies.organizationId}`, sql`${candidacies.id}`)}
        AND ${interviewSlots.candidateVerdict} IS NULL
      ORDER BY ${interviewSlots.startsAt} DESC, ${interviewSlots.id} DESC
      LIMIT 1
    ) AS done ON true
    WHERE ${candidacies.personId} = ${arm.personId}
      AND ${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)})`;
}

/** The `continue` arm page selection: one row per candidacy, `waiting_since = done.starts_at`. */
function continueArmSelect(arm: ArmContext, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'continue' AS kind,
      ${candidacies.id} AS ref,
      done.starts_at AS waiting_since,
      ${requisitions.jobId} AS job_id,
      ${requisitions.agreementId} AS agreement_id,
      ${agreements.threadId} AS thread_id,
      done.slot_id AS slot_id,
      NULL::text AS material_kind,
      NULL::text AS material_detail,
      NULL::text AS material_origin,
      NULL::text AS material_note
    ${continueArmCore(arm)}
    ORDER BY waiting_since ASC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

/**
 * The `material` arm's FROM+WHERE core (ADR-0163): the person's OPEN
 * material requests — only asks beyond the delegation boundary ever open,
 * so the queue never shows a windless one. Backed by
 * `material_requests_person_idx`.
 */
function materialArmCore(arm: ArmContext): SQL {
  return sql`
    FROM ${materialRequests}
    WHERE ${materialRequests.personId} = ${arm.personId}
      AND ${materialRequests.status} = 'open'`;
}

/** The `material` arm page selection: one row per open request, `waiting_since = created_at`. */
function materialArmSelect(arm: ArmContext, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'material' AS kind,
      ${materialRequests.id} AS ref,
      ${materialRequests.createdAt} AS waiting_since,
      ${materialRequests.jobId} AS job_id,
      ${materialRequests.agreementId} AS agreement_id,
      NULL::uuid AS thread_id,
      NULL::uuid AS slot_id,
      ${materialRequests.kind} AS material_kind,
      ${materialRequests.detail} AS material_detail,
      ${materialRequests.origin} AS material_origin,
      ${materialRequests.note} AS material_note
    ${materialArmCore(arm)}
    ORDER BY waiting_since ASC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

/**
 * The `proposal` arm's FROM core: the person's proposal-born agreement
 * records awaiting their answer whose recorder is still present (the terms
 * row; a recorder-less row is no standing question, `answerProposal`
 * refuses it the same way) — terms independent of any job posting, the only
 * thing this kind holds. A proposal ON A JOB is not here: it stands as the
 * pair's match card (`personMatchCardsInTx`, ADR-0235 §2), one fact with one
 * face. The callers group by organization.
 */
function proposalArmCore(arm: ArmContext): SQL {
  return sql`
    FROM (
      SELECT ${agreements.organizationId} AS organization_id, ${agreements.recordedAt} AS occurred_at
      FROM ${agreements}
      WHERE ${agreements.personId} = ${arm.personId}
        AND ${openProposalTermsSql()}
    ) AS open_offer`;
}

/** The `proposal` arm page selection: one row per organization, `waiting_since = MIN(offer occurred_at)`. */
function proposalArmSelect(arm: ArmContext, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'proposal' AS kind,
      open_offer.organization_id AS ref,
      MIN(open_offer.occurred_at) AS waiting_since,
      NULL::uuid AS job_id,
      NULL::uuid AS agreement_id,
      NULL::uuid AS thread_id,
      NULL::uuid AS slot_id,
      NULL::text AS material_kind,
      NULL::text AS material_detail,
      NULL::text AS material_origin,
      NULL::text AS material_note
    ${proposalArmCore(arm)}
    GROUP BY open_offer.organization_id
    ORDER BY waiting_since ASC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

/**
 * The `agreement` arm's FROM core: the person's records awaiting an answer
 * (ADR-0229) — a chat-born record only (a pre-chat record is a later unit's
 * seat). The SQL twin of `openAgreementForPersonThread`'s predicate.
 */
function agreementArmCore(arm: ArmContext): SQL {
  return sql`
    FROM ${agreements}
    WHERE ${agreements.personId} = ${arm.personId}
      AND ${agreements.answer} IS NULL
      AND ${agreements.threadId} IS NOT NULL`;
}

/** The `agreement` arm page selection: one row per open record, `waiting_since = recorded_at`. */
function agreementArmSelect(arm: ArmContext, limit: number, offset = 0): SQL {
  return sql`(
    SELECT
      'agreement' AS kind,
      ${agreements.id} AS ref,
      ${agreements.recordedAt} AS waiting_since,
      NULL::uuid AS job_id,
      NULL::uuid AS agreement_id,
      ${agreements.threadId} AS thread_id,
      NULL::uuid AS slot_id,
      NULL::text AS material_kind,
      NULL::text AS material_detail,
      NULL::text AS material_origin,
      NULL::text AS material_note
    ${agreementArmCore(arm)}
    ORDER BY waiting_since ASC, ref ASC
    LIMIT ${limit} OFFSET ${offset}
  )`;
}

/**
 * Batch-fetch the page's agreement facets: the recording company's name per
 * record (the union's display join resolves the company through the job,
 * and an agreement belongs to no job).
 */
async function agreementCompaniesByRef(
  tx: Transaction,
  refs: readonly string[],
): Promise<Map<string, string>> {
  const byRef = new Map<string, string>();
  if (refs.length === 0) return byRef;
  const rows = await tx
    .select({ id: agreements.id, companyName: organizations.name })
    .from(agreements)
    .innerJoin(organizations, eq(organizations.id, agreements.organizationId))
    .where(inArray(agreements.id, [...refs]));
  for (const row of rows) byRef.set(row.id, row.companyName);
  return byRef;
}

/** One company's proposal item as the detail/queue read it: the name and the terms row. */
interface ProposalItem {
  companyName: string;
  terms: CandidateProposalTerms;
}

/**
 * Batch-fetch the page's proposal items: for each organization, the terms
 * row — the organization's LATEST proposal-born agreement record, open or
 * answered (an answered one stays readable on the seat), except an open one
 * whose recorder is gone: no standing question, dropped as the arm drops it.
 * A company with no such record has no item — a proposal on a job is the
 * pair's match card, never a row of this item.
 */
async function proposalsByOrgRef(
  tx: Transaction,
  arm: ArmContext,
  orgIds: readonly string[],
): Promise<Map<string, ProposalItem>> {
  const items = new Map<string, ProposalItem>();
  if (orgIds.length === 0) return items;
  const names = new Map(
    (
      await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(inArray(organizations.id, [...orgIds]))
    ).map((row) => [row.id, row.name]),
  );
  for (const row of await tx
    .select({
      id: agreements.id,
      organizationId: agreements.organizationId,
      recordedAt: agreements.recordedAt,
      recordedByPersonId: agreements.recordedByPersonId,
      answer: agreements.answer,
      answeredAt: agreements.answeredAt,
      threadId: agreements.threadId,
    })
    .from(agreements)
    .where(
      and(
        eq(agreements.personId, arm.personId),
        eq(agreements.origin, "proposal"),
        inArray(agreements.organizationId, [...orgIds]),
      ),
    )
    .orderBy(desc(agreements.recordedAt), desc(agreements.id))) {
    // Newest first: the first row per organization is the latest record.
    if (items.has(row.organizationId)) continue;
    if (row.answer === null && row.recordedByPersonId === null) continue;
    items.set(row.organizationId, {
      companyName: names.get(row.organizationId) ?? "",
      terms: candidateProposalTermsSchema.parse({
        agreementId: row.id,
        offeredAt: row.recordedAt,
        answer:
          row.answer === null
            ? null
            : {
                kind: row.answer === "proceed" ? "interested" : "passed",
                at: row.answeredAt ?? row.recordedAt,
                threadId: row.answer === "proceed" ? row.threadId : null,
              },
      }),
    });
  }
  return items;
}

/**
 * The job or agreement supplies the organization ID for the company
 * name. The left joins keep decisions across companies because they
 * apply no filter for the viewer's organization.
 */
async function selectDecisionRows(
  tx: Transaction,
  arms: SQL[],
  outerLimitClause: SQL,
): Promise<DecisionPageRow[]> {
  const union = sql.join(arms, sql` UNION ALL `);
  const result = await tx.execute(sql`
    SELECT
      page.kind AS "kind",
      page.ref AS "ref",
      page.waiting_since::text AS "waitingSinceText",
      page.job_id AS "jobId",
      page.agreement_id AS "agreementId",
      page.thread_id AS "threadId",
      page.slot_id AS "slotId",
      page.material_kind AS "materialKind",
      page.material_detail AS "materialDetail",
      page.material_origin AS "materialOrigin",
      page.material_note AS "materialNote",
      ${jobs.title} AS "jobTitle",
      ${organizations.name} AS "companyName"
    FROM (${union}) AS page
    LEFT JOIN ${jobs} ON ${jobs.id} = page.job_id
    LEFT JOIN ${agreements} ON ${agreements.id} = page.agreement_id
    LEFT JOIN ${organizations}
      ON ${organizations.id} = COALESCE(${jobs.organizationId}, ${agreements.organizationId})
    ORDER BY page.waiting_since ASC, page.ref ASC
    ${outerLimitClause}
  `);
  return result.rows as unknown as DecisionPageRow[];
}

/**
 * One slot decision's supply plus its seat facts (ADR-0229) — the same
 * material the page's slot entry and the seat page read.
 */
export interface CandidateSlotDecisionSupply {
  /**
   * The arrival: `MIN(created_at)` over exactly the rows in `slots` — the
   * list's `waiting_since` (the `slot` arm's group aggregate) by another
   * road, so the seat and the list name the same instant.
   */
  waitingSince: Date;
  slots: CandidateSlotDecision["slots"];
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  /** The seat's own organization — the counterpart when no job names it. */
  companyName: string;
}

/**
 * The slot supply's one SELECT: unresponded proposed FUTURE slots, starts_at
 * ascending — {@link slotArmCore}'s freshness predicate, so a past slot never
 * demands a response — folded per candidacy with the arrival (`MIN(created_at)`)
 * and the seat facts: an agreement seat names no job, so the decision carries
 * the agreement's id and the candidacy's own organization as the counterpart.
 * `scope` narrows the candidacies (the page's refs, or one person's one
 * candidacy on the arm's own active-candidacy predicate).
 */
async function selectSlotSupply(
  tx: Transaction,
  scope: SQL,
): Promise<Map<string, CandidateSlotDecisionSupply>> {
  const byRef = new Map<string, CandidateSlotDecisionSupply>();
  const rows = await tx
    .select({
      ref: candidacies.id,
      slotId: interviewSlots.id,
      startsAt: interviewSlots.startsAt,
      endsAt: interviewSlots.endsAt,
      createdAt: interviewSlots.createdAt,
      agreementId: requisitions.agreementId,
      companyName: organizations.name,
    })
    .from(interviewSlots)
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .innerJoin(organizations, eq(organizations.id, candidacies.organizationId))
    .where(
      and(
        scope,
        eq(interviewSlots.status, "proposed"),
        isNull(interviewSlots.candidateResponse),
        sql`${interviewSlots.startsAt} > now()`,
      ),
    )
    .orderBy(asc(interviewSlots.startsAt), asc(interviewSlots.id));
  for (const row of rows) {
    const supply = byRef.get(row.ref) ?? {
      waitingSince: row.createdAt,
      slots: [],
      agreementId: row.agreementId,
      companyName: row.companyName,
    };
    if (row.createdAt < supply.waitingSince) supply.waitingSince = row.createdAt;
    supply.slots = [
      ...supply.slots,
      { slotId: row.slotId, startsAt: row.startsAt, endsAt: row.endsAt },
    ];
    byRef.set(row.ref, supply);
  }
  return byRef;
}

/** Batch-fetch the page's slot decisions' supply ({@link selectSlotSupply}); a ref is the decision unit, `candidacies.id`. */
async function slotsByDecisionRef(
  tx: Transaction,
  refs: string[],
): Promise<Map<string, CandidateSlotDecisionSupply>> {
  if (refs.length === 0) return new Map();
  return await selectSlotSupply(tx, inArray(candidacies.id, refs));
}

export interface GetCandidateSlotDecisionInput {
  /** The person whose candidacy this must be (`persons.id` — the session person). */
  personId: string;
  /** The slot decision's unit (`candidacies.id`). */
  candidacyId: string;
}

/**
 * One candidacy's slot decision supply by candidacy id — the seat page's
 * read. Read-only, and EXACTLY the `slot` arm's predicates (the
 * shared {@link slotArmCore} shape: the person's own ACTIVE candidacy,
 * unresponded proposed FUTURE slots), so the seat and the list carry the
 * same slots, the same arrival and the same company. A candidacy with
 * nothing left to answer (past slots only, every slot responded, a terminal
 * state), someone else's, garbage and an erased person are one
 * indistinguishable `null` — no existence oracle; the fold reads the
 * candidacy itself.
 */
export async function getCandidateSlotDecisionForPerson(
  db: AnyDb,
  input: GetCandidateSlotDecisionInput,
): Promise<CandidateSlotDecisionSupply | null> {
  if (!UUID_PATTERN.test(input.candidacyId)) return null;
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return null;
    const supply = await selectSlotSupply(
      tx,
      sql`${candidacies.id} = ${input.candidacyId}::uuid
        AND ${candidacies.personId} = ${input.personId}
        AND ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})`,
    );
    // The supply is keyed by the row's id, which Postgres hands back in lower case.
    return supply.get(input.candidacyId.toLowerCase()) ?? null;
  });
}

/** Assemble + Zod-parse the page rows into decisions (only fetched rows parse, ADR-0100). */
function toDecision(
  row: DecisionPageRow,
  slots: Map<string, CandidateSlotDecisionSupply>,
  proposals: Map<string, ProposalItem> = new Map(),
  agreementCompanies: Map<string, string> = new Map(),
): CandidateDecision | null {
  const subject = {
    companyName: row.companyName ?? "",
    jobTitle: row.jobTitle,
  };
  const waitingSince = new Date(row.waitingSinceText);
  switch (row.kind) {
    case "agreement":
      return candidateDecisionSchema.parse({
        kind: "agreement",
        ref: row.ref,
        waitingSince,
        subject: { companyName: agreementCompanies.get(row.ref) ?? "", jobTitle: null },
        threadId: row.threadId,
      });
    case "proposal": {
      const item = proposals.get(row.ref);
      // A concurrent write between the two statements can drop the item
      // (READ COMMITTED) — no terms row, no proposal decision.
      if (item === undefined) return null;
      return candidateDecisionSchema.parse({
        kind: "proposal",
        ref: row.ref,
        waitingSince,
        subject: { companyName: item.companyName, jobTitle: null },
        terms: item.terms,
      });
    }
    case "slot": {
      const supply = slots.get(row.ref);
      // A concurrent response between the two statements can empty the list
      // (READ COMMITTED); an empty slot decision is meaningless — drop it.
      if (supply === undefined || supply.slots.length === 0) return null;
      return candidateDecisionSchema.parse({
        kind: "slot",
        ref: row.ref,
        waitingSince,
        // An agreement seat names no job: the counterpart is the seat's own
        // organization, and the title stays null (the card says "agreed terms").
        subject: { companyName: row.companyName ?? supply.companyName, jobTitle: row.jobTitle },
        agreementId: supply.agreementId,
        slots: supply.slots,
      });
    }
    case "continue":
      // An agreement seat names no job: the counterpart is the seat's own
      // organization (the outer join's COALESCE), the title stays null and
      // the agreement's chat is the door (ADR-0229).
      return candidateDecisionSchema.parse({
        kind: "continue",
        ref: row.ref,
        waitingSince,
        subject,
        jobId: row.jobId,
        agreementId: row.agreementId,
        threadId: row.threadId,
        slotId: row.slotId,
      });
    case "material":
      // An ask filed on the agreed terms (the offer's name ask on an
      // agreement seat) names no job: the counterpart is the seat's
      // organization (the outer join's COALESCE) and the chat is the door.
      return candidateDecisionSchema.parse({
        kind: "material",
        ref: row.ref,
        waitingSince,
        subject,
        jobId: row.jobId,
        agreementId: row.agreementId,
        materialKind: row.materialKind,
        detail: row.materialDetail,
        origin: row.materialOrigin,
        note: row.materialNote,
      });
  }
}

/** Parse the derived frame card into its queue-decision shape (empty-name subject — no counterpart exists). */
function toFrameDecision(card: FrameConsultationCard): CandidateFrameDecision {
  return candidateFrameDecisionSchema.parse({
    kind: "frame",
    ref: card.axis,
    waitingSince: card.waitingSince,
    subject: { companyName: "", jobTitle: null },
    admittedCount: card.admittedCount,
  });
}

/** Lift one standing suggestion into its queue-decision shape (empty-name subject — no counterpart exists). */
function toFactDecision(suggestion: CandidateSuggestion): CandidateFactDecision {
  return candidateFactDecisionSchema.parse({
    kind: "fact",
    ref: suggestion.sourceRef,
    waitingSince: suggestion.sourceEvent.occurredAt,
    subject: { companyName: "", jobTitle: null },
    suggestion,
  });
}

/** Lift one standing match card into its queue-decision shape: the job's facts and the four-axis fit against the person's desires. */
function toMatchDecision(
  card: PersonMatchCard,
  prefs: Parameters<typeof judgeMatchFit>[0],
): CandidateMatchDecision {
  const facts = deriveJobFacts({
    title: card.jobTitle,
    posting: card.posting,
    publishedAt: card.publishedAt,
  });
  return candidateMatchDecisionSchema.parse({
    kind: "match",
    ref: card.jobId,
    waitingSince: card.standingSince,
    subject: { companyName: card.companyName, jobTitle: card.jobTitle },
    jobId: card.jobId,
    cardId: card.id,
    organizationId: card.organizationId,
    origin: card.origin,
    proposal: card.proposalOfferedAt === null ? null : { offeredAt: card.proposalOfferedAt },
    round: card.round,
    position: card.position,
    facts,
    fit: judgeMatchFit(prefs, facts),
    draft: card.draft,
    saved: card.saved,
  });
}

/** The draw's injectable seams: the edition tier's one question, asked per job with the places the core holds on it. */
export interface MatchDrawOptions {
  isJobExcluded?: IsJobExcluded;
}

/**
 * The person's match cards as queue decisions, the round drawn if
 * it is empty — ONE read per queue read, inside the same transaction, so the
 * bucket, the page and the round line come from one derivation. The draw
 * and its line read `match_cards` alone; the cards a company's proposal
 * stands up (`personMatchCardsInTx`) join afterwards, ahead of the round, and
 * move neither. The order returned IS the kind's order — proposal-origin
 * cards oldest proposal first, then the round in the draw's order. The fit
 * reads the person's CURRENT desires (the cards themselves never move
 * when the desires change; only the chips re-read).
 */
async function listMatchDecisions(
  tx: Transaction,
  personId: string,
  draw: MatchDrawOptions | undefined,
): Promise<{ decisions: CandidateMatchDecision[]; note: CandidateMatchRoundNote | null }> {
  const round = await readOrDrawMatchRound(tx, {
    personId,
    ...(draw?.isJobExcluded !== undefined && { isJobExcluded: draw.isJobExcluded }),
  });
  const cards = await personMatchCardsInTx(tx, personId, round.cards);
  if (cards.length === 0) return { decisions: [], note: round.note };
  const [person] = await tx
    .select({ resume: persons.resume })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  const profile = candidateProfileSchema.parse(person?.resume ?? {});
  return {
    decisions: cards.map((card) => toMatchDecision(card, profile)),
    note: round.note,
  };
}

/**
 * What the arrival order reads of a derived decision — the comparator's whole
 * input, so its invariants are testable without building a card.
 */
export type DerivedDecisionArrivalKey =
  | Pick<CandidateFrameDecision, "kind" | "ref" | "waitingSince">
  | (Pick<CandidateFactDecision, "kind" | "ref" | "waitingSince"> & {
      suggestion: Pick<CandidateFactDecision["suggestion"], "ruleKey">;
    })
  | Pick<CandidateMatchDecision, "kind" | "ref" | "waitingSince" | "round" | "position">;
/** A fact's priority: its rule's position in `SUGGESTION_RULE_KEYS` — the order's ONE home, never copied here. */
const factPriority = (decision: { suggestion: { ruleKey: SuggestionRuleKey } }): number =>
  SUGGESTION_RULE_KEYS.indexOf(decision.suggestion.ruleKey);
/**
 * Oldest first — the wait is always the first key. Inside ONE instant (the
 * norm, not an accident: a draw stamps its whole round, and an assessment run
 * stamps every fact it records) the kind's own order decides: a round's
 * positions, the fact vocabulary's priority. `ref` keeps the order
 * total where the kind has nothing more to say.
 *
 * Two kinds meeting on one instant are split by the kind's position in
 * `CANDIDATE_DECISION_KINDS` — the value set's position, which is also the
 * order `get_patrol_digest` keeps across kinds, NOT the display order the UI
 * owns — BEFORE any kind-specific key: a key only some pairs read cannot sit
 * above one every pair reads without opening a cycle (two facts by priority,
 * each against the frame card by `ref`), and a cyclic comparator leaves the
 * sort's result to the engine.
 */
export const compareDerivedDecisionsByArrival = (
  a: DerivedDecisionArrivalKey,
  b: DerivedDecisionArrivalKey,
): number =>
  a.waitingSince.getTime() - b.waitingSince.getTime() ||
  CANDIDATE_DECISION_KINDS.indexOf(a.kind) - CANDIDATE_DECISION_KINDS.indexOf(b.kind) ||
  // Cards of one round share the draw's instant: the round's own order decides
  // (a proposal-origin card holds no place and reads as before every round).
  (a.kind === "match" && b.kind === "match"
    ? (a.round ?? 0) - (b.round ?? 0) || (a.position ?? -1) - (b.position ?? -1)
    : 0) ||
  // Facts of one run share its instant: the fact vocabulary's priority decides.
  (a.kind === "fact" && b.kind === "fact" ? factPriority(a) - factPriority(b) : 0) ||
  a.ref.localeCompare(b.ref);

/** The person's standing fact decisions, oldest first (one suggestion read; the caller's transaction). */
async function listFactDecisions(
  tx: Transaction,
  personId: string,
): Promise<CandidateFactDecision[]> {
  const suggestions = await listCandidateSuggestions(tx, { personId });
  return suggestions.map(toFactDecision).sort(compareDerivedDecisionsByArrival);
}

/**
 * Merge the derived decisions (the frame card, the fact cards, the match
 * cards) into a page at their `waitingSince` positions, read on the instant
 * alone because a card has no row id. A card sits AFTER every row of its own
 * instant (the company's ask before matchwire's card when both arrived
 * together). So while more rows follow, a card at the last row's instant or
 * later stays out: the rows left out may hold more of that instant, and a
 * wider read places the card behind them. A page is therefore always the
 * start of every wider page, even when several rows arrive at once. The
 * last page has no bound and takes the rest. The page may carry
 * `limit + <derived>` entries when cards land inside it — `limit` caps the
 * SQL rows. Cards are inserted oldest first, each after every entry
 * of an equal instant, so the order is total and stable.
 *
 * Exported for its property test; not part of the package surface.
 */
export function mergeDerivedIntoPage<
  Row extends { waitingSince: Date },
  Card extends DerivedDecisionArrivalKey,
>(
  entries: readonly Row[],
  derived: readonly Card[],
  lastRowWaitingSince: string | undefined,
  hasMore: boolean,
): (Row | Card)[] {
  const upperBound =
    hasMore && lastRowWaitingSince !== undefined
      ? new Date(lastRowWaitingSince).getTime()
      : Number.POSITIVE_INFINITY;
  let merged: (Row | Card)[] = [...entries];
  for (const card of [...derived].sort(compareDerivedDecisionsByArrival)) {
    const time = card.waitingSince.getTime();
    if (time >= upperBound) continue;
    const at = merged.findIndex((entry) => entry.waitingSince.getTime() > time);
    const index = at === -1 ? merged.length : at;
    merged = [...merged.slice(0, index), card, ...merged.slice(index)];
  }
  return merged;
}

export interface ListCandidateDecisionsPageInput {
  /** The person whose queue this is (`persons.id` — the session person). */
  personId: string;
  /** Page size, `1..100` — outside the range is a `RangeError` (default 10). */
  limit?: number;
  /** Skip entries in a single tab. Omit this for the mixed queue. */
  offset?: number;
  /**
   * ONE kind's arm alone (the Decisions tab by kind) — the same
   * predicate and order as the mixed page, narrowed to this kind; the
   * tab's total is the top read's `totalCount` for the kind. Every arm when
   * omitted.
   */
  kind?: CandidateDecisionKind;
  /** The match draw's seams — the web and MCP tiers pass the edition's pause read. */
  matchDraw?: MatchDrawOptions;
}

/**
 * Each tab skips rows in arrival order, oldest first. The mixed queue
 * probes one more SQL row to place derived cards at the page boundary.
 */
export async function listCandidateDecisionsPage(
  db: AnyDb,
  input: ListCandidateDecisionsPageInput,
): Promise<CandidateDecisionsPage> {
  const limit = input.limit ?? 10;
  assertLimit(limit, "limit");
  const offset = decisionOffset(input.offset, limit);
  if (input.offset !== undefined && input.kind === undefined) {
    throw new RangeError("a decision offset requires a kind");
  }
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return { entries: [] };
    const arm: ArmContext = { personId: input.personId, personToken };
    // The SQL arms, narrowed to one kind for a tab (the derived kinds have
    // no SQL arm: their tab reads no rows and merges only their own cards).
    const rowLimit = input.kind === undefined ? limit + 1 : limit;
    const arms = (
      [
        ["proposal", proposalArmSelect(arm, rowLimit, offset)],
        ["agreement", agreementArmSelect(arm, rowLimit, offset)],
        ["slot", slotArmSelect(arm, rowLimit, offset)],
        ["continue", continueArmSelect(arm, rowLimit, offset)],
        ["material", materialArmSelect(arm, rowLimit, offset)],
      ] as const
    )
      .filter(([kind]) => input.kind === undefined || kind === input.kind)
      .map(([, select]) => select);
    const rows =
      arms.length === 0 ? [] : await selectDecisionRows(tx, [...arms], sql`LIMIT ${rowLimit}`);
    const pageRows = rows.length > limit ? rows.slice(0, limit) : rows;
    const slots = await slotsByDecisionRef(
      tx,
      pageRows.filter((row) => row.kind === "slot").map((row) => row.ref),
    );
    const proposals = await proposalsByOrgRef(
      tx,
      arm,
      pageRows.filter((row) => row.kind === "proposal").map((row) => row.ref),
    );
    const agreementCompanies = await agreementCompaniesByRef(
      tx,
      pageRows.filter((row) => row.kind === "agreement").map((row) => row.ref),
    );
    const entries = pageRows.flatMap((row) => {
      const decision = toDecision(row, slots, proposals, agreementCompanies);
      return decision === null ? [] : [decision];
    });
    const wantsFrame = input.kind === undefined || input.kind === "frame";
    const wantsFact = input.kind === undefined || input.kind === "fact";
    const frameCard = wantsFrame
      ? await listFrameConsultation(tx, { personId: input.personId })
      : null;
    const facts = wantsFact ? await listFactDecisions(tx, input.personId) : [];
    const wantsMatch = input.kind === undefined || input.kind === "match";
    const matches = wantsMatch
      ? (await listMatchDecisions(tx, input.personId, input.matchDraw)).decisions
      : [];
    const hasMore = rows.length > limit;
    // Keep the match reader's proposal and round order. Without an offset,
    // callers still receive all derived cards as before.
    const derived = [
      ...(frameCard === null ? [] : [toFrameDecision(frameCard)]),
      ...facts,
      ...matches,
    ];
    if (input.kind !== undefined) {
      if (arms.length > 0) return { entries };
      return {
        entries: input.offset === undefined ? derived : derived.slice(offset, offset + limit),
      };
    }
    return {
      entries: mergeDerivedIntoPage(entries, derived, pageRows.at(-1)?.waitingSinceText, hasMore),
    };
  });
}

export interface ListCandidateDecisionsTopInput {
  /** Log the jobs shown on the frame card before returning them. */
  frameJobsSurface?: "mcp:frame-consult";
  /** The person whose queue this is (`persons.id` — the session person). */
  personId: string;
  /** Per-kind entry cap, `1..100` — outside the range is a `RangeError` (default 3). */
  perKind?: number;
  /** The match draw's seams — the web and MCP tiers pass the edition's pause read. */
  matchDraw?: MatchDrawOptions;
}

/** The top read plus the match round's one line — the read that closes a round reports it. */
export type CandidateDecisionsTopRead = CandidateDecisionsTop & {
  frameJobs?: Pick<FrameConsultationJobRow, "jobId" | "jobTitle" | "companyName">[];
  matchRoundNote: CandidateMatchRoundNote | null;
};

/**
 * The home view: per kind, the oldest `perKind` entries plus the
 * kind's total — the ADR-0100 bounded-aggregate shape over EXACTLY the page
 * arms' predicates (shared fragments, so the counts and the page can never
 * disagree). Returns a kind-keyed record; the display order is the UI's
 * single definition (`DECISION_KIND_ORDER`).
 */
export async function listCandidateDecisionsTop(
  db: AnyDb,
  input: ListCandidateDecisionsTopInput,
): Promise<CandidateDecisionsTopRead> {
  const perKind = input.perKind ?? 3;
  assertLimit(perKind, "perKind");
  const empty = () => ({ entries: [], totalCount: 0 });
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) {
      return {
        proposal: empty(),
        agreement: empty(),
        slot: empty(),
        continue: empty(),
        material: empty(),
        frame: empty(),
        fact: empty(),
        match: empty(),
        matchRoundNote: null,
      };
    }
    const arm: ArmContext = { personId: input.personId, personToken };
    const rows = await selectDecisionRows(
      tx,
      [
        proposalArmSelect(arm, perKind),
        agreementArmSelect(arm, perKind),
        slotArmSelect(arm, perKind),
        continueArmSelect(arm, perKind),
        materialArmSelect(arm, perKind),
      ],
      sql``,
    );
    const countResult = await tx.execute(sql`
      SELECT
        (SELECT count(DISTINCT open_offer.organization_id)::int ${proposalArmCore(arm)}) AS "proposal",
        (SELECT count(*)::int ${agreementArmCore(arm)}) AS "agreement",
        (SELECT count(DISTINCT ${candidacies.id})::int ${slotArmCore(arm)}) AS "slot",
        (SELECT count(*)::int ${continueArmCore(arm)}) AS "continue",
        (SELECT count(*)::int ${materialArmCore(arm)}) AS "material"
    `);
    const counts = countResult.rows[0] as unknown as Record<CandidateDecisionKind, number>;
    const slots = await slotsByDecisionRef(
      tx,
      rows.filter((row) => row.kind === "slot").map((row) => row.ref),
    );
    const proposals = await proposalsByOrgRef(
      tx,
      arm,
      rows.filter((row) => row.kind === "proposal").map((row) => row.ref),
    );
    const agreementCompanies = await agreementCompaniesByRef(
      tx,
      rows.filter((row) => row.kind === "agreement").map((row) => row.ref),
    );
    const buckets: {
      proposal: CandidateProposalDecision[];
      agreement: CandidateAgreementDecision[];
      slot: CandidateSlotDecision[];
      continue: CandidateContinueDecision[];
      material: CandidateMaterialDecision[];
    } = { proposal: [], agreement: [], slot: [], continue: [], material: [] };
    for (const row of rows) {
      const decision = toDecision(row, slots, proposals, agreementCompanies);
      if (decision === null) continue;
      // The parse discriminated on `kind`, so the bucket push is type-safe.
      if (decision.kind === "proposal") buckets.proposal.push(decision);
      else if (decision.kind === "agreement") buckets.agreement.push(decision);
      else if (decision.kind === "slot") buckets.slot.push(decision);
      else if (decision.kind === "continue") buckets.continue.push(decision);
      // `frame` and `fact` never arrive here — no SQL arm emits them (DecisionPageRow).
      else if (decision.kind === "material") buckets.material.push(decision);
    }
    // The frame and fact arms are derived, not SQL: the bucket and its count
    // come from the same read (no separate count query could disagree with
    // it) — one frame card at most, and every standing fact.
    const frameCard = await standingFrameInTx(tx, { personId: input.personId });
    let frameJobs: CandidateDecisionsTopRead["frameJobs"];
    const firstJob = frameCard?.jobs[0];
    if (input.frameJobsSurface !== undefined && frameCard !== null && firstJob !== undefined) {
      await recordShownImpressions(tx, null, {
        viewerToken: personToken,
        itemKind: "job",
        surface: input.frameJobsSurface,
        rankerVersion: firstJob.rankerVersion,
        refs: frameCard.jobs.map((job) => job.jobId),
      });
      frameJobs = frameCard.jobs.map(({ jobId, jobTitle, companyName }) => ({
        jobId,
        jobTitle,
        companyName,
      }));
    }
    const facts = await listFactDecisions(tx, input.personId);
    // The match round: drawn here if empty — the first face to read
    // puts out the first round — and its cards ARE the bucket and the count.
    const matchRound = await listMatchDecisions(tx, input.personId, input.matchDraw);
    return {
      proposal: { entries: buckets.proposal, totalCount: counts.proposal },
      agreement: { entries: buckets.agreement, totalCount: counts.agreement },
      slot: { entries: buckets.slot, totalCount: counts.slot },
      continue: { entries: buckets.continue, totalCount: counts.continue },
      material: { entries: buckets.material, totalCount: counts.material },
      frame:
        frameCard === null
          ? { entries: [], totalCount: 0 }
          : { entries: [toFrameDecision(frameCard)], totalCount: 1 },
      fact: { entries: facts.slice(0, perKind), totalCount: facts.length },
      match: {
        entries: matchRound.decisions.slice(0, perKind),
        totalCount: matchRound.decisions.length,
      },
      ...(frameJobs !== undefined && { frameJobs }),
      matchRoundNote: matchRound.note,
    };
  });
}

export interface GetCandidateProposalInput {
  /** The person whose proposal this must be (`persons.id` — the session person). */
  personId: string;
  /** The proposing organization (the decision unit). */
  organizationId: string;
}

/** One company's proposal as the seat page and `get_proposal` read it — open or answered. */
export interface CandidateProposalDetail {
  companyName: string;
  /** The terms row — the company's proposal of terms independent of any job posting. */
  terms: CandidateProposalTerms;
  /** true ⇔ the terms row awaits an answer (the item is in the queue). */
  open: boolean;
  /** The open terms row's instant; null once it is answered. */
  waitingSince: Date | null;
  /**
   * The terms row's instant, open or answered — when the proposal ARRIVED, so an answered seat
   * still names the arrival the list showed
   * while the item was open; `waitingSince` keeps `get_proposal`'s meaning.
   */
  arrivedAt: Date;
}

/**
 * One company's proposal item by organization id — the decision detail
 * page's and `get_proposal`'s read. Read-only over the same TS fold as the
 * queue's item loader ({@link proposalsByOrgRef}); an answered item still
 * resolves (the seat page shows the answered fold), while an organization
 * that proposed no terms — one that proposed jobs alone included — a garbage
 * id, and an erased person are one indistinguishable `null` — no existence
 * oracle.
 */
export async function getCandidateProposalForPerson(
  db: AnyDb,
  input: GetCandidateProposalInput,
): Promise<CandidateProposalDetail | null> {
  if (!UUID_PATTERN.test(input.organizationId)) return null;
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return null;
    const arm: ArmContext = { personId: input.personId, personToken };
    // The items are keyed by the row's id, which Postgres hands back in lower case.
    const item = (await proposalsByOrgRef(tx, arm, [input.organizationId])).get(
      input.organizationId.toLowerCase(),
    );
    // No terms row is no item: a proposal of jobs alone makes no seat.
    if (item === undefined) return null;
    const open = item.terms.answer === null;
    return {
      companyName: item.companyName,
      terms: item.terms,
      open,
      waitingSince: open ? item.terms.offeredAt : null,
      arrivedAt: item.terms.offeredAt,
    };
  });
}

export interface GetCandidateContinueDecisionInput {
  /** The person whose decision this must be (`persons.id` — the session person). */
  personId: string;
  /** The candidacy the continue decision anchors on (`candidacies.id`). */
  candidacyId: string;
}

/**
 * One open `continue` decision by candidacy id — the decision detail page's
 * read. Read-only, and EXACTLY the queue arm's predicates (the
 * shared {@link continueArmCore} fragment), with the same read-time display
 * facets. Nonexistent, already-answered, terminal, someone
 * else's, and garbage ids are one indistinguishable `null` — no existence
 * oracle; an answered own decision deliberately folds into the same null.
 */
export async function getCandidateContinueDecisionForPerson(
  db: AnyDb,
  input: GetCandidateContinueDecisionInput,
): Promise<CandidateContinueDecision | null> {
  if (!UUID_PATTERN.test(input.candidacyId)) return null;
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return null;
    const arm: ArmContext = { personId: input.personId, personToken };
    const rows = await selectDecisionRows(
      tx,
      [
        sql`(
          SELECT
            'continue' AS kind,
            ${candidacies.id} AS ref,
            done.starts_at AS waiting_since,
            ${requisitions.jobId} AS job_id,
            ${requisitions.agreementId} AS agreement_id,
            ${agreements.threadId} AS thread_id,
            done.slot_id AS slot_id,
            NULL::text AS material_kind,
            NULL::text AS material_detail,
            NULL::text AS material_origin,
            NULL::text AS material_note
          ${continueArmCore(arm)}
            AND ${candidacies.id} = ${input.candidacyId}::uuid
          LIMIT 1
        )`,
      ],
      sql`LIMIT 1`,
    );
    const row = rows[0];
    if (row === undefined) return null;
    const decision = toDecision(row, new Map());
    // The arm only ever emits continue rows; the narrow re-asserts it.
    return decision !== null && decision.kind === "continue" ? decision : null;
  });
}

/** The unified column row every decided-records arm SELECTs. */
interface DecidedRecordRow {
  recordType: DecidedRecord["recordType"];
  ref: string;
  decidedAtText: string;
  /** NULL on the agreement arm and on a slot of an agreement seat — the record belongs to no job. */
  jobId: string | null;
  /** The deciding verb's value; NULL on an arm whose `recordType` already says it. */
  outcome: string | null;
  via: string | null;
  /** The fact arm's columns; NULL on every other arm. */
  ruleKey: string | null;
  sourceRef: string | null;
  /** The slot and interview arms' columns; NULL on every other arm. */
  slotStatus: string | null;
  interviewStartsAtText: string | null;
  jobTitle: string | null;
  companyName: string | null;
}

export interface ListDecidedRecordsPageInput {
  /** The person whose records these are (`persons.id` — the session person). */
  personId: string;
  /** Page size, `1..100` — outside the range is a `RangeError` (default 10). */
  limit?: number;
  offset?: number;
}

function decidedRecordFromRow(row: DecidedRecordRow) {
  return decidedRecordSchema.parse({
    recordType: row.recordType,
    ref: row.ref,
    decidedAt: new Date(row.decidedAtText),
    subject: { companyName: row.companyName ?? "", jobTitle: row.jobTitle },
    // An arm with one possible verb says it by its `recordType`.
    ...(row.outcome !== null && { outcome: row.outcome }),
    // The slot line's hand follows the slot's status NOW; both slot arms
    // name the interview by its start.
    ...(row.recordType === "slot" && { slotStatus: row.slotStatus }),
    ...((row.recordType === "slot" || row.recordType === "interview") && {
      interviewStartsAt:
        row.interviewStartsAtText === null ? null : new Date(row.interviewStartsAtText),
    }),
    // The job finds the row's chat, which only an interest line links to.
    ...(row.recordType === "interest" && { jobId: row.jobId, via: row.via ?? "conversation" }),
    ...(row.recordType === "agreement" && { via: row.via }),
    // The fact arm names its fact and has no counterpart.
    ...(row.recordType === "fact" && { ruleKey: row.ruleKey, sourceRef: row.sourceRef }),
  });
}

/**
 * The decision log page (ADR-0100) shows the person's own decisions, newest first.
 * A response and a cancellation can share a slot and timestamp, so ties also use the record type.
 *
 * - **Candidacies** — every candidacy, including terminal states, as the canonical `apply` record at
 *   `applied_at`. Withdrawal transitions the candidacy but does not erase this record. A candidacy on
 *   agreed terms that ended before any interview was proposed has no such record.
 * - **Withdrawals** — the `candidacy_transitions` row the person's OWN withdrawal wrote (`to_state =
 *   withdrawn`, `actor_token` = the person), at `occurred_at`, as `continue`. Withdrawing
 *   after an interview or in the engagement room writes the same row. A withdrawal a staff
 *   member recorded on the person's behalf carries another actor and is not the person's decision — no
 *   line; choosing to continue after the interview writes no transition — no line.
 * - **Slot responses** — responded `interview_slots`, including terminal candidacies. A latest-wins response
 *   overwrites the same erasable operational row, which is never promoted to capture under ADR-0067.
 * - **Interview cancellations** — the person's OWN cancellation of a confirmed interview, at `cancelled_at`.
 *   The company's cancellation is not the person's decision — no line.
 * - **Interest / withdrawal** — person-side strong `interests` verbs (`interested` / `withdrawn`), wherever the
 *   person said them (the job page, a match card, a proposal's answer). A later verb adds a new append-only
 *   timeline record.
 * - **Agreements** — the person's `proceed` answers to a company's record of terms agreed independently of
 *   any job posting (ADR-0229) at `answered_at`; the one sentence history keeps. A `decline` enters
 *   no record (the pass's posture).
 * - **Facts** — every `suggestion_dismissals` row: the person's `none` / `later` answers and the
 *   coordinator's `written` records, at `dismissed_at`, ref = the row. No counterpart (the empty-name
 *   subject); the fact is named by `rule_key` + `source_ref`.
 * - **Mutual** — the `match_outcomes` row a COMPANY's proposal completed on a pair the person had already
 *   said interested to: the person's own `interested` row already stands in the log as the
 *   earlier line, so the later mutual fact gets its own line. The other order (the person's interested
 *   completed the pair) is the `interest` row's own sentence and emits no `mutual` row.
 */
export async function listDecidedRecordsPage(
  db: AnyDb,
  input: ListDecidedRecordsPageInput,
): Promise<DecidedRecordsPage> {
  const limit = input.limit ?? 10;
  assertLimit(limit, "limit");
  const offset = decisionOffset(input.offset, limit);
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return { entries: [], total: 0 };
    const slotResponsesArm = sql`(
      SELECT
        'slot' AS record_type,
        ${interviewSlots.id} AS ref,
        ${interviewSlots.respondedAt} AS decided_at,
        ${requisitions.jobId} AS job_id,
        ${candidacies.organizationId} AS organization_id,
        ${interviewSlots.candidateResponse} AS outcome,
        NULL AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        ${interviewSlots.status} AS slot_status,
        ${interviewSlots.startsAt} AS interview_starts_at
      FROM ${interviewSlots}
      JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
      JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
      WHERE ${candidacies.personId} = ${input.personId}
        AND ${interviewSlots.respondedAt} IS NOT NULL
    )`;
    // The interview arm (D-139): the person's OWN cancellation of a
    // confirmed interview, at the row's `cancelled_at`. The same row's
    // response line stays above as the fact it was; the company's
    // cancellation is the counterpart's and never lists here.
    const interviewCancelArm = sql`(
      SELECT
        'interview' AS record_type,
        ${interviewSlots.id} AS ref,
        ${interviewSlots.cancelledAt} AS decided_at,
        ${requisitions.jobId} AS job_id,
        ${candidacies.organizationId} AS organization_id,
        NULL::text AS outcome,
        NULL AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        ${interviewSlots.status} AS slot_status,
        ${interviewSlots.startsAt} AS interview_starts_at
      FROM ${interviewSlots}
      JOIN ${candidacies} ON ${candidacies.id} = ${interviewSlots.candidacyId}
      JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
      WHERE ${candidacies.personId} = ${input.personId}
        AND ${interviewSlots.status} = 'cancelled'
        AND ${interviewSlots.cancelledBy} = 'candidate'
        AND ${interviewSlots.cancelledAt} IS NOT NULL
    )`;
    // `via`: an employer `offered` (or its historical `interested`
    // spelling) standing on the pair when the person's verb landed makes the
    // verb the answer to a proposal; otherwise it was the person's own move
    // (`conversation`, the value's historical spelling).
    const interestArm = sql`(
      SELECT
        'interest' AS record_type,
        ${interests.id} AS ref,
        ${interests.occurredAt} AS decided_at,
        ${interests.jobId} AS job_id,
        NULL::uuid AS organization_id,
        ${interests.kind} AS outcome,
        CASE WHEN EXISTS (
          SELECT 1 FROM ${interests} AS mw_offer
          WHERE mw_offer.person_token = ${interests.personToken}
            AND mw_offer.job_id = ${interests.jobId}
            AND mw_offer.direction = 'job_to_person'
            AND mw_offer.kind IN ('offered', 'interested')
            AND mw_offer.occurred_at <= ${interests.occurredAt}
        ) THEN 'proposal' ELSE 'conversation' END AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        NULL::text AS slot_status,
        NULL::timestamptz AS interview_starts_at
      FROM ${interests}
      WHERE ${interests.personToken} = ${personToken}
        AND ${interests.direction} = 'person_to_job'
        AND ${interests.kind} = ANY(${textArray(["interested", "withdrawn"])})
    )`;
    // The candidacy is the apply record — every candidacy (terminal states included; records are history)
    // lands as `apply` at `applied_at`, ref = the candidacy id. The one exception: a candidacy that was
    // opened only to be ended (`endSelection`), because the person never moved into selection and the
    // line would say so.
    const candidaciesArm = sql`(
      SELECT
        'apply' AS record_type,
        ${candidacies.id} AS ref,
        ${candidacies.appliedAt} AS decided_at,
        ${requisitions.jobId} AS job_id,
        ${candidacies.organizationId} AS organization_id,
        NULL::text AS outcome,
        NULL AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        NULL::text AS slot_status,
        NULL::timestamptz AS interview_starts_at
      FROM ${candidacies}
      JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
      WHERE ${candidacies.personId} = ${input.personId}
        AND NOT ${openedOnlyToBeEndedSql()}
    )`;
    // The withdrawal arm: the person's own `withdrawn` transition (actor =
    // the person) is the terminal decision the person took on a selection;
    // the seat's two columns ride the transition row itself. Withdrawn is
    // terminal, so a candidacy holds at most one such row.
    const withdrawalsArm = sql`(
      SELECT
        'continue' AS record_type,
        ${candidacyTransitions.id} AS ref,
        ${candidacyTransitions.occurredAt} AS decided_at,
        ${candidacyTransitions.jobId} AS job_id,
        ${candidacyTransitions.organizationId} AS organization_id,
        NULL::text AS outcome,
        NULL AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        NULL::text AS slot_status,
        NULL::timestamptz AS interview_starts_at
      FROM ${candidacyTransitions}
      WHERE ${candidacyTransitions.subjectToken} = ${personToken}
        AND ${candidacyTransitions.toState} = 'withdrawn'
        AND ${candidacyTransitions.actorToken} = ${personToken}
    )`;
    // The agreement record: a proceed only — the one sentence
    // history keeps; a decline is written on the row and never read here.
    // `via` = the record's origin: recorded in the chat, or proposed as
    // terms independent of any job posting.
    const agreementsArm = sql`(
      SELECT
        'agreement' AS record_type,
        ${agreements.id} AS ref,
        ${agreements.answeredAt} AS decided_at,
        NULL::uuid AS job_id,
        ${agreements.organizationId} AS organization_id,
        NULL::text AS outcome,
        ${agreements.origin} AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        NULL::text AS slot_status,
        NULL::timestamptz AS interview_starts_at
      FROM ${agreements}
      WHERE ${agreements.personId} = ${input.personId}
        AND ${agreements.answer} = 'proceed'
        AND ${agreements.answeredAt} IS NOT NULL
    )`;
    // The fact arm: every answer row — the person's none / later
    // and the coordinator's written — at dismissed_at, no counterpart.
    const factsArm = sql`(
      SELECT
        'fact' AS record_type,
        ${suggestionDismissals.id} AS ref,
        ${suggestionDismissals.dismissedAt} AS decided_at,
        NULL::uuid AS job_id,
        NULL::uuid AS organization_id,
        ${suggestionDismissals.kind} AS outcome,
        NULL AS via,
        ${suggestionDismissals.ruleKey} AS rule_key,
        ${suggestionDismissals.sourceRef} AS source_ref,
        NULL::text AS slot_status,
        NULL::timestamptz AS interview_starts_at
      FROM ${suggestionDismissals}
      WHERE ${suggestionDismissals.personId} = ${input.personId}
    )`;
    // The mutual arm: the outcome's two winning rows are read
    // back by the ids `recordInterest` stamped in `detail`, and only a
    // proposal that came AFTER the person's interested (the same fold order
    // as `isLaterEvent`) emits a line — the other order is the `interest` row's.
    const mutualArm = sql`(
      SELECT
        'mutual' AS record_type,
        ${matchOutcomes.id} AS ref,
        ${matchOutcomes.occurredAt} AS decided_at,
        ${matchOutcomes.jobId} AS job_id,
        ${matchOutcomes.organizationId} AS organization_id,
        NULL::text AS outcome,
        NULL AS via,
        NULL AS rule_key,
        NULL AS source_ref,
        NULL::text AS slot_status,
        NULL::timestamptz AS interview_starts_at
      FROM ${matchOutcomes}
      JOIN ${interests} AS mw_mutual_mine
        ON mw_mutual_mine.id = (${matchOutcomes.detail} ->> 'personToJobInterestId')::uuid
      JOIN ${interests} AS mw_mutual_theirs
        ON mw_mutual_theirs.id = (${matchOutcomes.detail} ->> 'jobToPersonInterestId')::uuid
      WHERE ${matchOutcomes.personToken} = ${personToken}
        AND ${matchOutcomes.kind} = 'mutual_interest'
        AND ${matchOutcomes.jobId} IS NOT NULL
        AND (mw_mutual_theirs.occurred_at, mw_mutual_theirs.created_at, mw_mutual_theirs.id)
          > (mw_mutual_mine.occurred_at, mw_mutual_mine.created_at, mw_mutual_mine.id)
    )`;
    // The eight arms are ONE predicate home: the page reads them behind the
    // limit and the total counts them bare, in the same transaction,
    // so the numbered pager the total sizes can never disagree with the rows
    // the page shows (ADR-0100). A person's own records are bounded by their
    // own actions, so the arms carry no limit of their own.
    const arms = sql`
      ${slotResponsesArm} UNION ALL ${interviewCancelArm} UNION ALL ${interestArm}
        UNION ALL ${candidaciesArm} UNION ALL ${withdrawalsArm}
        UNION ALL ${agreementsArm} UNION ALL ${factsArm} UNION ALL ${mutualArm}
    `;
    const counted = await tx.execute(sql`SELECT count(*)::int AS "total" FROM (${arms}) AS page`);
    const total = Number((counted.rows[0] as { total?: number | string } | undefined)?.total ?? 0);
    const result = await tx.execute(sql`
      SELECT
        page.record_type AS "recordType",
        page.ref AS "ref",
        page.decided_at::text AS "decidedAtText",
        page.job_id AS "jobId",
        page.outcome AS "outcome",
        page.via AS "via",
        page.rule_key AS "ruleKey",
        page.source_ref AS "sourceRef",
        page.slot_status AS "slotStatus",
        page.interview_starts_at::text AS "interviewStartsAtText",
        ${jobs.title} AS "jobTitle",
        ${organizations.name} AS "companyName"
      FROM (${arms}) AS page
      LEFT JOIN ${jobs} ON ${jobs.id} = page.job_id
      LEFT JOIN ${organizations}
        ON ${organizations.id} = COALESCE(page.organization_id, ${jobs.organizationId})
      ORDER BY page.decided_at DESC, page.ref ASC, page.record_type ASC, page.outcome ASC
      LIMIT ${limit} OFFSET ${offset}
    `);
    const rows = result.rows as unknown as DecidedRecordRow[];
    return { entries: rows.map((row) => decidedRecordFromRow(row)), total };
  });
}
