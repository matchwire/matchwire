import { STRONG_INTEREST_KINDS, WEAK_INTEREST_KINDS } from "@matchwire/schema";
import { and, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { keptNoteDraftsByJobInTx } from "./interest-note-drafts";
import { jobRecruitingSql } from "./job-recruitment";
import { candidateMatchingIntentSql } from "./match-eligibility";
import { interests, jobs, matchCards, matchDeclines, organizations, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The match-card seam (ADR-0235): the ONLY writer of `match_cards`
 * (ADR-0101-registered) and the one reader every face shares — the
 * candidate's home section, the Decisions tab and the patrol digest on the
 * person's axis, the company's faces on the job's axis.
 *
 * - **Standing** ({@link listStandingMatchCards}, {@link listStandingMatchCardsForJob}):
 *   the cards that stand right now — open, drawn inside the standing window,
 *   on a published job that is recruiting, held by a person whose intentions
 *   keep them in matching, and settled by no counterpart record. A card on a
 *   stopped job, or of a person outside matching, only stops standing: its
 *   row stays, and it stands again when the job reopens or the person comes
 *   back inside the window. ONE predicate
 *   ({@link standingWhereSql}) answers both axes and the draw's own
 *   precondition and capacity count (`match-round.ts`), so the person's
 *   count and the place a card holds in the company's quota can never
 *   disagree. The job's axis reads the same cards minus the pairs the
 *   company has already proposed the job to: proposing IS the company's
 *   answer on its card, while the person's card keeps standing with the
 *   proposal on it.
 * - **The person's cards** ({@link listPersonMatchCards}): the standing round
 *   cards, each carrying the company's open proposal on its job when one
 *   stands, preceded by the cards that stand only because a company proposed
 *   a job ({@link openJobOffersInTx}) — derived at read time from the open
 *   `offered` row, never written to `match_cards`, outside the round's
 *   twenty, the standing window and the company's quota.
 * - **Closing** ({@link answerMatchCard}, {@link sweepStandingMatchCards}):
 *   the person's answer stamps `answered_at`/`answer`; the daily sweep stamps
 *   `released_at` on cards past the window — and the person's own draw
 *   (`match-round.ts`) stamps it one person early on their expired rows
 *   before it draws, so a read between the window's end and the sweep never
 *   collides with the pair's unique index. Neither writes history.
 * - **The draft** ({@link setMatchCardDraft}): matchwire's
 *   draft of the note to the company, written on the open card by the
 *   round's preparation job and by the candidate's request for a draft (D-115) — the one writer of `draft`.
 * - **Reopening** ({@link reopenMatchCard}): the few-seconds undo
 *   of an answer appends a fresh OPEN row copying the answered row's round,
 *   position and draw instant — the answered row stays (ADR-0138: undo is a
 *   compensating record, never an erasure), and the card returns to the same
 *   place with the same count.
 *
 * The draw — the reserve derived from the ledger and the ranking, the round
 * of twenty, the exposure log — is `match-round.ts`, the other half of this
 * seam; it and the reopen above are the table's only appenders.
 */

/** How many days a card may stand unanswered before it leaves the round (an operator constant, ADR-0235 §1). */
export const MATCH_CARD_STANDING_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

/** The instant before which a drawn card no longer stands. */
export function standingWindowFloor(now: Date): Date {
  return new Date(now.getTime() - MATCH_CARD_STANDING_DAYS * DAY_MS);
}

/** The person's answer on a card. */
export type MatchCardAnswer = "interested" | "passed";

/** One standing card on the person's axis — what the candidate's faces render. */
export interface StandingMatchCard {
  id: string;
  jobId: string;
  organizationId: string;
  /** When the card entered its round — the card's `waitingSince`. */
  drawnAt: Date;
  round: number;
  /** The card's place inside its round — the draw's order. */
  position: number;
  companyName: string;
  jobTitle: string;
  /** The job's `posting` JSONB, untrusted at read time (the faces derive facts and the fit from it). */
  posting: unknown;
  /** The job's publication instant — a standing card's job is always published. */
  publishedAt: Date;
  /** matchwire's draft of the note to the company — the input box's initial text; null until prepared. */
  draft: string | null;
  /** When {@link draft} was last written; null exactly while it is (the row's own check). */
  draftGeneratedAt: Date | null;
  /** The person's private star on the job — the latest weak verb is `saved` (never shown to the company, D-055). */
  saved: boolean;
}

/** One standing card on the job's axis — the company side's read. */
export interface StandingMatchCardForJob {
  id: string;
  personId: string;
  drawnAt: Date;
  round: number;
}

/**
 * The standing predicate over the aliases `mw_card` (a `match_cards` row) and
 * `mw_card_job` (its job): open, inside the window, published, recruiting,
 * held by a person whose intentions keep them in matching (the draw's own
 * gate, {@link candidateMatchingIntentSql}: a person outside matching is
 * shared with no company, so the card leaves both axes), and settled by
 * no counterpart record — the person's own LATEST strong verb on the job
 * (interest from the card, the job page or `express_interest`; a pass), or
 * the company's reasoned decline (ADR-0137's suppression, judged exactly as
 * the engine's seam judges it). The company's proposal on the job settles
 * nothing here: the card keeps standing with the proposal on it, and the
 * person answers it on the card (ADR-0235 §2) — only the job's axis folds a
 * proposed pair ({@link notProposedSql}). The person's side reads
 * latest-wins: the undo of
 * an interest appends `withdrawn` and reopens the card, so a pair whose
 * latest strong verb is `withdrawn` stands again — the same fold order as
 * `resolveInterestState` (`occurred_at`, `created_at`, `id`).
 */
function standingWhereSql(now: Date): SQL {
  return sql`mw_card.answered_at IS NULL
    AND mw_card.released_at IS NULL
    AND mw_card.drawn_at > ${standingWindowFloor(now).toISOString()}::timestamptz
    AND mw_card_job.published_at IS NOT NULL
    AND ${jobRecruitingSql({ id: sql`mw_card_job.id`, organizationId: sql`mw_card_job.organization_id` })}
    AND EXISTS (
      SELECT 1 FROM ${persons} AS mw_card_holder
      WHERE mw_card_holder.id = mw_card.person_id
        AND ${candidateMatchingIntentSql(sql`mw_card_holder.resume`)}
    )
    AND COALESCE((
      SELECT mw_card_interest.kind FROM ${interests} AS mw_card_interest
      WHERE mw_card_interest.job_id = mw_card.job_id
        AND mw_card_interest.person_token = (
          SELECT mw_card_person.subject_token FROM ${persons} AS mw_card_person
          WHERE mw_card_person.id = mw_card.person_id
        )
        AND mw_card_interest.direction = 'person_to_job'
        AND ${inArray(sql.raw("mw_card_interest.kind"), [...STRONG_INTEREST_KINDS])}
      ORDER BY mw_card_interest.occurred_at DESC, mw_card_interest.created_at DESC, mw_card_interest.id DESC
      LIMIT 1
    ), 'withdrawn') = 'withdrawn'
    AND NOT EXISTS (
      SELECT 1 FROM ${matchDeclines} AS mw_card_decline
      WHERE mw_card_decline.organization_id = mw_card.organization_id
        AND mw_card_decline.person_id = mw_card.person_id
        AND mw_card_decline.released_at IS NULL
        AND mw_card_decline.lapsed_at IS NULL
        AND (
          (mw_card_decline.kind = 'company_unfit' AND mw_card_decline.job_id IS NOT NULL)
          OR mw_card_decline.job_id = mw_card.job_id
        )
        AND (mw_card_decline.kind <> 'timing_not_now' OR mw_card_decline.resume_at > ${now.toISOString()}::timestamptz)
    )`;
}

/**
 * The job's axis only, over the alias `mw_card`: the company has not proposed
 * this job to the card's person. A proposal is the company's answer on its
 * own card, so the pair folds from the company's set — open or answered, the
 * proposal's ledger row is its face from then on — while the person's card
 * keeps standing. The historical `interested` spelling on the employer's
 * direction is the proposal, as every fold reads it.
 */
function notProposedSql(): SQL {
  return sql`NOT EXISTS (
      SELECT 1 FROM ${interests} AS mw_card_offer
      WHERE mw_card_offer.job_id = mw_card.job_id
        AND mw_card_offer.person_token = (
          SELECT mw_card_person.subject_token FROM ${persons} AS mw_card_person
          WHERE mw_card_person.id = mw_card.person_id
        )
        AND mw_card_offer.direction = 'job_to_person'
        AND mw_card_offer.kind IN ('offered', 'interested')
    )`;
}

/** `FROM … WHERE <standing> AND extra` over the standing cards — the EXISTS/COUNT building block the draw composes. */
export function standingCardsFromSql(now: Date, extra: SQL): SQL {
  return sql`FROM ${matchCards} AS mw_card
    JOIN ${jobs} AS mw_card_job ON mw_card_job.id = mw_card.job_id
    WHERE ${standingWhereSql(now)} AND ${extra}`;
}

interface StandingRow {
  id: string;
  job_id: string;
  organization_id: string;
  person_id: string;
  drawn_at: string;
  round: number;
  position: number;
  company_name: string;
  job_title: string;
  posting: unknown;
  published_at: string;
  draft: string | null;
  draft_generated_at: string | null;
  saved: boolean;
}

/** The standing rows on one axis, oldest draw first and the draw's order inside a round. */
export async function listStandingInTx(
  tx: Transaction,
  now: Date,
  axis: { personId: string } | { jobId: string },
): Promise<(StandingMatchCard & { personId: string })[]> {
  const where =
    "personId" in axis
      ? sql`mw_card.person_id = ${axis.personId}`
      : sql`mw_card.job_id = ${axis.jobId} AND ${notProposedSql()}`;
  // The star: the person's latest private mark on the job,
  // the same latest-wins fold as `resolveInterestState`'s weak side.
  const result = await tx.execute(sql`
    SELECT mw_card.id, mw_card.job_id, mw_card.organization_id, mw_card.person_id,
      mw_card.drawn_at::text AS drawn_at, mw_card.round, mw_card.position,
      mw_card_org.name AS company_name, mw_card_job.title AS job_title, mw_card_job.posting,
      mw_card_job.published_at::text AS published_at,
      mw_card.draft, mw_card.draft_generated_at::text AS draft_generated_at,
      COALESCE((
        SELECT mw_card_mark.kind FROM ${interests} AS mw_card_mark
        WHERE mw_card_mark.job_id = mw_card.job_id
          AND mw_card_mark.person_token = mw_card_person.subject_token
          AND mw_card_mark.direction = 'person_to_job'
          AND ${inArray(sql.raw("mw_card_mark.kind"), [...WEAK_INTEREST_KINDS])}
        ORDER BY mw_card_mark.occurred_at DESC, mw_card_mark.created_at DESC, mw_card_mark.id DESC
        LIMIT 1
      ), '') = 'saved' AS saved
    FROM ${matchCards} AS mw_card
    JOIN ${jobs} AS mw_card_job ON mw_card_job.id = mw_card.job_id
    JOIN ${organizations} AS mw_card_org ON mw_card_org.id = mw_card.organization_id
    JOIN ${persons} AS mw_card_person ON mw_card_person.id = mw_card.person_id
    WHERE ${standingWhereSql(now)} AND ${where}
    ORDER BY mw_card.drawn_at ASC, mw_card.position ASC, mw_card.id ASC
  `);
  return (result.rows as unknown as StandingRow[]).map((row) => ({
    id: row.id,
    jobId: row.job_id,
    organizationId: row.organization_id,
    drawnAt: new Date(row.drawn_at),
    round: row.round,
    position: row.position,
    companyName: row.company_name,
    jobTitle: row.job_title,
    posting: row.posting,
    publishedAt: new Date(row.published_at),
    draft: row.draft,
    draftGeneratedAt: row.draft_generated_at === null ? null : new Date(row.draft_generated_at),
    saved: row.saved,
    personId: row.person_id,
  }));
}

/**
 * The job axis's read of the cards the person answered `interested` that
 * would STAND but for that answer: open apart from the answer
 * (`answered_at` set, `answer = 'interested'`, not released), on a published
 * job, not proposed by the company. No window of its own: an answer is only
 * ever written on a standing card, so the answer's existence IS the window
 * — and the delivered path (`matched-candidates.ts`, `max(drawn_at)` over
 * the person's cards) reads none either, so a card answered just before its
 * seventh day stays on the company's face through the hold instead of
 * leaving at the window's edge and returning delivered. The company's faces
 * render such a card as the open card it was while the pair's interest is
 * held — the card the staff member was looking at never vanishes for a few
 * minutes and returns. The person's own `interested` is the standing
 * predicate's settling verb, so this read is the ONE place that predicate is
 * relaxed, by exactly that verb (and the window the answer makes redundant);
 * the decline arm is the caller's (`suppressedPersonIdsInTx`). One row per
 * person: the latest such draw. Package-internal.
 */
export async function answeredInterestedCardsInTx(
  tx: Transaction,
  input: { jobId: string; personIds: readonly string[] },
): Promise<{ id: string; personId: string; drawnAt: Date; position: number }[]> {
  if (input.personIds.length === 0) return [];
  const result = await tx.execute(sql`
    SELECT DISTINCT ON (mw_card.person_id)
      mw_card.id, mw_card.person_id, mw_card.drawn_at::text AS drawn_at, mw_card.position
    FROM ${matchCards} AS mw_card
    JOIN ${jobs} AS mw_card_job ON mw_card_job.id = mw_card.job_id
    WHERE mw_card.job_id = ${input.jobId}
      AND ${inArray(sql.raw("mw_card.person_id"), [...input.personIds])}
      AND mw_card.answered_at IS NOT NULL
      AND mw_card.answer = 'interested'
      AND mw_card.released_at IS NULL
      AND mw_card_job.published_at IS NOT NULL
      AND ${notProposedSql()}
    ORDER BY mw_card.person_id, mw_card.drawn_at DESC, mw_card.answered_at DESC, mw_card.id DESC
  `);
  return (
    result.rows as unknown as {
      id: string;
      person_id: string;
      drawn_at: string;
      position: number;
    }[]
  ).map((row) => ({
    id: row.id,
    personId: row.person_id,
    drawnAt: new Date(row.drawn_at),
    position: row.position,
  }));
}

/**
 * The person's standing cards, oldest draw first — a pure read (no draw).
 * A missing/erased person or a garbage id yields the same empty list.
 */
export async function listStandingMatchCards(
  db: AnyDb | Transaction,
  input: { personId: string; now?: Date },
): Promise<StandingMatchCard[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await listStandingInTx(tx, input.now ?? new Date(), {
      personId: input.personId,
    });
    return rows.map(({ personId: _personId, ...card }) => card);
  });
}

