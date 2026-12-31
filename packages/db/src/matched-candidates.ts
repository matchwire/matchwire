import { createHash } from "node:crypto";
import {
  ACTIVE_CANDIDACY_STATES,
  anonymousHandleOf,
  candidateProfileSchema,
  type CandidacyState,
  type DisclosureContext,
  deriveJobFacts,
  judgeMatchFit,
  MATCHED_CANDIDATES_SURFACES,
  type MatchedCandidatesSurface,
  type MatchFitByAxis,
  type NotificationChannel,
  resolveInterestState,
} from "@matchwire/schema";
import { and, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import { resolveCandidateIdentities } from "./candidate-visibility";
import { sameUuid, UUID_PATTERN } from "./ids";
import { recordImpressionsCore } from "./impressions";
import { toInterestEvent } from "./interest-events";
import { jobStaffVisibilitySql } from "./job-visibility";
import {
  listPairOriginsForJob,
  type PairOrigin,
  type ProposeJobsInput,
  type ProposeJobsResult,
  proposeJobsAfterCommit,
  proposeJobsInTx,
} from "./interests";
import { heldInterestPersonIdsInTx } from "./job-fit-interest-pairs";
import { answeredInterestedCardsInTx, listStandingInTx } from "./match-cards";
import {
  registerMatchDeclineCore,
  releaseMatchDecline,
  suppressedPersonIdsInTx,
} from "./match-declines";
import { readForwardRankings } from "./match-rankings";
import { MATCH_LEDGER_ORDER_RANKER } from "./match-round";
import { personTokenInTx } from "./person-token";
import {
  candidacies,
  impressions,
  interests,
  jobs,
  jobStaffAssignments,
  matchCards,
  matchDeclines,
  orgMemberships,
  persons,
  requisitions,
} from "./schema";
import { type AnyDb, type OuterDb, type Transaction, withTransaction } from "./transaction";

/**
 * The company side of the match seam (ADR-0235 §5): the pairs that
 * stand as matched candidates for a job, read by the employer's home and
 * Decisions (per addressee — the job's owners), the job room's list of
 * people for this job and the MCP `list_matched_candidates`, so every face counts
 * the same set; and the company's two hands on such a pair — the pass
 * ({@link passMatchedCandidate}, a reason-less `match_passed` decline on the
 * job seat, undone by {@link undoPassMatchedCandidate}) and the proposal
 * from the card ({@link proposeFromMatchedCandidate}, which records the pass
 * on the matched job first when the picker left it unchecked).
 *
 * The set is two arms in one order:
 *
 * - **The engine's origin** — the job's standing `match_cards` rows (the one
 *   predicate the candidate's faces read, `match-cards.ts`), strongest in the
 *   job's stored ranking first (`match_rankings`, job→person; unranked rows
 *   after, oldest draw first), and the pairs the engine drew whose candidate
 *   has since answered `interested` — the card row is answered, the
 *   `interests` row stands, and the pair KEEPS its place on this arm
 *   (the company's card gains the line on the spot, never a new card in a
 *   new place). The match label shows `drawnAt`.
 * - **The search origin** — pairs whose candidate side's latest strong verb
 *   is `interested` with no standing `offered` from the company (that would
 *   be mutual), no live decline, the person still present and not the viewer,
 *   oldest interest first.
 *
 * One pair, one face (D-027, D-066): a person in the job's pipeline (an
 * active candidacy on the seat) is a stage row there, never a matched
 * candidate here — on either arm, the same line the draw's reserve draws. The label indicates a match when a card row (now
 *   answered) or an exposure of the person under this job exists, else
 *   interest from search with `interestedAt` — the order `listPairOriginsForJob`
 *   already gives, with the card row placed first.
 *
 * A THIRD arm stands beside the set, counted but never listed here (D-132):
 * the company's own standing proposals on the job — the company's strong
 * verb `offered`, the candidate not (yet) `interested` (mutual belongs to
 * the pipeline's band), the person present — the viewer too, unlike the two
 * arms above: the band's arm has no viewer clause, so a colleague's
 * proposal to the reader is a row there and a count here — no candidacy
 * on the job in ANY state (the pipeline board's rows, which the room's band
 * excludes from this arm — an ended candidacy too, unlike the two arms
 * above), not on the engine's arm. The room's band lists those under its
 * own heading from `loadRoomKnownPeople` (the same set), and the board's
 * total for the job counts the band's rows — the three arms — through
 * {@link countRoomPeopleByJob}, so the board and the band never say
 * different numbers. Decisions, the MCP and the shell badge keep the two
 * arms: a proposal is a folded card, not a decision waiting.
 *
 * **The interest arrives after its fit report** (ADR-0235 §5): a candidate's unanswered
 * `interested` — from the
 * card or from a job page — is HELD by this derivation while the pair's fit
 * report is being written: for at most `INTEREST_DELIVERY_HOLD_MS` after the
 * interest, on a job that can be judged, until the report row exists
 * (`heldInterestPersonIdsInTx`, the summary lane's own read — this module
 * asks only "is there a row yet", never what it says). A held pair reads as
 * it stood before the interest: a search-origin pair is on no arm and in no
 * count; a pair the engine drew stays on the engine's arm as the OPEN card
 * it was (`match_cards.id`, no line, no note, `waitingSince` the draw —
 * `answeredInterestedCardsInTx`), so the card a staff member was looking at
 * never vanishes for a few minutes and returns. When the row is written, or
 * the ceiling passes, the next read delivers the interest in today's form
 * with the interest's own instant. A mutual pair (the company's `offered`
 * stands) is never held; a job with no brief holds nothing. Nothing here
 * writes: the hold is a read over the report table's existence, so nothing
 * has to be swept when a judgement never comes.
 *
 * Nothing here is a table: the company's answers land on the existing spines
 * (`interests` for a proposal, `match_declines` for a pass), whose rows the
 * standing predicate already reads, so a pass hides the pair from the
 * candidate's round at the next read and a proposal moves it under proposals.
 * Exposure (ADR-0072): a face that draws an engine-origin row records one
 * impression per row under its own surface, never for the search origin —
 * and once per (viewer, pair, surface) within
 * {@link MATCHED_EXPOSURE_REPEAT_WINDOW_MS}: a face that keeps re-reading
 * (the 15-second refresh, an agent polling) is one draw, not a heartbeat.
 */

/**
 * Keep the surface names in the schema's queue contract so every recorded exposure
 * also contributes to the fit scan.
 */
export { MATCHED_CANDIDATES_SURFACES, type MatchedCandidatesSurface };

/** One matched candidate on a job — what every company face renders. */
export interface MatchedCandidate {
  /**
   * The row's identity on a page and the vanishing key: `match_cards.id` on
   * the engine's origin, the winning `interested` row's `interests.id` on the
   * search origin. A re-drawn or re-expressed pair is a new key.
   */
  ref: string;
  jobId: string;
  jobTitle: string;
  personId: string;
  personToken: string;
  /** The name under the organization's active full grant, else the pseudonymous handle (ADR-0200). */
  candidateName: string;
  /** Whether `candidateName` is the person's own name (full grant) rather than the handle. */
  identified: boolean;
  origin: PairOrigin;
  /** The card's arrival: the draw's instant on the engine's origin, the interest's instant on the search origin. */
  waitingSince: Date;
  /**
   * The candidate's standing interest on a pair the engine drew —
   * the date staff received it. Null on an open card and on a pair the
   * engine never drew (whose origin chip already says the interest).
   */
  interestArrivedAt: Date | null;
  /** The note the candidate sent with their standing interest; null when none. */
  note: string | null;
  /** The four-axis fit of the job's registered conditions against the person's desires — the same chips the candidate's card shows. */
  fit: MatchFitByAxis;
}

interface JobRow {
  id: string;
  title: string;
  posting: unknown;
  publishedAt: Date | null;
}

interface PersonRow {
  id: string;
  subjectToken: string;
  name: string;
  resume: unknown;
}

/** The job, if published, the organization's, and visible to this staff viewer (ADR-0149 — an assignee-only job reads as missing). */
async function publishedJobInTx(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  viewerPersonId: string,
): Promise<JobRow | null> {
  if (!UUID_PATTERN.test(jobId) || !UUID_PATTERN.test(viewerPersonId)) return null;
  const [job] = await tx
    .select({
      id: jobs.id,
      title: jobs.title,
      posting: jobs.posting,
      publishedAt: jobs.publishedAt,
    })
    .from(jobs)
    .where(
      and(
        eq(jobs.id, jobId),
        eq(jobs.organizationId, context.organizationId),
        sql`${jobs.publishedAt} IS NOT NULL`,
        jobStaffVisibilitySql({ personId: viewerPersonId }),
      ),
    )
    .limit(1);
  return job ?? null;
}

/**
 * The persons with a candidacy on this job's seat — in `states` (the ACTIVE
 * ones are the pipeline's stage rows: one pair, one face), or with `"any"`
 * in every state: the pipeline board's rows, the set the room's band
 * excludes from its proposed arm.
 */
async function candidacyPersonIdsInTx(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  personIds: readonly string[],
  states: readonly CandidacyState[] | "any",
): Promise<Set<string>> {
  if (personIds.length === 0) return new Set();
  const rows = await tx
    .select({ personId: candidacies.personId })
    .from(candidacies)
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.id, candidacies.requisitionId),
        eq(requisitions.organizationId, candidacies.organizationId),
      ),
    )
    .where(
      and(
        eq(candidacies.organizationId, context.organizationId),
        eq(requisitions.jobId, jobId),
        inArray(candidacies.personId, [...personIds]),
        ...(states === "any" ? [] : [inArray(candidacies.state, [...states])]),
      ),
    );
  return new Set(rows.map((row) => row.personId));
}