/**
 * The job's standing cards — the pairs standing in candidates' rounds for
 * this job that the company has not answered with a proposal, oldest draw
 * first (the company side's set).
 */
export async function listStandingMatchCardsForJob(
  db: AnyDb | Transaction,
  input: { jobId: string; now?: Date },
): Promise<StandingMatchCardForJob[]> {
  if (!UUID_PATTERN.test(input.jobId)) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await listStandingInTx(tx, input.now ?? new Date(), { jobId: input.jobId });
    return rows.map((row) => ({
      id: row.id,
      personId: row.personId,
      drawnAt: row.drawnAt,
      round: row.round,
    }));
  });
}

/** One OPEN proposal of a published job to the person — the SQL twin of `isProposalOpen`. */
export interface OpenJobOffer {
  /** The standing `offered` interests row. */
  interestId: string;
  jobId: string;
  organizationId: string;
  offeredAt: Date;
}

interface OpenJobOfferRow {
  interest_id: string;
  job_id: string;
  organization_id: string;
  offered_at: string;
}

/**
 * The person's OPEN job proposals, oldest first: the employer side's latest
 * strong verb on the pair is the proposal (the historical `interested`
 * spelling on that direction reads as one) and the person has answered
 * nothing since — no strong verb, or one before the offer; an `interested`
 * makes the pair mutual, so it is never open — on a job that is still
 * PUBLISHED and recruiting (the offer of an unpublished or stopped job is no
 * standing question; it asks again when the job is back). The ONE SQL transcription of
 * `isProposalOpen`, each side folded latest-wins in `resolveInterestState`'s
 * order (`occurred_at`, `created_at`, `id`).
 */
export async function openJobOffersInTx(
  tx: Transaction,
  personId: string,
): Promise<OpenJobOffer[]> {
  const latest = sql`(
    SELECT DISTINCT ON (mw_offer_event.job_id, mw_offer_event.direction)
      mw_offer_event.id, mw_offer_event.job_id, mw_offer_event.direction,
      mw_offer_event.kind, mw_offer_event.occurred_at
    FROM ${interests} AS mw_offer_event
    WHERE mw_offer_event.person_token = (
        SELECT mw_offer_person.subject_token FROM ${persons} AS mw_offer_person
        WHERE mw_offer_person.id = ${personId}
      )
      AND ${inArray(sql.raw("mw_offer_event.kind"), [...STRONG_INTEREST_KINDS])}
    ORDER BY mw_offer_event.job_id, mw_offer_event.direction,
      mw_offer_event.occurred_at DESC, mw_offer_event.created_at DESC, mw_offer_event.id DESC
  )`;
  const result = await tx.execute(sql`
    SELECT mw_offer.id AS interest_id, mw_offer.job_id, mw_offer_job.organization_id,
      mw_offer.occurred_at::text AS offered_at
    FROM ${latest} AS mw_offer
    JOIN ${jobs} AS mw_offer_job
      ON mw_offer_job.id = mw_offer.job_id AND mw_offer_job.published_at IS NOT NULL
      AND ${jobRecruitingSql({ id: sql`mw_offer_job.id`, organizationId: sql`mw_offer_job.organization_id` })}
    LEFT JOIN ${latest} AS mw_offer_answer
      ON mw_offer_answer.job_id = mw_offer.job_id AND mw_offer_answer.direction = 'person_to_job'
    WHERE mw_offer.direction = 'job_to_person'
      AND mw_offer.kind IN ('offered', 'interested')
      AND (
        mw_offer_answer.job_id IS NULL
        OR (mw_offer_answer.kind <> 'interested' AND mw_offer_answer.occurred_at < mw_offer.occurred_at)
      )
    ORDER BY mw_offer.occurred_at ASC, mw_offer.job_id ASC
  `);
  return (result.rows as unknown as OpenJobOfferRow[]).map((row) => ({
    interestId: row.interest_id,
    jobId: row.job_id,
    organizationId: row.organization_id,
    offeredAt: new Date(row.offered_at),
  }));
}