/** The persons behind the engine's cards (by id) and the search origin's pairs (by token), in one read. */
async function personsInTx(
  tx: Transaction,
  personIds: readonly string[],
  personTokens: readonly string[],
): Promise<PersonRow[]> {
  const hasNoEngineCards = personIds.length === 0;
  if (hasNoEngineCards && personTokens.length === 0) return [];
  const byId = hasNoEngineCards ? sql`FALSE` : inArray(persons.id, [...personIds]);
  const byToken =
    personTokens.length === 0 ? sql`FALSE` : inArray(persons.subjectToken, [...personTokens]);
  return await tx
    .select({
      id: persons.id,
      subjectToken: persons.subjectToken,
      name: persons.name,
      resume: persons.resume,
    })
    .from(persons)
    .where(sql`${byId} OR ${byToken}`);
}

/** The candidate's standing `interested` on a pair — the search origin's row, or the answer on a pair the engine drew. */
interface InterestRow {
  personToken: string;
  interestId: string;
  at: Date;
  note: string | null;
}

/** One pair on the engine's arm: an open card (`interest` null), or a drawn pair whose candidate has since said interested (R5 — the pair keeps its place; its ref is the interest row). */
interface EnginePair {
  ref: string;
  person: PersonRow;
  drawnAt: Date;
  position: number;
  interest: InterestRow | null;
}

/** One pair on the search origin's arm: interested from search, never drawn by the engine. */
interface SearchPair {
  person: PersonRow;
  interest: InterestRow;
}

/** One pair on the third arm: the company's standing proposal on this job, not mutual — the band's own row, never a matched candidate. */
interface ProposedPair {
  person: PersonRow;
}

/**
 * The job's matched pairs in R1's order, before any per-row material — the
 * ONE derivation the count, the pass gate and the list read — plus the
 * proposed arm the band's count adds (D-132).
 */
interface MatchedPairs {
  job: JobRow;
  engine: EnginePair[];
  search: SearchPair[];
  /** Empty unless the read asked `withProposed` — only the band's count reads it. */
  proposed: ProposedPair[];
}

function isKeptRow(suppressed: Set<string>, row: SearchPair, inPipeline: Set<string>) {
  return !suppressed.has(row.person.id) && !inPipeline.has(row.person.id);
}

function oldestInterestFirst(a: SearchPair, b: SearchPair) {
  return (
    a.interest.at.getTime() - b.interest.at.getTime() ||
    a.interest.interestId.localeCompare(b.interest.interestId)
  );
}

/**
 * The pairs that stand as the job's matched candidates, in R1's order, with
 * nothing per row but the person row — no identity fold, no fit, no origin
 * lookup. The viewer is the staff person reading (excluded from the two
 * matched arms — the proposed arm keeps them, as the band does — and the
 * job must be visible to them — ADR-0149); `null` for a job outside the
 * organization, unpublished, invisible, or malformed. The proposed arm
 * costs a person read and a candidacy read, so it is gathered only on
 * `withProposed` — the list, the pass gate and the shell badge (read on
 * every staff page) never pay for it.
 */