/**
 * One card as the person's faces read it (ADR-0235 §2): a standing round
 * card, or a card that stands only because the company proposed the job.
 */
export type PersonMatchCard = Omit<StandingMatchCard, "drawnAt" | "round" | "position"> & {
  /** When the card began to wait on the person — the draw's instant, or the proposal's on a proposal-origin card. */
  standingSince: Date;
  /** The company's OPEN proposal on the job; null when none stands (never null on a proposal-origin card). */
  proposalOfferedAt: Date | null;
} & (
    | { origin: "round"; round: number; position: number }
    | { origin: "proposal"; round: null; position: null }
  );

interface ProposalCardRow {
  job_id: string;
  company_name: string;
  job_title: string;
  posting: unknown;
  published_at: string;
  saved: boolean;
}

/**
 * The person's cards from both origins, given the standing round cards the
 * caller already read (the draw's read, or {@link listStandingInTx}): each
 * round card gains the open proposal on its job, and every open proposal on
 * a job with NO standing round card becomes a proposal-origin card — oldest
 * proposal first, ahead of the round. Such a card's identity is the open
 * `offered` row, its draft is the person's kept draft for the job
 * (`interest_note_drafts` — there is no card row to hold one), and nothing
 * is written: no `match_cards` row, no exposure. A round card that stops
 * standing with its proposal still open, past the window or because the
 * person left matching, stands on as a proposal-origin card from the next
 * read: a proposal is the company's question to the person, and their
 * intentions do not withdraw it.
 */