async function matchedPairsForJobInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string; now: Date; withProposed?: boolean },
): Promise<MatchedPairs | null> {
  const job = await publishedJobInTx(tx, context, input.jobId, input.viewerPersonId);
  if (job === null) return null;

  // Arm 1 — the engine's origin: the standing (open) cards.
  const cards = (await listStandingInTx(tx, input.now, { jobId: job.id })).filter(
    (card) => !sameUuid(card.personId, input.viewerPersonId),
  );
  const openPersonIds = new Set(cards.map((card) => card.personId));

  // Arm 2 — the job's pairs folded, the candidate side standing at
  // `interested`, no company `offered` (mutual belongs to the pipeline's
  // band), no live decline, the person present, not the viewer. The same
  // fold yields arm 3 on `withProposed` — the company's standing `offered`
  // with no candidate `interested` (the band's proposed rows, awaiting an answer or
  // passed and proposable again, `loadRoomKnownPeople`'s predicate): counted
  // by the board, never listed as a matched candidate.
  const pairRows = await tx
    .select()
    .from(interests)
    .where(and(eq(interests.organizationId, context.organizationId), eq(interests.jobId, job.id)));
  const byToken = new Map<string, typeof pairRows>();
  for (const row of pairRows) {
    byToken.set(row.personToken, [...(byToken.get(row.personToken) ?? []), row]);
  }
  const interested: InterestRow[] = [];
  const offeredTokens: string[] = [];
  for (const [personToken, pair] of byToken) {
    const state = resolveInterestState(pair.map(toInterestEvent));
    const strong = state.personToJob.strong;
    if (strong === undefined || strong.kind !== "interested") {
      if (input.withProposed === true && state.jobToPerson.strong?.kind === "offered") {
        offeredTokens.push(personToken);
      }
      continue;
    }
    if (state.jobToPerson.strong?.kind === "offered") continue;
    interested.push({
      personToken,
      interestId: strong.eventId,
      at: strong.occurredAt,
      note: pair.find((row) => row.id === strong.eventId)?.note ?? null,
    });
  }

  const personRows = await personsInTx(
    tx,
    cards.map((card) => card.personId),
    [...interested.map((row) => row.personToken), ...offeredTokens],
  );
  const personById = new Map(personRows.map((row) => [row.id, row]));
  const personByToken = new Map(personRows.map((row) => [row.subjectToken, row]));

  const interestedRows = interested.flatMap((interest): SearchPair[] => {
    const person = personByToken.get(interest.personToken);
    if (person === undefined) return [];
    if (sameUuid(person.id, input.viewerPersonId) || openPersonIds.has(person.id)) return [];
    return [{ person, interest }];
  });
  // Arm 3's people: present (an erased person's verbs outlive the row) and
  // not already on the engine's arm (unreachable — the job axis's standing
  // read already folds a proposed pair — kept as the arm's own statement of
  // the band's exclusion). The viewer stays: the band lists a colleague's
  // proposal to its own reader, and this arm counts exactly the band's rows.
  const offeredRows = offeredTokens.flatMap((personToken): ProposedPair[] => {
    const person = personByToken.get(personToken);
    if (person === undefined) return [];
    if (openPersonIds.has(person.id)) return [];
    return [{ person }];
  });
  const suppressed = await suppressedPersonIdsInTx(
    tx,
    context,
    job.id,
    interestedRows.map((row) => row.person.id),
    input.now,
  );
  // One pair, one face (D-027): a person in the job's pipeline (an active
  // candidacy on the seat) is a stage row there, never a matched candidate
  // here — on either arm.
  const inPipeline = await candidacyPersonIdsInTx(
    tx,
    context,
    job.id,
    [...cards.map((card) => card.personId), ...interestedRows.map((row) => row.person.id)],
    ACTIVE_CANDIDACY_STATES,
  );
  const kept = interestedRows.filter((row) => isKeptRow(suppressed, row, inPipeline));
  // The hold: the kept interests still being judged. A held
  // pair the engine drew is shown as the open card it was; a held
  // search-origin pair is not shown at all.
  const held = await heldInterestPersonIdsInTx(tx, context, {
    jobId: job.id,
    candidates: kept.map((row) => ({ personId: row.person.id, interestedAt: row.interest.at })),
    now: input.now,
  });
  const delivered = kept.filter((row) => !held.has(row.person.id));
  const heldCards = await answeredInterestedCardsInTx(tx, {
    jobId: job.id,
    personIds: kept.filter((row) => held.has(row.person.id)).map((row) => row.person.id),
  });
  const keptPersonById = new Map(kept.map((row) => [row.person.id, row.person]));
  const standingCards = cards.filter((card) => !inPipeline.has(card.personId));
  // Arm 3 is the band's own set: the room excludes every pipeline board row
  // (a candidacy in ANY state — an ended one too) from its proposed rows and
  // reads no `match_declines` beside a standing proposal, and the
  // candidate's own `passed` leaves the pair not mutual — still a row there —
  // so this arm reads the board's rows and no decline: the same set, so the
  // same number.
  const everCandidate = await candidacyPersonIdsInTx(
    tx,
    context,
    job.id,
    offeredRows.map((row) => row.person.id),
    "any",
  );
  const proposed = offeredRows.filter((row) => !everCandidate.has(row.person.id));

  // The pairs the engine drew among the delivered (a card row, answered by
  // now): they stay on the engine's arm in the ranking's place (R5).
  const cardDrawnByPerson = new Map<string, Date>();
  if (delivered.length > 0) {
    for (const row of await tx
      .select({
        personId: matchCards.personId,
        drawnAt: sql<string>`max(${matchCards.drawnAt})::text`,
      })
      .from(matchCards)
      .where(
        and(
          eq(matchCards.jobId, job.id),
          inArray(
            matchCards.personId,
            delivered.map((row) => row.person.id),
          ),
        ),
      )
      .groupBy(matchCards.personId)) {
      cardDrawnByPerson.set(row.personId, new Date(row.drawnAt));
    }
  }

  // The engine's arm: strongest in the job's stored ranking first; the
  // unranked after, oldest draw first.
  const rankByPerson = new Map(
    (await readForwardRankings(tx, { direction: "job_to_person", sourceId: job.id })).map(
      (row) => [row.personId, row.rank] as const,
    ),
  );
  const engine: EnginePair[] = [
    ...standingCards.flatMap((card): EnginePair[] => {
      const person = personById.get(card.personId);
      if (person === undefined) return [];
      return [
        { ref: card.id, person, drawnAt: card.drawnAt, position: card.position, interest: null },
      ];
    }),
    ...heldCards.flatMap((card): EnginePair[] => {
      const person = keptPersonById.get(card.personId);
      if (person === undefined) return [];
      return [
        { ref: card.id, person, drawnAt: card.drawnAt, position: card.position, interest: null },
      ];
    }),
    ...delivered.flatMap((row): EnginePair[] => {
      const drawnAt = cardDrawnByPerson.get(row.person.id);
      if (drawnAt === undefined) return [];
      return [
        {
          ref: row.interest.interestId,
          person: row.person,
          drawnAt,
          position: Number.MAX_SAFE_INTEGER,
          interest: row.interest,
        },
      ];
    }),
  ];
  engine.sort((a, b) => {
    const rankA = rankByPerson.get(a.person.id);
    const rankB = rankByPerson.get(b.person.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return (
      a.drawnAt.getTime() - b.drawnAt.getTime() ||
      a.position - b.position ||
      a.ref.localeCompare(b.ref)
    );
  });
  const search = delivered
    .filter((row) => !cardDrawnByPerson.has(row.person.id))
    .sort((a, b) => oldestInterestFirst(a, b));
  return { job, engine, search, proposed };
}

/**
 * The job's matched candidates in R1's order, inside the caller's
 * transaction and WITHOUT the exposure log — the pass gate's read, and what
 * every face renders. The viewer is the staff person reading (excluded from
 * the set, and the job must be visible to them — ADR-0149); `[]` for a job
 * outside the organization, unpublished, invisible, or malformed.
 */
async function listMatchedCandidatesForJobInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string; now: Date },
): Promise<MatchedCandidate[]> {
  const pairs = await matchedPairsForJobInTx(tx, context, input);
  if (pairs === null) return [];
  const { job, engine, search } = pairs;
  const facts = deriveJobFacts({
    title: job.title,
    posting: job.posting,
    publishedAt: job.publishedAt,
  });
  // The search origin's chip: the exposure log, else the interest's own
  // instant (`listPairOriginsForJob` — a card row never reaches this arm).
  const origins = await listPairOriginsForJob(tx, context, {
    jobId: job.id,
    personTokens: search.map((pair) => pair.person.subjectToken),
  });
  const identities = await resolveCandidateIdentities(tx, context, [
    ...engine.map((pair) => pair.person.subjectToken),
    ...search.map((pair) => pair.person.subjectToken),
  ]);
  const nameOf = (person: PersonRow) => {
    const identified = identities.get(person.subjectToken)?.level === "full";
    return {
      candidateName: identified ? person.name : anonymousHandleOf(person.id),
      identified,
    };
  };
  const fitOf = (resume: unknown) =>
    judgeMatchFit(candidateProfileSchema.parse(resume ?? {}), facts);

  const engineEntries = engine.map(
    (pair): MatchedCandidate => ({
      ref: pair.ref,
      jobId: job.id,
      jobTitle: job.title,
      personId: pair.person.id,
      personToken: pair.person.subjectToken,
      ...nameOf(pair.person),
      origin: { kind: "matched", at: pair.drawnAt },
      waitingSince: pair.interest?.at ?? pair.drawnAt,
      interestArrivedAt: pair.interest?.at ?? null,
      note: pair.interest?.note ?? null,
      fit: fitOf(pair.person.resume),
    }),
  );
  const searchEntries = search.map((pair): MatchedCandidate => {
    const origin: PairOrigin = origins.get(pair.person.subjectToken) ?? {
      kind: "expressed_interest",
      at: pair.interest.at,
    };
    return {
      ref: pair.interest.interestId,
      jobId: job.id,
      jobTitle: job.title,
      personId: pair.person.id,
      personToken: pair.person.subjectToken,
      ...nameOf(pair.person),
      origin,
      waitingSince: pair.interest.at,
      interestArrivedAt: origin.kind === "matched" ? pair.interest.at : null,
      note: pair.interest.note,
      fit: fitOf(pair.person.resume),
    };
  });
  return [...engineEntries, ...searchEntries];
}

/**
 * How many matched candidates stand on the job for this viewer — the same
 * derivation as the list, stopped before the per-row material (no identity
 * fold, no fit, no origin lookup): the shell badge's read (the board reads
 * {@link countRoomPeopleForJobInTx}, which adds the proposed arm).
 */
export async function countMatchedCandidatesForJobInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string; now: Date },
): Promise<number> {
  const pairs = await matchedPairsForJobInTx(tx, context, input);
  return pairs === null ? 0 : pairs.engine.length + pairs.search.length;
}

/**
 * How many people the job room shows for this
 * viewer (D-066, D-132): the matched candidates' two arms PLUS the company's
 * own standing proposals that are not mutual — awaiting an answer, or passed and
 * proposable again — the band's rows, stopped before the per-row material,
 * no exposure. The board's total for the job reads this so the two
 * faces spell one number.
 */
async function countRoomPeopleForJobInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; viewerPersonId: string; now: Date },
): Promise<number> {
  const pairs = await matchedPairsForJobInTx(tx, context, { ...input, withProposed: true });
  return pairs === null ? 0 : pairs.engine.length + pairs.search.length + pairs.proposed.length;
}

/**
 * Whether the pair stands as a matched candidate on the job for this viewer
 * — the hands' gate (R4, R5): the pairs stage alone, no per-row material.
 */
async function matchedPairStandsInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { jobId: string; personId: string; viewerPersonId: string; now: Date },
): Promise<boolean> {
  const pairs = await matchedPairsForJobInTx(tx, context, input);
  if (pairs === null) return false;
  return (
    pairs.engine.some((pair) => sameUuid(pair.person.id, input.personId)) ||
    pairs.search.some((pair) => sameUuid(pair.person.id, input.personId))
  );
}

/**
 * A face that keeps re-reading — the web faces' 15-second refresh, an
 * agent polling — logs one exposure per (viewer, pair, surface) inside this
 * window: a draw is logged, a heartbeat is not (ADR-0072, R8). A return
 * after the window is a new draw.
 */
export const MATCHED_EXPOSURE_REPEAT_WINDOW_MS = 60 * 60 * 1000;

/**
 * The exposure log of one face's draw (ADR-0072, R8): one impression per
 * engine-origin row the face drew, in the order shown, one set hash per
 * draw, under the face's surface; a pair the engine drew but whose chip now
 * carries the candidate's interest, and the search origin, record nothing
 * (D-066). Inside the caller's transaction — exposure-or-fail. Exported for
 * package-internal reuse (the decision queue's matched arm draws its own
 * slices), never on the public API.
 */