export async function personMatchCardsInTx(
  tx: Transaction,
  personId: string,
  roundCards: readonly StandingMatchCard[],
): Promise<PersonMatchCard[]> {
  const offers = await openJobOffersInTx(tx, personId);
  const offerByJob = new Map(offers.map((offer) => [offer.jobId, offer]));
  const round = roundCards.map(
    ({ drawnAt, ...card }): PersonMatchCard => ({
      ...card,
      origin: "round",
      standingSince: drawnAt,
      proposalOfferedAt: offerByJob.get(card.jobId)?.offeredAt ?? null,
    }),
  );
  const inRound = new Set(roundCards.map((card) => card.jobId));
  const outside = offers.filter((offer) => !inRound.has(offer.jobId));
  if (outside.length === 0) return round;
  const result = await tx.execute(sql`
    SELECT mw_pcard_job.id AS job_id, mw_pcard_org.name AS company_name,
      mw_pcard_job.title AS job_title, mw_pcard_job.posting,
      mw_pcard_job.published_at::text AS published_at,
      COALESCE((
        SELECT mw_pcard_mark.kind FROM ${interests} AS mw_pcard_mark
        WHERE mw_pcard_mark.job_id = mw_pcard_job.id
          AND mw_pcard_mark.person_token = mw_pcard_person.subject_token
          AND mw_pcard_mark.direction = 'person_to_job'
          AND ${inArray(sql.raw("mw_pcard_mark.kind"), [...WEAK_INTEREST_KINDS])}
        ORDER BY mw_pcard_mark.occurred_at DESC, mw_pcard_mark.created_at DESC, mw_pcard_mark.id DESC
        LIMIT 1
      ), '') = 'saved' AS saved
    FROM ${jobs} AS mw_pcard_job
    JOIN ${organizations} AS mw_pcard_org ON mw_pcard_org.id = mw_pcard_job.organization_id
    JOIN ${persons} AS mw_pcard_person ON mw_pcard_person.id = ${personId}
    WHERE ${inArray(
      sql.raw("mw_pcard_job.id"),
      outside.map((offer) => offer.jobId),
    )}
  `);
  const rowByJob = new Map(
    (result.rows as unknown as ProposalCardRow[]).map((row) => [row.job_id, row]),
  );
  const draftByJob = await keptNoteDraftsByJobInTx(tx, {
    personId,
    jobIds: outside.map((offer) => offer.jobId),
  });
  const proposed = outside.flatMap((offer): PersonMatchCard[] => {
    const row = rowByJob.get(offer.jobId);
    if (row === undefined) return [];
    const draft = draftByJob.get(offer.jobId) ?? null;
    return [
      {
        id: offer.interestId,
        jobId: offer.jobId,
        organizationId: offer.organizationId,
        origin: "proposal",
        standingSince: offer.offeredAt,
        proposalOfferedAt: offer.offeredAt,
        round: null,
        position: null,
        companyName: row.company_name,
        jobTitle: row.job_title,
        posting: row.posting,
        publishedAt: new Date(row.published_at),
        draft: draft?.body ?? null,
        draftGeneratedAt: draft?.generatedAt ?? null,
        saved: row.saved,
      },
    ];
  });
  return [...proposed, ...round];
}

/**
 * The person's cards from both origins — a pure read (no draw), for the
 * faces that look one job up (the job page, the draft press, the agent's
 * draft read). A missing/erased person or a garbage id yields the same
 * empty list.
 */
export async function listPersonMatchCards(
  db: AnyDb | Transaction,
  input: { personId: string; now?: Date },
): Promise<PersonMatchCard[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await listStandingInTx(tx, input.now ?? new Date(), {
      personId: input.personId,
    });
    return await personMatchCardsInTx(
      tx,
      input.personId,
      rows.map(({ personId: _personId, ...card }) => card),
    );
  });
}

export interface AnswerMatchCardInput {
  personId: string;
  jobId: string;
  answer: MatchCardAnswer;
  /** Injectable clock (defaults to now). */
  now?: Date;
}

/**
 * The person's answer on the card — the one writer of `answered_at` /
 * `answer`. `interested` is stamped by the interest record itself
 * (`recordInterestCore` composes this in its transaction, so the card, the
 * job page and `express_interest` are one door); `passed` is the
 * card's own hand and the MCP `pass_match_card` verb, writing nothing else.
 * `true` when an open card on the pair took the answer; `false` when none is
 * open (already answered, released, or never drawn) — the caller decides
 * whether that is a refusal.
 */
export async function answerMatchCard(
  db: AnyDb | Transaction,
  input: AnswerMatchCardInput,
): Promise<boolean> {
  if (input.answer !== "interested" && input.answer !== "passed") {
    throw new RangeError(`${String(input.answer)} is not a match-card answer`);
  }
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return false;
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .update(matchCards)
      .set({ answeredAt: input.now ?? new Date(), answer: input.answer })
      .where(
        and(
          eq(matchCards.personId, input.personId),
          eq(matchCards.jobId, input.jobId),
          isNull(matchCards.answeredAt),
          isNull(matchCards.releasedAt),
        ),
      )
      .returning({ id: matchCards.id });
    return rows.length > 0;
  });
}