export async function recordMatchedExposureInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { viewerToken: string; surface: string; entries: readonly MatchedCandidate[]; now: Date },
): Promise<void> {
  const drawn = input.entries.filter(
    (entry) => entry.origin.kind === "matched" && entry.interestArrivedAt === null,
  );
  if (drawn.length === 0) return;
  // The rows this viewer already saw on this surface inside the window are
  // a heartbeat, not a draw: skipped. The set hash still names the whole
  // drawn set and the rank the row's place in it.
  const recent = await tx
    .select({ itemRef: impressions.itemRef, context: impressions.context })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.viewerToken, input.viewerToken),
        eq(impressions.surface, input.surface),
        eq(impressions.itemKind, "person"),
        inArray(
          impressions.itemRef,
          drawn.map((entry) => entry.personToken),
        ),
        gt(
          impressions.occurredAt,
          new Date(input.now.getTime() - MATCHED_EXPOSURE_REPEAT_WINDOW_MS),
        ),
      ),
    );
  const logged = new Set(
    recent.map(
      (row) => `${row.itemRef}\n${(row.context as { jobId?: string } | null)?.jobId ?? ""}`,
    ),
  );
  const shown = drawn.filter((entry) => !logged.has(`${entry.personToken}\n${entry.jobId}`));
  if (shown.length === 0) return;
  const setHash = createHash("sha256")
    .update(drawn.map((entry) => entry.personToken).join("\n"))
    .digest("hex");
  await recordImpressionsCore(
    tx,
    context,
    shown.map((entry) => ({
      viewerToken: input.viewerToken,
      itemKind: "person" as const,
      itemRef: entry.personToken,
      surface: input.surface,
      rank: drawn.indexOf(entry),
      setHash,
      rankerVersion: MATCH_LEDGER_ORDER_RANKER,
      provenance: "observed" as const,
      occurredAt: input.now,
      context: { jobId: entry.jobId },
    })),
  );
}

export interface ListMatchedCandidatesForJobInput {
  jobId: string;
  /** The viewing staff person (`persons.id`) — excluded from the set and the exposure's viewer. */
  viewerPersonId: string;
  /** The face's exposure surface (R8). */
  surface: MatchedCandidatesSurface;
  /**
   * The face's page over the set: exposure is recorded for exactly the rows
   * it returns (ADR-0072 — logged ≡ shown); the whole set when omitted. The
   * read still returns the whole set, so a pager cuts the same slice twice.
   */
  shown?: (entries: readonly MatchedCandidate[]) => readonly MatchedCandidate[];
  /** Injectable clock (defaults to now). */
  now?: Date;
}

/**
 * The job's matched candidates for one face — the room's band and the MCP
 * read — with the face's exposure recorded for the engine-origin rows it
 * shows. An unresolvable viewer reads nothing and records nothing.
 */
export async function listMatchedCandidatesForJob(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: ListMatchedCandidatesForJobInput,
): Promise<MatchedCandidate[]> {
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const viewerToken = await personTokenInTx(tx, input.viewerPersonId);
    if (viewerToken === null) return [];
    const entries = await listMatchedCandidatesForJobInTx(tx, context, {
      jobId: input.jobId,
      viewerPersonId: input.viewerPersonId,
      now,
    });
    await recordMatchedExposureInTx(tx, context, {
      viewerToken,
      surface: input.surface,
      entries: input.shown === undefined ? entries : input.shown(entries),
      now,
    });
    return entries;
  });
}

/** The published jobs this full-staff viewer owns (`job_staff_assignments.owner`), oldest job first — the alternation's job order; `[]` for an evaluator or a non-member. */
async function ownedJobIdsInTx(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<string[]> {
  if (!UUID_PATTERN.test(personId)) return [];
  const rows = await tx
    .select({ jobId: jobStaffAssignments.jobId })
    .from(jobStaffAssignments)
    .innerJoin(
      orgMemberships,
      and(
        eq(orgMemberships.organizationId, jobStaffAssignments.organizationId),
        eq(orgMemberships.personId, jobStaffAssignments.personId),
        sql`${orgMemberships.role} <> 'evaluator'`,
      ),
    )
    .innerJoin(
      jobs,
      and(eq(jobs.id, jobStaffAssignments.jobId), sql`${jobs.publishedAt} IS NOT NULL`),
    )
    .where(
      and(
        eq(jobStaffAssignments.organizationId, context.organizationId),
        eq(jobStaffAssignments.personId, personId),
        eq(jobStaffAssignments.role, "owner"),
      ),
    )
    .orderBy(jobs.createdAt, jobs.id);
  return [...new Set(rows.map((row) => row.jobId))];
}

/** Interleave per-job lists job by job (ADR-0235 §5 "alternated by job"): the first of each job, then the second of each, … */
export function alternateByJob<T>(lists: readonly (readonly T[])[]): T[] {
  const merged: T[] = [];
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let index = 0; index < longest; index += 1) {
    for (const list of lists) {
      const entry = list[index];
      if (entry !== undefined) merged.push(entry);
    }
  }
  return merged;
}

/**
 * The matched candidates addressed to one staff person (R1's recipient): every
 * job they own, each job's list in R1's order, the jobs alternated. Inside
 * the caller's transaction, without exposure — the queue's count and page
 * arms compose it. An evaluator, a non-member, an erased or garbage person
 * reads `[]`.
 */
export async function listMatchedCandidatesForStaffInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { personId: string; now: Date },
): Promise<MatchedCandidate[]> {
  const jobIds = await ownedJobIdsInTx(tx, context, input.personId);
  const lists: MatchedCandidate[][] = [];
  for (const jobId of jobIds) {
    lists.push(
      await listMatchedCandidatesForJobInTx(tx, context, {
        jobId,
        viewerPersonId: input.personId,
        now: input.now,
      }),
    );
  }
  return alternateByJob(lists);
}

export interface ListMatchedCandidatesForStaffInput {
  /** The staff member whose turn this is (`persons.id` — the session person). */
  personId: string;
  /** The face's exposure surface (R8). */
  surface: MatchedCandidatesSurface;
  /** Injectable clock (defaults to now). */
  now?: Date;
}

/**
 * The staff person's matched candidates for a face that draws them (the
 * home's section, the Decisions tab), the engine-origin rows' exposure
 * recorded under the face's surface.
 */
export async function listMatchedCandidatesForStaff(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: ListMatchedCandidatesForStaffInput,
): Promise<MatchedCandidate[]> {
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const viewerToken = await personTokenInTx(tx, input.personId);
    if (viewerToken === null) return [];
    const entries = await listMatchedCandidatesForStaffInTx(tx, context, {
      personId: input.personId,
      now,
    });
    await recordMatchedExposureInTx(tx, context, {
      viewerToken,
      surface: input.surface,
      entries,
      now,
    });
    return entries;
  });
}

/**
 * The matched candidates standing for one staff person across the jobs they
 * own, as a number — the shell badge's read: the same derivation as
 * {@link listMatchedCandidatesForStaffInTx}, stopped before the per-row
 * material, no exposure. `0` for an evaluator, a non-member or a stranger.
 */
export async function countMatchedCandidatesForStaffInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { personId: string; now: Date },
): Promise<number> {
  let total = 0;
  for (const jobId of await ownedJobIdsInTx(tx, context, input.personId)) {
    total += await countMatchedCandidatesForJobInTx(tx, context, {
      jobId,
      viewerPersonId: input.personId,
      now: input.now,
    });
  }
  return total;
}

/**
 * How many people the room's band lists on each of `jobIds` for this viewer
 * — the board's total for the job (D-132, revising D-090 (2)): the
 * band's rows, the company's own standing proposals included, so the board
 * and the band say one number. No per-row material, no exposure.
 */
export async function countRoomPeopleByJob(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobIds: readonly string[]; viewerPersonId: string; now?: Date },
): Promise<Map<string, number>> {
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const counts = new Map<string, number>();
    for (const jobId of new Set(input.jobIds)) {
      counts.set(
        jobId,
        await countRoomPeopleForJobInTx(tx, context, {
          jobId,
          viewerPersonId: input.viewerPersonId,
          now,
        }),
      );
    }
    return counts;
  });
}

/**
 * The pair behind a matched decision's `ref` (R3's door): the card row's
 * person and job, or the interest row's — organization-scoped, and read as
 * the required staff viewer (ADR-0149): both arms join the job and compose
 * `jobStaffVisibilitySql`, so a ref on a job the viewer cannot see, a foreign
 * ref and a garbage ref read one indistinguishable `null`. The web route
 * sends `/org/decisions/matched/<ref>` to the candidate detail page with it.
 */
export async function resolveMatchedDecisionDoor(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { ref: string; viewerPersonId: string },
): Promise<{ personId: string; jobId: string } | null> {
  if (!UUID_PATTERN.test(input.ref)) return null;
  const visible = jobStaffVisibilitySql({ personId: input.viewerPersonId });
  return await withTransaction(db, async (tx) => {
    const [card] = await tx
      .select({ personId: matchCards.personId, jobId: matchCards.jobId })
      .from(matchCards)
      .innerJoin(
        jobs,
        and(eq(jobs.id, matchCards.jobId), eq(jobs.organizationId, matchCards.organizationId)),
      )
      .where(
        and(
          eq(matchCards.id, input.ref),
          eq(matchCards.organizationId, context.organizationId),
          visible,
        ),
      )
      .limit(1);
    if (card !== undefined) return card;
    const [interest] = await tx
      .select({ personId: persons.id, jobId: interests.jobId })
      .from(interests)
      .innerJoin(persons, eq(persons.subjectToken, interests.personToken))
      .innerJoin(
        jobs,
        and(eq(jobs.id, interests.jobId), eq(jobs.organizationId, interests.organizationId)),
      )
      .where(
        and(
          eq(interests.id, input.ref),
          eq(interests.organizationId, context.organizationId),
          eq(interests.direction, "person_to_job"),
          visible,
        ),
      )
      .limit(1);
    return interest ?? null;
  });
}

export interface PassMatchedCandidateInput {
  jobId: string;
  personId: string;
  /** The deciding staff person (persons.id) — the session person, never a form value. */
  decidedBy: string;
  /** Injectable clock (defaults to now) — judges what stands. */
  now?: Date;
}