export interface SetMatchCardDraftInput {
  personId: string;
  jobId: string;
  /** The prepared text — the generator's own output, trimmed once there and never reshaped here. */
  draft: string;
  /** Injectable clock (defaults to now) — `draft_generated_at`. */
  now?: Date;
}

/**
 * The one writer of the card's draft: the round's preparation
 * (`agent:match_note_draft`) and the candidate's request for a draft both land here, on the pair's
 * OPEN card only — a draft for an answered or released card is a draft
 * nobody will read. `true` when an open card took it; `false` otherwise.
 * The draft is visible to its owner alone and dies with the card.
 */
export async function setMatchCardDraft(
  db: AnyDb | Transaction,
  input: SetMatchCardDraftInput,
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return false;
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .update(matchCards)
      .set({ draft: input.draft, draftGeneratedAt: input.now ?? new Date() })
      .where(
        and(
          eq(matchCards.personId, input.personId),
          eq(matchCards.jobId, input.jobId),
          isNull(matchCards.answeredAt),
          isNull(matchCards.releasedAt),
        ),
      )
      .returning({ id: matchCards.id });
    return rows.length > 0;
  });
}

/**
 * What the undo of a card would undo: the pair's latest ANSWERED
 * card's `answer` while no OPEN card stands — `null` when a card stands
 * (nothing to undo, or the undo already landed) or the pair was never
 * answered. A released row (left the round unanswered) is neither open nor
 * an answer: it is passed over, so a job that left one round and was
 * answered in a later one still undoes. Inside the caller's transaction and
 * locks — the fork on the answer (`undoMatchCardAnswer` in `interests.ts`)
 * must see the same instant it writes in.
 */
export async function latestMatchCardAnswerInTx(
  tx: Transaction,
  input: { personId: string; jobId: string },
): Promise<MatchCardAnswer | null> {
  const rows = await tx
    .select({
      answer: matchCards.answer,
      answeredAt: matchCards.answeredAt,
      releasedAt: matchCards.releasedAt,
    })
    .from(matchCards)
    .where(and(eq(matchCards.personId, input.personId), eq(matchCards.jobId, input.jobId)));
  if (rows.some((row) => row.answeredAt === null && row.releasedAt === null)) return null;
  const answered = rows
    .filter((row) => row.answeredAt !== null)
    .sort((a, b) => (b.answeredAt?.getTime() ?? 0) - (a.answeredAt?.getTime() ?? 0));
  return answered[0]?.answer ?? null;
}

export interface ReopenMatchCardInput {
  personId: string;
  jobId: string;
  /** Injectable clock (defaults to now) — unused by the row (the copy keeps the draw's instant), kept for symmetry. */
  now?: Date;
}

/**
 * The undo of an answer (ADR-0138): append an OPEN row copying the
 * pair's latest answered row — same round, same position, same draw instant
 * — and matchwire's draft of the note, so the card comes back to the same
 * place with the same box and the count returns. The answered row stays as
 * the record. Idempotent under the pair's own
 * advisory lock: an open row already standing is left alone (`true`), and a
 * pair with no answered row reopens nothing (`false`). The interest undo
 * composes this after appending `withdrawn` (`undoMatchCardInterest` in
 * `interests.ts`); the pass undo calls it alone.
 */
export async function reopenMatchCard(
  db: AnyDb | Transaction,
  input: ReopenMatchCardInput,
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return false;
  return await withTransaction(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`match-card:${input.personId}:${input.jobId}`}, 42))`,
    );
    const [open] = await tx
      .select({ id: matchCards.id })
      .from(matchCards)
      .where(
        and(
          eq(matchCards.personId, input.personId),
          eq(matchCards.jobId, input.jobId),
          isNull(matchCards.answeredAt),
          isNull(matchCards.releasedAt),
        ),
      )
      .limit(1);
    if (open !== undefined) return true;
    const [answered] = await tx
      .select({
        organizationId: matchCards.organizationId,
        drawnAt: matchCards.drawnAt,
        round: matchCards.round,
        position: matchCards.position,
        draft: matchCards.draft,
        draftGeneratedAt: matchCards.draftGeneratedAt,
      })
      .from(matchCards)
      .where(
        and(
          eq(matchCards.personId, input.personId),
          eq(matchCards.jobId, input.jobId),
          sql`${matchCards.answeredAt} IS NOT NULL`,
        ),
      )
      .orderBy(sql`${matchCards.answeredAt} DESC`, sql`${matchCards.id} DESC`)
      .limit(1);
    if (answered === undefined) return false;
    // The draft rides along: the drafting job runs only at the draw, so a
    // reopened row without it would hand the person an empty box.
    await tx.insert(matchCards).values({
      personId: input.personId,
      jobId: input.jobId,
      organizationId: answered.organizationId,
      drawnAt: answered.drawnAt,
      round: answered.round,
      position: answered.position,
      draft: answered.draft,
      draftGeneratedAt: answered.draftGeneratedAt,
    });
    return true;
  });
}

/**
 * The daily sweep (02:00 JST, `@matchwire/jobs`): stamp `released_at` on
 * every open card drawn before the standing window's floor. Idempotent and
 * stateless — the readers already hide these rows by the same floor, so the
 * sweep changes no count; it closes the rows so the pair's unique index frees
 * the job for a later round. The draw stamps the same column for the one
 * person it is about to draw for (`match-round.ts`), so a sweep and a draw
 * meeting on a row both find nothing left. Writes no history.
 */
export async function sweepStandingMatchCards(
  db: AnyDb | Transaction,
  input: { now?: Date } = {},
): Promise<{ released: number }> {
  const now = input.now ?? new Date();
  const floor = standingWindowFloor(now);
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .update(matchCards)
      .set({ releasedAt: now })
      .where(
        and(
          isNull(matchCards.answeredAt),
          isNull(matchCards.releasedAt),
          sql`${matchCards.drawnAt} <= ${floor.toISOString()}::timestamptz`,
        ),
      )
      .returning({ id: matchCards.id });
    return { released: rows.length };
  });
}