/**
 * The company's pass on a matched candidate (R5, D-087): a reason-less
 * `match_passed` decline on the job seat, written through the reasoned
 * decline's one core so the standing predicate hides the pair from the
 * candidate's round at the next read and from the job's set here. `null`
 * when the pair does not stand as a matched candidate on this job (already
 * proposed, already passed, never matched, erased) — the caller's
 * `no_open_card`. Writes no interest, no history, no notification.
 */
export async function passMatchedCandidate(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: PassMatchedCandidateInput,
): Promise<{ declineId: string; passedAt: Date } | null> {
  if (!UUID_PATTERN.test(input.jobId) || !UUID_PATTERN.test(input.personId)) return null;
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    const stands = await matchedPairStandsInTx(tx, context, {
      jobId: input.jobId,
      personId: input.personId,
      viewerPersonId: input.decidedBy,
      now,
    });
    if (!stands) return null;
    const decline = await registerMatchDeclineCore(tx, context, {
      personId: input.personId,
      seat: { kind: "job", jobId: input.jobId },
      kind: "match_passed",
      decidedBy: input.decidedBy,
    });
    return { declineId: decline.id, passedAt: decline.createdAt };
  });
}

export interface UndoPassMatchedCandidateInput {
  jobId: string;
  personId: string;
  /** The releasing staff person (persons.id), as whom the pass is released. */
  releasedBy: string;
}

/**
 * The few-seconds undo of a pass (ADR-0138: a compensating release, never an
 * erasure): release the pair's live `match_passed` row on this job. `false`
 * when none is live — a reasoned decline superseding it, or an already
 * released one, is left alone — and when the releasing person cannot see
 * the job (ADR-0149).
 */
export async function undoPassMatchedCandidate(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: UndoPassMatchedCandidateInput,
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.jobId) || !UUID_PATTERN.test(input.personId)) return false;
  return await withTransaction(db, async (tx) => {
    const [live] = await tx
      .select({ id: matchDeclines.id })
      .from(matchDeclines)
      .where(
        and(
          eq(matchDeclines.organizationId, context.organizationId),
          eq(matchDeclines.personId, input.personId),
          eq(matchDeclines.jobId, input.jobId),
          eq(matchDeclines.kind, "match_passed"),
          isNull(matchDeclines.releasedAt),
          isNull(matchDeclines.lapsedAt),
        ),
      )
      .limit(1);
    if (live === undefined) return false;
    const released = await releaseMatchDecline(
      tx,
      context,
      { personId: input.releasedBy },
      { declineId: live.id },
    );
    return released !== null;
  });
}

export interface ProposeFromMatchedCandidateInput extends ProposeJobsInput {
  /** The job the card stands on — the picker opened with it checked (R4). */
  matchedJobId: string;
  /** The deciding staff person (persons.id) — the pass's `decided_by` when the matched job is left out. */
  decidedBy: string;
}

/**
 * The picker's send from a matched candidate's card or band row (R4, D-087):
 * ONE transaction that first records the pass on the matched job when the
 * picker left it unchecked — the company may choose other jobs or
 * terms independent of a job — and then proposes exactly
 * what was checked through the one proposal writer. A refused proposal
 * rolls the pass back with it (nothing is written); a proposal that keeps
 * the matched job checked writes no pass. The pass is written only while
 * the pair STANDS as a matched candidate on `matchedJobId` for the deciding
 * person (the same gate as {@link passMatchedCandidate}): a form value that
 * names another job, a stale card, or a pair never matched lowers nothing
 * and the proposal alone goes through. Notifications are the proposal's own
 * (R10 — the pass adds none), published after THIS transaction's commit, as
 * is the mutual opening's announcement to the edition's after-commit hooks —
 * the proposal's two halves ride this writer's transaction and its tail, so
 * a job the person already chose is announced exactly once, after the pass
 * and the proposal committed together. Takes an `OuterDb` — a database and
 * never an open transaction — for the same reason `proposeJobs` does.
 */
export async function proposeFromMatchedCandidate(
  db: OuterDb,
  context: DisclosureContext,
  input: ProposeFromMatchedCandidateInput,
  channels?: readonly NotificationChannel[],
): Promise<ProposeJobsResult> {
  const { matchedJobId, decidedBy, ...proposal } = input;
  if (!UUID_PATTERN.test(matchedJobId)) {
    throw new RangeError("matchedJobId must be a UUID");
  }
  const written = await withTransaction(db, async (tx) => {
    if (!proposal.jobIds.includes(matchedJobId)) {
      const [person] = await tx
        .select({ id: persons.id })
        .from(persons)
        .where(eq(persons.subjectToken, proposal.personToken))
        .limit(1);
      const stands =
        person !== undefined &&
        (await matchedPairStandsInTx(tx, context, {
          jobId: matchedJobId,
          personId: person.id,
          viewerPersonId: decidedBy,
          now: proposal.occurredAt ?? new Date(),
        }));
      if (person !== undefined && stands) {
        await registerMatchDeclineCore(tx, context, {
          personId: person.id,
          seat: { kind: "job", jobId: matchedJobId },
          kind: "match_passed",
          decidedBy,
        });
      }
    }
    return await proposeJobsInTx(tx, context, proposal, channels);
  });
  return await proposeJobsAfterCommit(db, context, proposal, written, channels);
}
